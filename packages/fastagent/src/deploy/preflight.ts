/**
 * What a command that prepares or verifies a container (`fastagent deploy init`, `fastagent deploy check`) checks:
 * that the agent directory builds into an image that starts, and that the image would carry none of this machine's
 * secrets or state. A finding the image cannot run with stops the command; everything else is a leak, warning or note.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describeSecrets } from "../declared-secrets.ts";
import { definitionSecrets } from "../definition/definition.ts";
import { resolveAuthPath } from "../harnesses/models/credentials.ts";
import { loadSourceDefinition } from "../harnesses/assembly.ts";
import { skillWarnings } from "../harnesses/text.ts";
import {
  harnessPackage,
  resolveCodingTools,
  resolveHarnessSelection,
  sandboxVendorPackage,
} from "../harnesses/config.ts";
import { INSTANCE_NAME_ENV, instanceName } from "../instance-name.ts";
import { type McpDeclaration, declareMcp, literalCredentialAdvice, literalCredentials } from "../mcp/config.ts";
import { DEPLOYED_ENV, exists } from "../paths.ts";
import { loadRawProgramConfig } from "../program-config.ts";
import {
  RUNTIME_FLOOR,
  belowFloor,
  detectRuntime,
  formatAddPackageCommand,
  listsFastagent,
  listsPackage,
  readPackageJson,
} from "../runtime.ts";
import { DEFAULT_HTTP_PORT } from "../service.ts";
import { buildContextPaths, checkKeptIgnoreFiles, shippedWithoutIgnoreFile } from "./build-context.ts";
import { type ContainerInput, type ContainerTarget, DOCKER_TARGET, isGeneratedDockerfile } from "./container.ts";

/** A finding reported by preflight: `leak` fails `deploy check`; `warn` and `note` are advisory. */
export interface DeployMessage {
  readonly level: "leak" | "warn" | "note";
  readonly text: string;
}

/** Where a check says what it found. */
export interface DeployReport {
  note(text: string): void;
  warn(text: string): void;
  /** A finding that the image or upload would carry this machine's secrets or state. */
  leak(text: string): void;
}

/** The container to write, or why the agent directory cannot become one that starts. */
export type ContainerCheck =
  | { ok: false; gate: string }
  | { ok: true; messages: DeployMessage[]; container: ContainerInput; port: number };

/** Structured outcome of `fastagent deploy check`: fails on a fatal `gate` or any build-context `leaks`. */
export interface DeployCheckResult {
  ok: boolean;
  gate?: string;
  leaks: string[];
  warnings: string[];
  notes: string[];
}

class DeployGate {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}

export async function checkContainer(input: {
  agentDir: string;
  force: boolean;
  target: ContainerTarget;
}): Promise<ContainerCheck> {
  const messages: DeployMessage[] = [];
  const report: DeployReport = {
    note: (text) => void messages.push({ level: "note", text }),
    warn: (text) => void messages.push({ level: "warn", text }),
    leak: (text) => void messages.push({ level: "leak", text }),
  };
  try {
    return { ok: true, messages, ...(await gatherFacts(input, report)) };
  } catch (error) {
    if (error instanceof DeployGate) return { ok: false, gate: error.text };
    throw error;
  }
}

/**
 * Standalone read-only deployment gate (`fastagent deploy check`): verifies the agent loads and the build context as
 * it stands on disk right now leaks no secrets or local state (missing `.dockerignore` included).
 */
export async function checkDeploy(
  agentDir: string,
  target: ContainerTarget = DOCKER_TARGET,
): Promise<DeployCheckResult> {
  const checked = await checkContainer({ agentDir, force: false, target });
  if (!checked.ok) {
    return { ok: false, gate: checked.gate, leaks: [], warnings: [], notes: [] };
  }
  const paths = await buildContextPaths(agentDir, resolveAuthPath(agentDir));
  const missingIgnore = await shippedWithoutIgnoreFile(agentDir, paths);
  const byLevel = Map.groupBy(checked.messages, (message) => message.level);
  const textsOf = (level: DeployMessage["level"]): string[] => (byLevel.get(level) ?? []).map((m) => m.text);
  const leaks = [...(missingIgnore === undefined ? [] : [missingIgnore]), ...textsOf("leak")];
  const warnings = textsOf("warn");
  const notes = textsOf("note");
  return { ok: leaks.length === 0, leaks, warnings, notes };
}

async function gatherFacts(
  input: { agentDir: string; force: boolean; target: ContainerTarget },
  report: DeployReport,
): Promise<{ container: ContainerInput; port: number }> {
  const { agentDir, force, target } = input;
  // The image builds the agent (`start` opens `dist/`), and a build needs the project's own manifest and TypeScript.
  if (!(await exists(join(agentDir, "package.json")))) {
    throw new DeployGate(
      `the agent directory has no package.json, and the image builds the agent: \`fastagent build\` needs one with ` +
        `"type": "module" and typescript (\`fastagent init\` writes both)`,
    );
  }
  // The definition the box loads on every start, read here first: one that does not load would build an image that
  // crash-loops.
  const definition = await loadSourceDefinition(agentDir).catch((error: unknown) => {
    throw new DeployGate(`the definition does not load, so the container would not start: ${messageOf(error)}`);
  });
  const { config } = definition;
  if (config.model === undefined) {
    report.warn(
      `no model is set in fastagent.config.ts (\`model: "provider/id"\`): set FASTAGENT_MODEL on the ` +
        `container, or it refuses to start`,
    );
  } else {
    report.note(`model ${config.model}`);
  }

  const rawProgram = await loadRawProgramConfig(agentDir).catch((error: unknown) => {
    throw new DeployGate(`cannot read fastagent.config.ts: ${messageOf(error)}`);
  });
  for (const issue of skillWarnings(agentDir)) report.warn(issue);
  checkMcp(agentDir, rawProgram.value?.mcpServers, rawProgram.file, report);
  const requiredSecrets = definitionSecrets(definition).filter((secret) => !secret.optional);
  if (requiredSecrets.length > 0) {
    report.note(`required secrets: ${describeSecrets(requiredSecrets)}`);
  }

  const pkg = await readPackageJson(agentDir);
  const { runtime, packageManager, bunVersion, yarnBerry, hasLockfile } = detectRuntime(agentDir, pkg);
  const kept = await keptDockerfile(agentDir);
  if (runtime === "bun") {
    if (typeof pkg.packageManager === "string" && pkg.packageManager.startsWith("bun@") && bunVersion === undefined) {
      report.warn(
        `package.json sets packageManager: ${JSON.stringify(pkg.packageManager)}, which is not a concrete Bun version tag — ` +
          `the generated Dockerfile falls back to oven/bun:1.`,
      );
    } else if (bunVersion !== undefined && belowFloor(bunVersion, RUNTIME_FLOOR.bun)) {
      report.warn(
        `package.json sets packageManager: "bun@${bunVersion}" — fastagent needs Bun ${RUNTIME_FLOOR.bun} or later ` +
          `(for built-in node:sqlite). Upgrade packageManager before building the image.`,
      );
    }
  }
  const lockfileName =
    packageManager === "bun"
      ? "bun.lock"
      : packageManager === "pnpm"
        ? "pnpm-lock.yaml"
        : packageManager === "yarn"
          ? "yarn.lock"
          : "package-lock.json";
  const installCmd = `${packageManager} install`;
  if (!hasLockfile) {
    report.warn(
      `no ${lockfileName} — the image build resolves deps at build time (not reproducible). ` +
        `Run \`${installCmd}\` and commit the lockfile.`,
    );
  }
  if (!listsFastagent(pkg)) {
    report.warn(
      `package.json does not list @fastagent-sh/fastagent — the image has no local fastagent to run, so the ` +
        `container fails at start. Add it to dependencies and re-run \`${installCmd}\`.`,
    );
  }
  const harnessSelection = resolveHarnessSelection(config, {}, {});
  const requiredHarnessPkg = harnessPackage(harnessSelection.harness);
  if (requiredHarnessPkg !== undefined && !listsPackage(pkg, requiredHarnessPkg)) {
    report.warn(
      `fastagent.config.ts sets harness: "${harnessSelection.harness}", but package.json does not list ${requiredHarnessPkg} — ` +
        `the container fails at start. Run \`${formatAddPackageCommand(packageManager, requiredHarnessPkg)}\` and commit the lockfile.`,
    );
  }
  const requiredSandboxVendor = sandboxVendorPackage(harnessSelection.sandboxProvider);
  if (requiredSandboxVendor !== undefined && !listsPackage(pkg, requiredSandboxVendor)) {
    report.warn(
      `fastagent.config.ts selects cloud sandbox "${harnessSelection.sandboxProvider}", but package.json does not list ${requiredSandboxVendor} — ` +
        `the container fails at start. Run \`${formatAddPackageCommand(packageManager, requiredSandboxVendor)}\` and commit the lockfile.`,
    );
  }
  if (
    kept === undefined &&
    harnessSelection.sandboxProvider === undefined &&
    harnessSelection.sandboxProviderInstance === undefined &&
    harnessSelection.sandbox !== undefined &&
    harnessSelection.sandbox !== "off" &&
    resolveCodingTools(config.codingTools).includes("bash")
  ) {
    report.note(
      `harness "${harnessSelection.harness}" (${harnessSelection.sandbox} sandbox): local OS sandboxing for bash ` +
        `requires bubblewrap (bwrap) with user namespaces or landlock-run inside the container; install bubblewrap in ` +
        `a custom Dockerfile, offload via a cloud sandbox (e.g. sandbox: "e2b"), or rely on container isolation with sandbox: "off".`,
    );
  }
  const paths = await buildContextPaths(agentDir, resolveAuthPath(agentDir));
  await checkKeptIgnoreFiles({ agentDir, force, paths }, report);

  // A shipped .git needs git in the image.
  const needsGit = await exists(join(agentDir, ".git"));
  const name = instanceName(definition.name);
  if (kept !== undefined) {
    for (const message of evaluateKeptDockerfile(kept, name, target)) report[message.level](message.text);
  }
  const container: ContainerInput = {
    target,
    name,
    runtime,
    packageManager,
    ...(bunVersion === undefined ? {} : { bunVersion }),
    ...(yarnBerry === undefined ? {} : { yarnBerry }),
    hasLockfile,
    apt: needsGit ? ["git"] : [],
    machineryPaths: paths.machineryPaths,
  };
  return { container, port: DEFAULT_HTTP_PORT };
}

/** A literal value in the program's MCP servers ships in the image; a `${VAR}` reads it from the container instead. */
function checkMcp(agentDir: string, programServers: unknown, programFile: string, report: DeployReport): void {
  let declarations: McpDeclaration[];
  try {
    declarations = declareMcp(programServers, agentDir, programFile);
  } catch (error) {
    throw new DeployGate(messageOf(error));
  }
  for (const literal of literalCredentials(declarations)) {
    report.warn(
      `${literal.file} mcpServers.${literal.server}.${literal.field}.${literal.key} is a literal value, and the image ` +
        `carries it: ${literalCredentialAdvice(literal)} and set that name on the container`,
    );
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The agent's hand-written Dockerfile, which the command keeps; undefined when there is none, or it is generated. */
async function keptDockerfile(agentDir: string): Promise<string | undefined> {
  const path = join(agentDir, "Dockerfile");
  const text = (await exists(path)) ? await readFile(path, "utf8") : undefined;
  return text === undefined || isGeneratedDockerfile(text) ? undefined : text;
}

/**
 * What a KEPT hand-written Dockerfile drops: the build `start` opens and, on a volume, the marker that makes the box a
 * deployed one and the name its storage belongs to.
 */
function evaluateKeptDockerfile(
  dockerfileText: string,
  name: string,
  target: ContainerTarget,
): readonly DeployMessage[] {
  // Without the marker `start` takes no storage (no mount check, no lease, no owner), so a box that lost it runs as a
  // local instance on a disk that is gone at the next restart. Anywhere in an `ENV` instruction, not just first.
  const missingDeployed =
    target.storage === "volume" && !new RegExp(`^\\s*ENV\\s[^\\n]*\\b${DEPLOYED_ENV}[=\\s]`, "m").test(dockerfileText);
  const missingName =
    !missingDeployed &&
    target.storage === "volume" &&
    !new RegExp(`^\\s*ENV\\s[^\\n]*\\b${INSTANCE_NAME_ENV}[=\\s]`, "m").test(dockerfileText);
  const missingBuild =
    !/\bfastagent(?:\s+run)?\s+build\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+(?:--bun\s+)?)?build\b/.test(dockerfileText);
  return [
    ...(missingDeployed
      ? [
          {
            level: "warn" as const,
            text:
              `your Dockerfile does not set ${DEPLOYED_ENV}, and without it the container starts as a local instance: no ` +
              `mount check, no lease, no storage owner. Add \`ENV ${DEPLOYED_ENV}=1\` (see a generated Dockerfile).`,
          },
        ]
      : []),
    ...(missingName
      ? [
          {
            level: "warn" as const,
            text:
              `your Dockerfile does not set ${INSTANCE_NAME_ENV}, and a deployed container refuses to start without it. Add ` +
              `\`ENV ${INSTANCE_NAME_ENV}=${name}\`, or set it on the container.`,
          },
        ]
      : []),
    ...(missingBuild
      ? [
          {
            level: "warn" as const,
            text:
              `your Dockerfile does not run \`fastagent build\`: \`start\` opens dist/, which a build context that follows ` +
              `.gitignore leaves out. Add \`RUN ./node_modules/.bin/fastagent build\` after copying the agent.`,
          },
        ]
      : []),
  ];
}
