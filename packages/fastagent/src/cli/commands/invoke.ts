/**
 * `fastagent invoke [message]`: send ONE message (positional, `-`, or piped stdin) to the agent, stream its answer,
 * then exit. `--session <id>` continues an existing session; `--conversation <name>` reuses or creates a caller-named
 * session; `--url` or `--remote <name>` targets a deployed instance over its Agent API.
 */
import {
  type Agent,
  AgentError,
  type InvokeApi,
  type MessageStreamEvent,
  type RemoteAgent,
  type SessionSettings,
} from "@fastagent-sh/client/agent-api";
import { modelRefOf } from "../../model-ref.ts";
import { connectAgent } from "@fastagent-sh/client";
import { log } from "../../log.ts";
import { resolveStateRoot } from "../../paths.ts";
import { runInvokeJson, runInvokeStream } from "../invoke-stream.ts";
import { reachOwner } from "../owner.ts";
import { failStartup, failUsage } from "../fail.ts";
import { resolveRemoteTarget } from "../deployment.ts";
import { type InstanceFlags, instanceInputs } from "../instance.ts";

export interface InvokeOptions {
  model?: string;
  harness?: string;
  sandbox?: string;
  sandboxProvider?: string;
  /** false ⇔ `--no-input`. */
  input?: boolean;
  json?: boolean;
  session?: string;
  conversation?: string;
  /** Continue the most recently updated session. */
  last?: boolean;
  /** A served agent's base URL: the message goes there, over its Agent API. */
  url?: string;
  /** A named remote from ~/.config/fastagent/remotes.json. */
  remote?: string;
  /** The key `url` or `remote` is called with; else the first `FASTAGENT_API_KEY` of the environment. */
  key?: string;
  instance?: InstanceFlags;
}

/** A refusal as the line an operator reads: its code, then what it says. */
const refusal = (error: unknown) =>
  error instanceof AgentError ? new Error(`${error.code}: ${error.message}`) : error;

/** What to do about a model with no credential, where the answer came from. */
const LOCAL_AUTH_HINT = "sign in with `fastagent login`, or set the provider's API key in .secrets/.env";
const DEPLOYED_AUTH_HINT = "set the provider's API key in the deployment's environment";

/** Print the message's answer as it is written, then exit with what it ended as: 0 only for `completed`. */
async function answer(
  events: AsyncIterable<MessageStreamEvent>,
  json: boolean | undefined,
  authHint: string,
  stopOnInterrupt?: boolean,
  interruptTargetFlags?: string,
): Promise<number> {
  // Both renderers exit 1 unless the message completed: CI gates on it.
  const streamOpts =
    stopOnInterrupt || interruptTargetFlags !== undefined
      ? {
          ...(stopOnInterrupt ? { stopOnInterrupt: true } : {}),
          ...(interruptTargetFlags === undefined ? {} : { interruptTargetFlags }),
        }
      : undefined;
  let wrote = false;
  const exitCode = json
    ? await runInvokeJson(events, (line) => process.stdout.write(`${line}\n`), streamOpts)
    : await runInvokeStream(
        events,
        (text) => {
          wrote = true;
          process.stdout.write(text);
        },
        (line) => console.error(line),
        authHint,
        streamOpts,
      );
  if (!json && wrote) process.stdout.write("\n");
  return exitCode;
}

function announceSession(
  events: AsyncIterable<MessageStreamEvent>,
  continueFlags?: (sessionId: string) => string,
): AsyncIterable<MessageStreamEvent> {
  async function* tapped(): AsyncGenerator<MessageStreamEvent> {
    let announced = false;
    for await (const event of events) {
      if (!announced && event.type === "message") {
        announced = true;
        const sid = event.message.sessionId;
        const flags = continueFlags ? continueFlags(sid) : `--session ${sid}`;
        console.error(`[fastagent] session ${sid} (continue it with ${flags})`);
      }
      yield event;
    }
  }
  return tapped();
}

function hasInvokeStream(agent: Agent): agent is RemoteAgent {
  return typeof (agent as Partial<InvokeApi>).invokeStream === "function";
}

function remoteContinueFlags(opts: InvokeOptions): (sessionId: string) => string {
  const target =
    opts.remote !== undefined ? `--remote ${opts.remote}` : opts.url !== undefined ? `--url ${opts.url}` : undefined;
  return (sessionId) => (target === undefined ? `--session ${sessionId}` : `${target} --session ${sessionId}`);
}

/** `--url` / `--remote`: send through a served agent's Agent API; nothing opens locally. */
async function runRemoteInvoke(
  message: string,
  target: { agent: RemoteAgent; label: string; defaultSessionId?: string },
  opts: InvokeOptions,
) {
  let settings: SessionSettings | undefined;
  try {
    settings = opts.model === undefined ? undefined : { model: modelRefOf(opts.model, "--model") };
  } catch (error) {
    failUsage(error instanceof Error ? error.message : String(error));
  }
  const effectiveOpts =
    opts.session === undefined &&
    opts.conversation === undefined &&
    opts.last !== true &&
    target.defaultSessionId !== undefined
      ? { ...opts, session: target.defaultSessionId }
      : opts;
  await invokeThrough(
    target.agent,
    target.label,
    message,
    effectiveOpts,
    settings,
    DEPLOYED_AUTH_HINT,
    remoteContinueFlags(opts),
  );
}

interface InvokeOverApiOptions {
  session?: string;
  conversation?: string;
  last?: boolean;
  settings?: SessionSettings;
  json?: boolean;
  authHint: string;
  stopOnInterrupt?: boolean;
  interruptTargetFlags?: string;
  /** The flags printed after `continue it with …`; defaults to `--session <sessionId>`. */
  continueFlags?: (sessionId: string) => string;
}

/**
 * Send one message through an Agent API client (`agent`), stream its answer to stdout (text or NDJSON) and progress to
 * stderr, and return the CLI exit code (0 only for `completed`). Throws on session lookup/creation refusal.
 */
async function invokeOverApi(
  agent: Agent,
  where: string,
  message: string,
  opts: InvokeOverApiOptions,
): Promise<number> {
  console.error(`[fastagent] invoke: ${where}`);
  if (opts.last) {
    const page = await agent.sessions.list({ limit: 1 }).catch((error: unknown) => {
      throw refusal(error);
    });
    const latest = page.data[0];
    if (latest === undefined) {
      failUsage(`--last: no previous session found at ${where}; omit --last to start a new session`);
    }
    const sessionId = await remoteSession(agent, latest.id, opts.settings, where).catch((error: unknown) => {
      throw refusal(error);
    });
    const flags = opts.continueFlags ? opts.continueFlags(sessionId) : `--session ${sessionId}`;
    console.error(`[fastagent] session ${sessionId} (continue it with ${flags})`);
    return answer(
      agent.messages.stream({ sessionId, content: message }),
      opts.json,
      opts.authHint,
      opts.stopOnInterrupt,
      opts.interruptTargetFlags,
    );
  }
  if (opts.session === undefined && hasInvokeStream(agent)) {
    const events = agent.invokeStream({
      content: message,
      ...(opts.conversation === undefined ? {} : { conversation: opts.conversation }),
      ...(opts.settings === undefined ? {} : { session: opts.settings }),
    });
    return answer(
      announceSession(events, opts.continueFlags),
      opts.json,
      opts.authHint,
      opts.stopOnInterrupt,
      opts.interruptTargetFlags,
    );
  }
  if (opts.conversation !== undefined) {
    throw new Error(`--conversation is not supported by ${where}`);
  }
  const sessionId = await remoteSession(agent, opts.session, opts.settings, where).catch((error: unknown) => {
    throw refusal(error);
  });
  const flags = opts.continueFlags ? opts.continueFlags(sessionId) : `--session ${sessionId}`;
  console.error(`[fastagent] session ${sessionId} (continue it with ${flags})`);
  return answer(
    agent.messages.stream({ sessionId, content: message }),
    opts.json,
    opts.authHint,
    opts.stopOnInterrupt,
    opts.interruptTargetFlags,
  );
}

/** Internal control-flow signal when a running local serve handled the message before local model resolution. */
class HandledByOwner extends Error {}

/** Send `message` through the Agent API of a served instance: a deployment's, or the local serve that owns this one. */
async function invokeThrough(
  agent: Agent,
  where: string,
  message: string,
  opts: InvokeOptions,
  settings: SessionSettings | undefined,
  authHint: string,
  continueFlags?: (sessionId: string) => string,
): Promise<void> {
  const interruptTargetFlags =
    opts.remote !== undefined ? `--remote ${opts.remote}` : opts.url !== undefined ? `--url ${opts.url}` : undefined;
  const exitCode = await invokeOverApi(agent, where, message, {
    ...(opts.session === undefined ? {} : { session: opts.session }),
    ...(opts.conversation === undefined ? {} : { conversation: opts.conversation }),
    ...(opts.last === true ? { last: true } : {}),
    ...(settings === undefined ? {} : { settings }),
    ...(opts.json === undefined ? {} : { json: opts.json }),
    authHint,
    ...(interruptTargetFlags === undefined ? {} : { interruptTargetFlags }),
    ...(continueFlags === undefined ? {} : { continueFlags }),
  }).catch(failStartup);
  if (exitCode !== 0) process.exit(exitCode);
}

/** The served agent's session to send into: a new one, or `sessionId`, set to `--model` when one is given. */
async function remoteSession(
  agent: Agent,
  sessionId: string | undefined,
  settings: SessionSettings | undefined,
  url: string,
): Promise<string> {
  if (sessionId === undefined) return (await agent.sessions.create(settings)).id;
  const found = settings === undefined ? agent.sessions.get(sessionId) : agent.sessions.update(sessionId, settings);
  await found.catch((error: unknown) => {
    if (error instanceof AgentError && error.code === "not_found") {
      throw new Error(`--session ${sessionId}: no such session at ${url}; pass an id an earlier invoke printed`);
    }
    throw error;
  });
  return sessionId;
}

/**
 * Resolve one invoke message from a positional argument, `-`, or piped stdin.
 * Returns `{ ok: false, error }` instead of exiting so every caller reports usage errors in its own format.
 */
async function readInvokeMessage(
  given: string | undefined,
): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const command = "fastagent invoke";
  if (given !== undefined && given !== "-") {
    if (given.trim() === "") return { ok: false, error: "message must not be empty" };
    return { ok: true, message: given };
  }
  if (given === undefined && process.stdin.isTTY === true) {
    return { ok: false, error: `missing message: pass <message> or pipe stdin (e.g. echo "hi" | ${command})` };
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  const piped = Buffer.concat(chunks).toString("utf8");
  if (piped.trim() === "") {
    return { ok: false, error: "missing message: pass <message> or pipe non-empty stdin" };
  }
  return { ok: true, message: piped.replace(/\r?\n$/, "") };
}

export async function runInvoke(given: string | undefined, dirArg: string, opts: InvokeOptions): Promise<void> {
  if (opts.url !== undefined && opts.remote !== undefined) {
    failUsage("pass either --url or --remote, not both");
  }
  if (opts.url === undefined && opts.remote === undefined && opts.key !== undefined) {
    failUsage("--key is the key --url or --remote calls with: pass --url or --remote too");
  }
  if (opts.session !== undefined && opts.conversation !== undefined) {
    failUsage("pass either --session or --conversation, not both");
  }
  if (opts.last === true && (opts.session !== undefined || opts.conversation !== undefined)) {
    failUsage("--last cannot be combined with --session or --conversation");
  }
  if (opts.conversation !== undefined && opts.conversation.trim() === "") {
    failUsage("--conversation must not be empty");
  }
  const input = await readInvokeMessage(given);
  if (!input.ok) failUsage(input.error);
  const message = input.message;
  if (opts.url !== undefined || opts.remote !== undefined) {
    const remoteTarget = await resolveRemoteTarget(dirArg, opts, opts.instance);
    if (remoteTarget !== undefined) return runRemoteInvoke(message, remoteTarget, opts);
  }
  const [{ openServing }, { loadSourceDefinition }, { resolveHarnessSelection }, { enterAgentCommand, reportAuth }] =
    await Promise.all([
      import("../../harnesses/instance-lifecycle.ts"),
      import("../../harnesses/assembly.ts"),
      import("../../harnesses/config.ts"),
      import("../shared.ts"),
    ]);
  let entered: Awaited<ReturnType<typeof enterAgentCommand>>;
  try {
    entered = await enterAgentCommand(
      dirArg,
      { ...opts, input: opts.input !== false && opts.json !== true },
      async (target, enteredInstance) => {
        // A running serve of this instance owns its storage and answers with its own model: the message goes through it
        // (owner.ts), before any model is asked for here.
        const owner = await reachOwner(resolveStateRoot(target, enteredInstance.configEnv)).catch(failStartup);
        if (owner === undefined) return;
        let settings: SessionSettings | undefined;
        try {
          settings = opts.model === undefined ? undefined : { model: modelRefOf(opts.model, "--model") };
        } catch (error) {
          failUsage(error instanceof Error ? error.message : String(error));
        }
        const agent = connectAgent(owner.url, { apiKey: owner.key });
        await invokeThrough(
          agent,
          `${target}, through its serve at ${owner.url}`,
          message,
          opts,
          settings,
          LOCAL_AUTH_HINT,
        );
        throw new HandledByOwner();
      },
    );
  } catch (error) {
    if (error instanceof HandledByOwner) return;
    throw error;
  }
  const { agentDir, modelSpec, instance } = entered;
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
  const { agent, invoker, models, config } = await openServing(definition, {
    model: modelSpec,
    harness: selection.harness,
    ...(selection.sandbox === undefined ? {} : { sandbox: selection.sandbox }),
    ...(selection.sandboxProvider === undefined ? {} : { sandboxProvider: selection.sandboxProvider }),
    ...instanceInputs(agentDir, { instance }),
    // What an earlier serve accepted is a serve's to finish: this process would cut it off at its exit.
    unfinished: "refuse",
  }).catch(failStartup);
  const { thinkingLevel } = config;
  const settings = {
    model: modelRefOf(modelSpec, "the model"),
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
  };
  const invokable: RemoteAgent = {
    ...agent,
    invoke: invoker.invoke,
    invokeStream: invoker.invokeStream,
  };
  let exitCode: number;
  try {
    await reportAuth(models, modelSpec, agentDir);
    exitCode = await invokeOverApi(invokable, `${agentDir} (${modelSpec})`, message, {
      ...(opts.session === undefined ? {} : { session: opts.session }),
      ...(opts.conversation === undefined ? {} : { conversation: opts.conversation }),
      ...(opts.last === true ? { last: true } : {}),
      settings,
      ...(opts.json === undefined ? {} : { json: opts.json }),
      authHint: LOCAL_AUTH_HINT,
      stopOnInterrupt: true,
    });
  } catch (error) {
    await agent.close().catch((closeError: unknown) => {
      log.warn(`[fastagent] closing agent after invoke failure failed: ${String(closeError)}`);
    });
    failStartup(error);
  }
  await agent.close();
  if (exitCode !== 0) process.exit(exitCode);
}
