/**
 * `fastagent compare [message]`: run one prompt or a JSONL task suite concurrently across 2+ `(Harness x Model)`
 * targets in isolated ephemeral workspaces over in-memory storage, reporting deterministic status, wall time,
 * step/tool counts, token usage, and USD cost strictly from the canonical `Agent API`.
 */
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import ignore from "ignore";
import { writeFileAtomic } from "../../atomic-write.ts";
import { baseEnv } from "../../child-env.ts";
import { redactValues } from "../../declared-secrets.ts";
import { DIST_DIR } from "../../definition/built.ts";
import type { AgentDefinition } from "../../definition/definition.ts";
import { loadSourceDefinition } from "../../harnesses/assembly.ts";
import { resolveHarnessSelection } from "../../harnesses/config.ts";
import type { HarnessName } from "../../harnesses/define.ts";
import { openServing } from "../../harnesses/instance-lifecycle.ts";
import { modelRefOf } from "../../model-ref.ts";
import { SECRETS_DIRNAME, resolveOverridePath } from "../../paths.ts";
import { readProcessEnv } from "../../process-env.ts";
import { NOT_HOSTED } from "../../serving-command.ts";
import { agentDirOrExit, failStartup, failUsage } from "../fail.ts";
import { type InstanceFlags, enterInstance } from "../instance.ts";
import {
  type SessionSnapshot,
  collectSecretValuesForRedaction,
  exportSessionSnapshot,
  summarizeUsage,
} from "../session-snapshot.ts";

export interface CompareOptions {
  targets?: readonly string[];
  suite?: string;
  concurrency?: string;
  timeout?: string;
  sandbox?: string;
  saveSnapshots?: string;
  json?: boolean;
  instance?: InstanceFlags;
}

export interface CompareTarget {
  readonly label: string;
  readonly harness: HarnessName;
  readonly modelSpec: string;
  readonly sandbox?: string;
}

export interface CompareCase {
  readonly id: string;
  readonly prompt: string;
}

export interface CompareCellResult {
  readonly caseId: string;
  readonly target: string;
  readonly harness: string;
  readonly sandbox: string | null;
  readonly model: string;
  readonly status: string;
  readonly durationMs: number;
  readonly assistantSteps: number;
  readonly toolCalls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly costUsd: number;
  readonly answer?: string;
  readonly error?: string;
  readonly snapshotFile?: string;
}

export interface CompareTargetSummary {
  readonly target: string;
  readonly harness: string;
  readonly sandbox: string | null;
  readonly model: string;
  readonly completed: number;
  readonly total: number;
  readonly avgDurationMs: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalCostUsd: number;
}

const SKIPPED_WORKSPACE_ENTRIES: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  ".fastagent",
  ".state",
  ".cache",
  SECRETS_DIRNAME,
  DIST_DIR,
]);

export function parseCompareTarget(raw: string, defaultHarness: HarnessName, sandboxOverride?: string): CompareTarget {
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new Error("--target must be a non-empty [[harness][@sandbox]:]provider/modelId spec");
  }
  const colonIdx = trimmed.indexOf(":");
  const slashIdx = trimmed.indexOf("/");
  let harnessPart: string | undefined;
  let targetSandboxPart: string | undefined;
  let modelSpec: string;
  if (colonIdx !== -1 && (slashIdx === -1 || colonIdx < slashIdx)) {
    const prefix = trimmed.slice(0, colonIdx).trim();
    modelSpec = trimmed.slice(colonIdx + 1).trim();
    if (prefix === "") {
      throw new Error(`invalid --target "${raw}": prefix before ':' must be non-empty`);
    }
    const atIdx = prefix.indexOf("@");
    if (atIdx !== -1) {
      const hRaw = prefix.slice(0, atIdx).trim();
      const sRaw = prefix.slice(atIdx + 1).trim();
      if (sRaw === "") {
        throw new Error(`invalid --target "${raw}": sandbox after '@' must be non-empty`);
      }
      harnessPart = hRaw === "" ? undefined : hRaw;
      targetSandboxPart = sRaw;
    } else {
      harnessPart = prefix;
    }
  } else {
    modelSpec = trimmed;
  }
  modelRefOf(modelSpec, `--target "${raw}"`);
  const effectiveHarness = harnessPart ?? defaultHarness;
  const effectiveSandbox = targetSandboxPart ?? sandboxOverride;
  const selection = resolveHarnessSelection(
    {},
    {
      harness: effectiveHarness,
      ...(effectiveSandbox === undefined ? {} : { sandbox: effectiveSandbox }),
    },
    {},
  );
  const label =
    targetSandboxPart !== undefined && selection.sandbox !== undefined
      ? `${selection.harness}@${selection.sandbox}:${modelSpec}`
      : `${selection.harness}:${modelSpec}`;
  return {
    label,
    harness: selection.harness,
    modelSpec,
    ...(selection.sandbox === undefined ? {} : { sandbox: selection.sandbox }),
  };
}

async function readCompareCases(
  positionalMessage: string | undefined,
  suiteFlag: string | undefined,
): Promise<CompareCase[]> {
  if (positionalMessage !== undefined && suiteFlag !== undefined) {
    failUsage("pass either a prompt argument or --suite <file.jsonl>, not both");
  }
  if (suiteFlag !== undefined) {
    const suitePath = resolveOverridePath(suiteFlag);
    if (!suitePath || suiteFlag.trim() === "") {
      failUsage("--suite requires a file path");
    }
    let rawText: string;
    try {
      rawText = await readFile(suitePath, "utf8");
    } catch (error) {
      failUsage(`cannot read --suite ${suitePath}: ${(error as Error).message}`);
    }
    const cases: CompareCase[] = [];
    const seenCaseIds = new Set<string>();
    const pushCase = (id: string, prompt: string, lineNo: number): void => {
      if (seenCaseIds.has(id)) {
        failUsage(`${suitePath}:${lineNo}: duplicate case id "${id}"`);
      }
      seenCaseIds.add(id);
      cases.push({ id, prompt });
    };
    const lines = rawText.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = (lines[i] ?? "").trim();
      if (line === "") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        failUsage(`${suitePath}:${i + 1}: invalid JSON: ${(error as Error).message}`);
      }
      if (typeof parsed === "string" && parsed.trim() !== "") {
        pushCase(`case-${cases.length + 1}`, parsed, i + 1);
        continue;
      }
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const obj = parsed as { id?: unknown; prompt?: unknown };
        if (typeof obj.prompt === "string" && obj.prompt.trim() !== "") {
          const id = typeof obj.id === "string" && obj.id.trim() !== "" ? obj.id.trim() : `case-${cases.length + 1}`;
          pushCase(id, obj.prompt, i + 1);
          continue;
        }
      }
      failUsage(`${suitePath}:${i + 1}: expected {"id"?: string, "prompt": string} with a non-empty prompt`);
    }
    if (cases.length === 0) {
      failUsage(`--suite ${suitePath} contains no task cases`);
    }
    return cases;
  }

  if (positionalMessage !== undefined && positionalMessage !== "-") {
    if (positionalMessage.trim() === "") failUsage("prompt message must not be empty");
    return [{ id: "case-1", prompt: positionalMessage }];
  }

  if (positionalMessage === undefined && process.stdin.isTTY) {
    failUsage(
      'missing prompt: pass a message (`fastagent compare --target a/m1 --target b/m2 "hello"`) or `--suite tasks.jsonl`',
    );
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  const piped = Buffer.concat(chunks).toString("utf8").trim();
  if (piped === "") {
    failUsage("stdin was empty: pass a non-empty prompt or --suite <file.jsonl>");
  }
  return [{ id: "case-1", prompt: piped }];
}

async function stageIsolatedWorkdir(agentDir: string): Promise<string> {
  const tempRoot = await mkdtemp(join(tmpdir(), "fastagent-compare-"));
  const ig = ignore({ ignorecase: false }).add([".env", ".env.*"]);
  const gitignoreRaw = await readFile(join(agentDir, ".gitignore"), "utf8").catch(() => undefined);
  if (gitignoreRaw !== undefined) ig.add(gitignoreRaw);

  const entries = await readdir(agentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIPPED_WORKSPACE_ENTRIES.has(entry.name)) continue;
    if (entry.name === ".env" || entry.name.startsWith(".env.")) continue;
    if (ig.ignores(entry.isDirectory() ? `${entry.name}/` : entry.name)) continue;
    await cp(join(agentDir, entry.name), join(tempRoot, entry.name), {
      recursive: true,
      filter: (srcPath) => {
        const rel = relative(agentDir, srcPath).split(sep).join("/");
        if (rel === "") return true;
        const base = rel.split("/").at(-1) ?? "";
        if (base === ".env" || base.startsWith(".env.")) return false;
        return !ig.ignores(rel);
      },
    });
  }
  const hostModules = join(agentDir, "node_modules");
  await symlink(hostModules, join(tempRoot, "node_modules"), "dir").catch(() => undefined);
  return tempRoot;
}

function sanitizeFileSegment(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._-]+/g, "_");
}

async function executeCell(params: {
  readonly definition: AgentDefinition;
  readonly agentDir: string;
  readonly target: CompareTarget;
  readonly caseIndex: number;
  readonly testCase: CompareCase;
  readonly timeoutSeconds: number;
  readonly hostEnv: NodeJS.ProcessEnv;
  readonly secretValues: readonly string[];
  readonly snapshotsDir?: string;
}): Promise<CompareCellResult> {
  const { definition, agentDir, target, caseIndex, testCase, timeoutSeconds, hostEnv, secretValues, snapshotsDir } =
    params;
  const workdir = await stageIsolatedWorkdir(agentDir);
  const stateRoot = join(workdir, ".state");
  const startedAt = performance.now();

  try {
    const opened = await openServing(definition, {
      projectDir: agentDir,
      workdir,
      stateRoot,
      storage: "memory",
      auth: "secrets",
      harness: target.harness,
      ...(target.sandbox === undefined ? {} : { sandbox: target.sandbox as "workspace" | "read-only" | "off" }),
      model: target.modelSpec,
      secrets: redactValues(hostEnv),
      env: baseEnv(hostEnv),
      ownEnv: hostEnv,
      runsAs: NOT_HOSTED,
    });

    let snapshot: SessionSnapshot | undefined;
    try {
      const session = await opened.agent.sessions.create();
      const settled = await opened.agent.messages.send(
        { sessionId: session.id, content: testCase.prompt },
        { wait: timeoutSeconds },
      );
      const durationMs = Math.max(1, Math.round(performance.now() - startedAt));
      snapshot = await exportSessionSnapshot(opened.agent, session.id, { secretValues });
      const totals = summarizeUsage(snapshot.session.usage);
      const assistantSteps = snapshot.entries.filter((e) => e.kind === "assistant").length;
      const toolCalls =
        snapshot.entries.filter((e) => e.kind === "tool_result").length + (settled.interrupts?.length ?? 0);

      let snapshotFile: string | undefined;
      if (snapshotsDir !== undefined) {
        await mkdir(snapshotsDir, { recursive: true });
        const prefix = String(caseIndex + 1).padStart(3, "0");
        snapshotFile = join(
          snapshotsDir,
          `${prefix}-${sanitizeFileSegment(testCase.id)}__${sanitizeFileSegment(target.label)}.json`,
        );
        writeFileAtomic(snapshotFile, `${JSON.stringify(snapshot, null, 2)}\n`);
      }

      return {
        caseId: testCase.id,
        target: target.label,
        harness: target.harness,
        sandbox: target.sandbox ?? null,
        model: target.modelSpec,
        status: settled.status,
        durationMs,
        assistantSteps,
        toolCalls,
        inputTokens: totals.inputTokens,
        outputTokens: totals.outputTokens,
        cacheReadTokens: totals.cacheReadTokens,
        cacheWriteTokens: totals.cacheWriteTokens,
        costUsd: totals.costUsd,
        ...(settled.answer?.text === undefined ? {} : { answer: settled.answer.text }),
        ...(settled.error?.message === undefined ? {} : { error: settled.error.message }),
        ...(snapshotFile === undefined ? {} : { snapshotFile }),
      };
    } finally {
      await opened.agent.close().catch(() => undefined);
    }
  } catch (error) {
    const durationMs = Math.max(1, Math.round(performance.now() - startedAt));
    return {
      caseId: testCase.id,
      target: target.label,
      harness: target.harness,
      sandbox: target.sandbox ?? null,
      model: target.modelSpec,
      status: "failed",
      durationMs,
      assistantSteps: 0,
      toolCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    await rm(workdir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function summarizeTargets(
  targets: readonly CompareTarget[],
  results: readonly CompareCellResult[],
): CompareTargetSummary[] {
  return targets.map((t) => {
    const rows = results.filter((r) => r.target === t.label);
    const completed = rows.filter((r) => r.status === "completed").length;
    const totalDuration = rows.reduce((acc, r) => acc + r.durationMs, 0);
    return {
      target: t.label,
      harness: t.harness,
      sandbox: t.sandbox ?? null,
      model: t.modelSpec,
      completed,
      total: rows.length,
      avgDurationMs: rows.length === 0 ? 0 : Math.round(totalDuration / rows.length),
      totalInputTokens: rows.reduce((acc, r) => acc + r.inputTokens, 0),
      totalOutputTokens: rows.reduce((acc, r) => acc + r.outputTokens, 0),
      totalCostUsd: rows.reduce((acc, r) => acc + r.costUsd, 0),
    };
  });
}

function renderCompareTable(
  results: readonly CompareCellResult[],
  summary: readonly CompareTargetSummary[],
  multiCase: boolean,
): string {
  const headers = [
    ...(multiCase ? ["CASE"] : []),
    "TARGET",
    "STATUS",
    "TIME",
    "STEPS",
    "TOOLS",
    "TOKENS (IN/OUT)",
    "COST",
  ];
  const rows = results.map((r) => [
    ...(multiCase ? [r.caseId] : []),
    r.target,
    r.status,
    `${r.durationMs}ms`,
    String(r.assistantSteps),
    String(r.toolCalls),
    `${r.inputTokens}/${r.outputTokens}`,
    `$${r.costUsd.toFixed(4)}`,
  ]);
  const widths = headers.map((h, idx) => Math.max(h.length, ...rows.map((row) => (row[idx] ?? "").length)));
  const fmt = (cols: readonly string[]) =>
    cols
      .map((c, idx) => c.padEnd(widths[idx] ?? c.length))
      .join("  ")
      .trimEnd();

  const lines = [fmt(headers), ...rows.map(fmt)];
  if (multiCase) {
    lines.push("");
    for (const s of summary) {
      lines.push(
        `summary  ${s.target}  completed:${s.completed}/${s.total}  avg:${s.avgDurationMs}ms  tokens:${s.totalInputTokens}/${s.totalOutputTokens}  cost:$${s.totalCostUsd.toFixed(4)}`,
      );
    }
  }
  return lines.join("\n");
}

function parsePositiveInt(raw: string | undefined, flag: string, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) failUsage(`${flag} must be a positive integer, got "${raw}"`);
  return n;
}

export async function runCompare(
  positionalMessage: string | undefined,
  dirArg: string,
  opts: CompareOptions,
): Promise<void> {
  const rawTargets = (opts.targets ?? [])
    .flatMap((item) => item.split(","))
    .map((s) => s.trim())
    .filter(Boolean);
  if (rawTargets.length < 2) {
    failUsage(
      "compare requires at least 2 --target <[[harness][@sandbox]:]provider/modelId> specs (e.g. --target pi-durable@workspace:openai/gpt-5.5 --target dsh@read-only:deepseek/deepseek-v4-pro)",
    );
  }
  const concurrency = parsePositiveInt(opts.concurrency, "--concurrency", 4);
  const timeoutSeconds = parsePositiveInt(opts.timeout, "--timeout", 300);
  const snapshotsDir = opts.saveSnapshots === undefined ? undefined : resolveOverridePath(opts.saveSnapshots);
  if (opts.saveSnapshots !== undefined && (!snapshotsDir || opts.saveSnapshots.trim() === "")) {
    failUsage("--save-snapshots requires a directory path");
  }

  const cases = await readCompareCases(positionalMessage, opts.suite);
  const agentDir = agentDirOrExit(resolve(dirArg));
  const instance = enterInstance(agentDir, opts.instance);
  const definition = await loadSourceDefinition(agentDir).catch(failStartup);
  const defaultHarness = (instance.configEnv.FASTAGENT_HARNESS ??
    definition.config.harness ??
    "pi-durable") as HarnessName;

  const targets: CompareTarget[] = [];
  const seenLabels = new Set<string>();
  for (const raw of rawTargets) {
    let parsed: CompareTarget;
    try {
      parsed = parseCompareTarget(raw, defaultHarness, opts.sandbox);
    } catch (error) {
      failUsage(error instanceof Error ? error.message : String(error));
    }
    if (seenLabels.has(parsed.label)) {
      failUsage(`duplicate --target "${parsed.label}": each target must be distinct`);
    }
    seenLabels.add(parsed.label);
    targets.push(parsed);
  }

  const hostEnv = readProcessEnv();
  const secretValues = collectSecretValuesForRedaction(
    hostEnv,
    definition.inputs.secrets.map((s) => s.name),
  );

  const jobs: Array<{
    readonly idx: number;
    readonly caseIndex: number;
    readonly testCase: CompareCase;
    readonly target: CompareTarget;
  }> = [];
  for (let caseIndex = 0; caseIndex < cases.length; caseIndex++) {
    const testCase = cases[caseIndex] as CompareCase;
    for (const target of targets) {
      jobs.push({ idx: jobs.length, caseIndex, testCase, target });
    }
  }

  console.error(`[fastagent] comparing ${targets.length} targets across ${cases.length} case(s)…`);
  const results = new Array<CompareCellResult>(jobs.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
    for (;;) {
      const next = jobs[cursor++];
      if (next === undefined) return;
      results[next.idx] = await executeCell({
        definition,
        agentDir,
        target: next.target,
        caseIndex: next.caseIndex,
        testCase: next.testCase,
        timeoutSeconds,
        hostEnv,
        secretValues,
        ...(snapshotsDir === undefined ? {} : { snapshotsDir }),
      });
    }
  });
  await Promise.all(workers);

  const summary = summarizeTargets(targets, results);
  if (opts.json) {
    console.log(
      JSON.stringify({
        agent: definition.name,
        cases,
        targets: targets.map((t) => ({
          target: t.label,
          harness: t.harness,
          sandbox: t.sandbox ?? null,
          model: t.modelSpec,
        })),
        results,
        summary,
      }),
    );
  } else {
    console.log(renderCompareTable(results, summary, cases.length > 1));
  }

  if (results.some((r) => r.status !== "completed")) {
    process.exitCode = 1;
  }
}
