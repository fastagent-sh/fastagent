/**
 * `fastagent session list` & `fastagent session export <sessionId>`: inspect sessions and export sanitized,
 * credential-free `SessionSnapshot` fixtures from a remote deployment, a running local serve, or local storage
 * without resuming unfinished turns, requiring `needs()` secrets, or creating database files on untouched directories.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import * as Redacted from "effect/Redacted";
import { type Agent, AgentError } from "@fastagent-sh/client/agent-api";
import { connectAgent } from "@fastagent-sh/client";
import { writeFileAtomic } from "../../atomic-write.ts";
import { loadSourceDefinition, modelSpecFor } from "../../harnesses/assembly.ts";
import { resolveHarnessSelection } from "../../harnesses/config.ts";
import { openServing } from "../../harnesses/instance-lifecycle.ts";
import { resolveOverridePath, resolveStateRoot } from "../../paths.ts";
import { readDatabaseUrlEnv, readProcessEnv } from "../../process-env.ts";
import { type RemoteTargetFlags, resolveRemoteTarget } from "../deployment.ts";
import { agentDirOrExit, failStartup, failUsage } from "../fail.ts";
import { type InstanceFlags, enterInstance, instanceInputs } from "../instance.ts";
import { reachOwner } from "../owner.ts";
import { collectSecretValuesForRedaction, exportSessionSnapshot, summarizeUsage } from "../session-snapshot.ts";

export interface SessionCommandOptions extends RemoteTargetFlags {
  json?: boolean;
  limit?: string;
  output?: string;
  harness?: string;
  sandbox?: string;
  sandboxProvider?: string;
  instance?: InstanceFlags;
}

const refusal = (error: unknown) =>
  error instanceof AgentError ? new Error(`${error.code}: ${error.message}`) : error;

async function withTargetAgent<T>(
  dirArg: string,
  opts: SessionCommandOptions,
  onEmptyLocalStorage: () => T,
  work: (agent: Agent, secretValues: readonly string[]) => Promise<T>,
): Promise<T> {
  const remoteTarget = await resolveRemoteTarget(dirArg, opts, opts.instance);
  if (remoteTarget !== undefined) {
    if (opts.harness !== undefined || opts.sandbox !== undefined || opts.sandboxProvider !== undefined) {
      const flagName = opts.remote !== undefined ? "--remote" : "--url";
      failUsage(
        `--harness/--sandbox/--sandbox-provider configures a local run, and ${flagName} calls a served instance`,
      );
    }
    const secretValues = collectSecretValuesForRedaction(readProcessEnv());
    return work(remoteTarget.agent, secretValues);
  }

  const agentDir = agentDirOrExit(resolve(dirArg));
  const instance = enterInstance(agentDir, opts.instance);
  const definition = await loadSourceDefinition(agentDir).catch(failStartup);
  const declaredSecretNames = definition.inputs.secrets.map((s) => s.name);
  const secretValues = collectSecretValuesForRedaction(readProcessEnv(), declaredSecretNames);

  const stateRoot = resolveStateRoot(agentDir, instance.configEnv);
  const owner = await reachOwner(stateRoot);
  if (
    owner !== undefined &&
    opts.harness === undefined &&
    opts.sandbox === undefined &&
    opts.sandboxProvider === undefined
  ) {
    const client = connectAgent(owner.url, { apiKey: owner.key });
    return work(client, secretValues);
  }

  const selection = (() => {
    try {
      return resolveHarnessSelection(
        definition.config,
        {
          ...(opts.harness === undefined ? {} : { harness: opts.harness }),
          ...(opts.sandbox === undefined ? {} : { sandbox: opts.sandbox }),
          ...(opts.sandboxProvider === undefined ? {} : { sandboxProvider: opts.sandboxProvider }),
        },
        instance.configEnv,
      );
    } catch (error) {
      return failUsage(error instanceof Error ? error.message : String(error));
    }
  })();

  const dbUrl = readDatabaseUrlEnv();
  const hasPg = dbUrl !== undefined && Redacted.value(dbUrl).trim() !== "";
  if (!hasPg && !existsSync(join(stateRoot, "agent.sqlite"))) {
    return onEmptyLocalStorage();
  }

  const modelSpec = modelSpecFor(definition.config, undefined, instance.configEnv);
  const opened = await openServing(definition, {
    ...(modelSpec === undefined ? {} : { model: modelSpec }),
    harness: selection.harness,
    ...(selection.sandbox === undefined ? {} : { sandbox: selection.sandbox }),
    inspectOnly: true,
    ...instanceInputs(agentDir, { instance }),
  }).catch(failStartup);

  try {
    return await work(opened.agent, secretValues);
  } finally {
    await opened.agent.close().catch(() => undefined);
  }
}

function parsePositiveLimit(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
    failUsage(`--limit must be an integer between 1 and 100, got "${raw}"`);
  }
  return parsed;
}

export async function runSessionList(dirArg: string, opts: SessionCommandOptions): Promise<void> {
  const limit = parsePositiveLimit(opts.limit);
  await withTargetAgent(
    dirArg,
    opts,
    () => {
      if (opts.json) console.log(JSON.stringify({ data: [] }));
      else console.error("[fastagent] no sessions");
    },
    async (agent) => {
      const page = await agent.sessions
        .list(limit === undefined ? {} : { limit })
        .catch((err: unknown) => failStartup(refusal(err)));
      if (opts.json) {
        console.log(JSON.stringify(page));
        return;
      }
      if (page.data.length === 0) {
        console.error("[fastagent] no sessions");
        return;
      }
      for (const s of page.data) {
        const totals = summarizeUsage(s.usage);
        const title = s.title ? `  "${s.title}"` : "";
        console.log(
          `${s.id}  ${s.status.padEnd(17)}  in:${totals.inputTokens} out:${totals.outputTokens}  $${totals.costUsd.toFixed(4)}${title}`,
        );
      }
    },
  );
}

export async function runSessionExport(
  sessionId: string | undefined,
  dirArg: string,
  opts: SessionCommandOptions,
): Promise<void> {
  const trimmedId = sessionId?.trim();
  if (!trimmedId) {
    failUsage("session export requires a <sessionId>");
  }
  const outPath = opts.output === undefined ? undefined : resolveOverridePath(opts.output);
  if (opts.output !== undefined && (!outPath || opts.output.trim() === "")) {
    failUsage("--output requires a non-empty file path");
  }

  await withTargetAgent(
    dirArg,
    opts,
    () => failStartup(new Error(`not_found: Session ${trimmedId} not found`)),
    async (agent, secretValues) => {
      const snapshot = await exportSessionSnapshot(agent, trimmedId, { secretValues }).catch((err: unknown) =>
        failStartup(refusal(err)),
      );
      const serialized = `${JSON.stringify(snapshot, null, 2)}\n`;
      if (outPath !== undefined) {
        writeFileAtomic(outPath, serialized);
        console.error(`[fastagent] exported session ${trimmedId} (${snapshot.entries.length} entries) to ${outPath}`);
        return;
      }
      process.stdout.write(serialized);
    },
  );
}
