/**
 * `fastagent interrupt <list|approve|deny|submit>`: inspect and resolve durable human-in-the-loop (HITL)
 * tool approvals and structured-input interrupts against a remote deployment, a running local serve, or local storage.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import * as Redacted from "effect/Redacted";
import {
  type Agent,
  AgentError,
  type Json,
  type Message,
  type PendingInterrupt,
  type ResolveInterruptRequest,
} from "@fastagent-sh/client/agent-api";
import { connectAgent } from "@fastagent-sh/client";
import { loadSourceDefinition, modelSpecFor } from "../../harnesses/assembly.ts";
import { resolveHarnessSelection } from "../../harnesses/config.ts";
import { openServing } from "../../harnesses/instance-lifecycle.ts";
import { resolveStateRoot } from "../../paths.ts";
import { readDatabaseUrlEnv } from "../../process-env.ts";
import { type RemoteTargetFlags, resolveRemoteTarget } from "../deployment.ts";
import { agentDirOrExit, failStartup, failUsage } from "../fail.ts";
import { type InstanceFlags, enterInstance, instanceInputs } from "../instance.ts";
import { reachOwner } from "../owner.ts";

export interface InterruptCommandOptions extends RemoteTargetFlags {
  json?: boolean;
  session?: string;
  reason?: string;
  data?: string;
  wait?: string;
  harness?: string;
  sandbox?: string;
  sandboxProvider?: string;
  instance?: InstanceFlags;
}

const DEFAULT_RESOLVE_WAIT_SECONDS = 30;

const refusal = (error: unknown) =>
  error instanceof AgentError ? new Error(`${error.code}: ${error.message}`) : error;

function parseWaitSeconds(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_RESOLVE_WAIT_SECONDS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    failUsage(`--wait must be a non-negative number of seconds, got "${raw}"`);
  }
  return parsed;
}

function requireInterruptArgs(
  subcommand: "approve" | "deny" | "submit",
  interruptId: string | undefined,
  sessionId: string | undefined,
): { readonly interruptId: string; readonly sessionId: string } {
  const id = interruptId?.trim();
  if (!id) {
    failUsage(`interrupt ${subcommand} requires an <interruptId>`);
  }
  const sid = sessionId?.trim();
  if (!sid) {
    failUsage(`interrupt ${subcommand} requires --session <sessionId>`);
  }
  return { interruptId: id, sessionId: sid };
}

async function readSubmitInput(dataFlag: string | undefined): Promise<Record<string, Json>> {
  let raw: string;
  if (dataFlag !== undefined && dataFlag !== "-") {
    raw = dataFlag;
  } else if (dataFlag === undefined && process.stdin.isTTY === true) {
    failUsage('interrupt submit requires --data \'{"key":"value"}\' or piped JSON on stdin (or --data -)');
  } else {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
    }
    raw = Buffer.concat(chunks).toString("utf8");
    if (raw.trim() === "") {
      failUsage("interrupt submit requires non-empty JSON input via --data or stdin");
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    failUsage(`invalid JSON for --data: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    failUsage("interrupt submit input must be a JSON object (e.g. '{\"confirmed\":true}')");
  }
  return parsed as Record<string, Json>;
}

function remoteFlagPrefix(opts: RemoteTargetFlags): string {
  if (opts.remote !== undefined) return ` --remote ${opts.remote}`;
  if (opts.url !== undefined) return ` --url ${opts.url}`;
  return "";
}

async function withInterruptAgent<T>(
  dirArg: string,
  opts: InterruptCommandOptions,
  mode: { readonly readOnly: boolean; readonly onEmptyLocalStorage: () => T },
  work: (agent: Agent) => Promise<T>,
): Promise<T> {
  const remoteTarget = await resolveRemoteTarget(dirArg, opts, opts.instance);
  if (remoteTarget !== undefined) {
    if (opts.harness !== undefined || opts.sandbox !== undefined || opts.sandboxProvider !== undefined) {
      const flagName = opts.remote !== undefined ? "--remote" : "--url";
      failUsage(
        `--harness/--sandbox/--sandbox-provider configures a local run, and ${flagName} calls a served instance`,
      );
    }
    return work(remoteTarget.agent);
  }

  const agentDir = agentDirOrExit(resolve(dirArg));
  const instance = enterInstance(agentDir, opts.instance);
  const stateRoot = resolveStateRoot(agentDir, instance.configEnv);
  const owner = await reachOwner(stateRoot);
  if (
    owner !== undefined &&
    opts.harness === undefined &&
    opts.sandbox === undefined &&
    opts.sandboxProvider === undefined
  ) {
    const client = connectAgent(owner.url, { apiKey: owner.key });
    return work(client);
  }

  const definition = await loadSourceDefinition(agentDir).catch(failStartup);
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
    return mode.onEmptyLocalStorage();
  }

  const modelSpec = modelSpecFor(definition.config, undefined, instance.configEnv);
  const opened = await openServing(definition, {
    ...(modelSpec === undefined ? {} : { model: modelSpec }),
    harness: selection.harness,
    ...(selection.sandbox === undefined ? {} : { sandbox: selection.sandbox }),
    ...(selection.sandboxProvider === undefined ? {} : { sandboxProvider: selection.sandboxProvider }),
    ...(mode.readOnly ? { inspectOnly: true } : {}),
    ...instanceInputs(agentDir, { instance }),
  }).catch(failStartup);

  try {
    return await work(opened.agent);
  } finally {
    await opened.agent.close().catch(() => undefined);
  }
}

export async function runInterruptList(dirArg: string, opts: InterruptCommandOptions): Promise<void> {
  const filterSession = opts.session?.trim();
  if (opts.session !== undefined && !filterSession) {
    failUsage("--session must not be empty");
  }

  await withInterruptAgent(
    dirArg,
    opts,
    {
      readOnly: true,
      onEmptyLocalStorage: () => {
        if (opts.json) console.log(JSON.stringify({ data: [] }));
        else console.error("[fastagent] no pending interrupts");
      },
    },
    async (agent) => {
      const interrupts: PendingInterrupt[] = [];
      if (filterSession !== undefined) {
        const session = await agent.sessions.get(filterSession).catch((err: unknown) => failStartup(refusal(err)));
        if (session.interrupts !== undefined) interrupts.push(...session.interrupts);
      } else {
        let cursor: string | undefined;
        for (;;) {
          const page = await agent.sessions
            .list(cursor === undefined ? { limit: 100 } : { limit: 100, after: cursor })
            .catch((err: unknown) => failStartup(refusal(err)));
          for (const session of page.data) {
            if (session.interrupts !== undefined && session.interrupts.length > 0) {
              interrupts.push(...session.interrupts);
            }
          }
          if (page.next === undefined || page.next === cursor) break;
          cursor = page.next;
        }
      }

      if (opts.json) {
        console.log(JSON.stringify({ data: interrupts }));
        return;
      }
      if (interrupts.length === 0) {
        console.error("[fastagent] no pending interrupts");
        return;
      }
      const remoteFlags = remoteFlagPrefix(opts);
      for (const item of interrupts) {
        console.log(`${item.id}  ${item.kind.padEnd(8)}  ${item.sessionId}  ${item.toolName}  ${item.summary}`);
        const nextCmd =
          item.kind === "input"
            ? `fastagent interrupt submit ${item.id} --session ${item.sessionId}${remoteFlags} --data '{...}'`
            : `fastagent interrupt approve ${item.id} --session ${item.sessionId}${remoteFlags}`;
        console.error(`  next: ${nextCmd}`);
      }
    },
  );
}

function reportResolveResult(message: Message, opts: InterruptCommandOptions): void {
  if (opts.json) {
    console.log(JSON.stringify(message));
  } else if (message.status === "completed" && message.answer?.text) {
    console.log(message.answer.text);
  } else {
    console.log(`${message.id}  ${message.status}`);
    if (message.error !== undefined) {
      console.error(`[fastagent] failed: ${message.error.code}: ${message.error.message}`);
    }
    const nextPending = message.interrupts?.[0];
    if (nextPending !== undefined) {
      const remoteFlags = remoteFlagPrefix(opts);
      const nextCmd =
        nextPending.kind === "input"
          ? `fastagent interrupt submit ${nextPending.id} --session ${nextPending.sessionId}${remoteFlags} --data '{...}'`
          : `fastagent interrupt approve ${nextPending.id} --session ${nextPending.sessionId}${remoteFlags}`;
      console.error(`[fastagent] paused (${message.status}): next: ${nextCmd}`);
    }
  }

  if (message.status === "awaiting_approval" || message.status === "input_required") {
    process.exit(2);
  }
  if (message.status === "failed" || message.status === "cancelled" || message.status === "incomplete") {
    process.exit(1);
  }
  // Always exit explicitly: undici keep-alive sockets from model or remote HTTP calls can otherwise hold the loop open.
  process.exit(0);
}

async function resolveInterrupt(
  dirArg: string,
  request: ResolveInterruptRequest,
  opts: InterruptCommandOptions,
): Promise<void> {
  const wait = parseWaitSeconds(opts.wait);
  const message = await withInterruptAgent(
    dirArg,
    opts,
    {
      readOnly: false,
      onEmptyLocalStorage: () => failStartup(new Error(`not_found: Session ${request.sessionId} not found`)),
    },
    async (agent) => agent.messages.resolve(request, { wait }).catch((err: unknown) => failStartup(refusal(err))),
  );
  reportResolveResult(message, opts);
}

export async function runInterruptApprove(
  interruptId: string | undefined,
  dirArg: string,
  opts: InterruptCommandOptions,
): Promise<void> {
  const ids = requireInterruptArgs("approve", interruptId, opts.session);
  await resolveInterrupt(dirArg, { ...ids, resolution: { action: "approve" } }, opts);
}

export async function runInterruptDeny(
  interruptId: string | undefined,
  dirArg: string,
  opts: InterruptCommandOptions,
): Promise<void> {
  const ids = requireInterruptArgs("deny", interruptId, opts.session);
  await resolveInterrupt(
    dirArg,
    {
      ...ids,
      resolution: {
        action: "deny",
        ...(opts.reason === undefined ? {} : { reason: opts.reason }),
      },
    },
    opts,
  );
}

export async function runInterruptSubmit(
  interruptId: string | undefined,
  dirArg: string,
  opts: InterruptCommandOptions,
): Promise<void> {
  const ids = requireInterruptArgs("submit", interruptId, opts.session);
  const input = await readSubmitInput(opts.data);
  await resolveInterrupt(dirArg, { ...ids, resolution: { action: "submit", input } }, opts);
}
