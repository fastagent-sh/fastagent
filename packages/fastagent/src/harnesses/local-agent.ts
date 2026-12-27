/**
 * Public in-process embedding facade (`openAgent` / `LocalAgent`): opens an instance via `openServing` and manages
 * the `idle | serving | served | closed` state machine for `serve()` and `close()`.
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import { type Agent, type InvokeApi, agentError } from "@fastagent-sh/client/agent-api";
import type { SecretInput, SecretValuesInput } from "../declared-secrets.ts";
import { type AgentDefinition, assertDefinition } from "../definition/definition.ts";
import { DATABASE_URL_ENV, STATE_DIRNAME } from "../paths.ts";
import type { PostgresDatabase } from "../postgres.ts";
import { PromiseFailure, fromPromise, originalError } from "../promise-bridge.ts";
import type { ServeProtocolsOptions, Service } from "../service.ts";
import { NOT_HOSTED } from "../serving-command.ts";
import type { HarnessProvider } from "../harness.ts";
import { isRemoteSandboxSetting, resolveCodingTools } from "./config.ts";
import type { HarnessName, SandboxSetting } from "./define.ts";
import type { ContextLayersInput } from "./layers.ts";
import type { VerifyApprovalHook } from "../interrupts/index.ts";
import type { WorkspaceContext, WorkspaceHooks } from "./instance-lifecycle.ts";

export type { WorkspaceContext, WorkspaceHooks };

/** An agent opened in this process: the Agent API, and how it is served and operated. */
export interface LocalAgent extends Agent, InvokeApi {
  /**
   * `/health` and the Agent API under `/v1` when `apiKeys` holds a key: a Fetch
   * handler, or a server of its own (`listen`).
   */
  serve(options?: ServeAgentOptions): Promise<Service>;
  /** Resolves once the instance stops serving (explicit `close()` or single-writer lease loss). */
  readonly closed?: Promise<void>;
  /** Whether the runtime is ready to accept work (false as soon as shutdown starts, before cleanup settles). */
  ready(): boolean;
  /**
   * Whether the process has work in flight (a message not yet ended or an active login flow),
   * for graceful drain and scale-to-zero liveness probes.
   */
  busy(): boolean;
  /**
   * Atomically replace runtime secrets (`needs()`, model provider keys, HTTP MCP headers, stdio MCP child envs,
   * and sanitized subprocess envs) without releasing storage leases or dropping active SSE streams.
   */
  updateSecrets(secrets: SecretValuesInput): Promise<void>;
  /** Close what `serve` started, then release the instance's storage. */
  close(): Promise<void>;
}

export interface ServeAgentOptions {
  /** The keys a Caller of the Agent API may present. */
  apiKeys?: readonly SecretInput[];
  /** Mount `/v1/auth/*` endpoints for remote OAuth / API-key provider sign-in. Default: false. */
  remoteAuth?: boolean;
  /** Optional stateless protocol projections mounted directly on this service (`"all"` or `{ uiStream, agUi, a2a }`). */
  protocols?: "all" | ServeProtocolsOptions;
  /** Optional bounded drain window (ms) during `service.close()` for active turns to settle before closing. */
  drainTimeoutMs?: number;
}

export interface OpenAgentOptions {
  /**
   * The instance root, absolute: the agent's working directory, with local SQLite state in `<root>/.state`.
   * Optional when backed by PostgreSQL (`database` or `secrets.FASTAGENT_DATABASE_URL`) AND either
   * `codingTools: false` or a remote `sandbox` provider is configured (with no local `workspace` hooks).
   */
  root?: string;
  /** The instance's name: one path segment. Default: the definition's, as one. */
  name?: string;
  /**
   * The values the agent's code (`needs`), its MCP servers (`${VAR}`) and its model's authentication read by name. The
   * only source of them: nothing is read from the process's environment or from a file, so pass what the agent needs
   * (`process.env` is a choice an app can make).
   */
  secrets?: SecretValuesInput;
  /**
   * The base environment of the processes the agent starts (its commands, stdio MCP servers, skill scripts). Default:
   * empty; `baseEnv(process.env)` is an app's own. The commands of the agent's declared packages come ahead on its
   * `PATH`, and the secrets the definition declares are added; nothing else of the host's reaches them.
   */
  env?: Readonly<Record<string, string>>;
  /** `"provider/modelId"`, over the definition's: what a session that names none answers with. */
  model?: string;
  /** Runtime harness override (`"pi-durable"`, `"dsh"`, another `@fastagent-sh/harness-<name>`, or a `HarnessProvider`). */
  harness?: HarnessName | HarnessProvider;
  /**
   * Unified sandbox override (`"off"`, `"workspace"`, `"read-only"`, `"e2b"`, `"vercel:read-only"`,
   * `{ provider, mode, options }`, or a `SandboxProvider` instance).
   */
  sandbox?: SandboxSetting;
  /**
   * PostgreSQL database for instance sessions instead of `<root>/.state/agent.sqlite`, overriding
   * `secrets.FASTAGENT_DATABASE_URL`. Requires `name` to identify the instance.
   */
  database?: PostgresDatabase;
  /** Optional cloud workspace hydrate/flush lifecycle hooks executed inside the single-writer lease boundary. */
  workspace?: WorkspaceHooks;
  /**
   * Optional ordered read-only runtime context layers (instructions, skills, hideSkills, defaults, mcpServers)
   * applied over the immutable agent artifact from broadest to narrowest.
   */
  layers?: ContextLayersInput;
  /**
   * Optional host responder authority verifier invoked before waking a parked `awaiting_approval` tool call.
   * Return `{ ok: false, reason }` to supersede the stale interrupt and raise a fresh approval request (or set
   * `mode: "reject"` to fail the resolve call with `unauthorized` without consuming the interrupt).
   */
  verifyApproval?: VerifyApprovalHook;
}

function hasDatabaseSecret(secrets: SecretValuesInput | undefined): boolean {
  const raw = secrets?.[DATABASE_URL_ENV];
  if (raw === undefined) return false;
  const value = Redacted.isRedacted(raw) ? Redacted.value(raw) : raw;
  return typeof value === "string" && value.trim() !== "";
}

function locationOf(definition: AgentDefinition, options: OpenAgentOptions): { workdir: string; stateRoot: string } {
  const { root } = options;
  if (root !== undefined) {
    if (typeof root !== "string" || !isAbsolute(root)) {
      throw new Error(`root must be an absolute path, and is ${JSON.stringify(root)}`);
    }
    return { workdir: root, stateRoot: join(root, STATE_DIRNAME) };
  }
  const hasPostgres = options.database !== undefined || hasDatabaseSecret(options.secrets);
  if (!hasPostgres) {
    throw new Error(
      `root is required unless PostgreSQL storage is configured (pass database or secrets.${DATABASE_URL_ENV})`,
    );
  }
  if (options.workspace !== undefined) {
    throw new Error("root is required when workspace hydrate/flush hooks are configured");
  }
  if (definition.config.dshPtc) throw new Error("root is required for local dshPtc programs");
  const codingTools = resolveCodingTools(definition.config.codingTools);
  const effectiveSandbox = options.sandbox ?? definition.config.sandbox;
  const hasRemoteSandbox = isRemoteSandboxSetting(effectiveSandbox);
  if (codingTools.length > 0 && !hasRemoteSandbox) {
    throw new Error(
      "root is required when local codingTools are enabled (set codingTools: false or pass a remote sandbox for rootless PostgreSQL embedding)",
    );
  }
  const virtualRoot = join(tmpdir(), "fastagent-rootless", randomUUID());
  return { workdir: virtualRoot, stateRoot: join(virtualRoot, STATE_DIRNAME) };
}

/**
 * Open one instance of `definition`, the default export of an agent's package, the way `dev` and `start` do before they
 * serve: its code built with the secrets it declares, its environment and the instance's storage, which
 * one process holds at a time. Nothing reaches the agent until `serve`.
 */
export async function openAgent(definition: AgentDefinition, options: OpenAgentOptions): Promise<LocalAgent> {
  if ("codemode" in options)
    throw new Error("openAgent: unknown option codemode; configure piCodemode or dshPtc on the program");
  const checkedDefinition = assertDefinition(definition);
  const { workdir, stateRoot } = locationOf(checkedDefinition, options);
  const { openServing, runServingPromise, trackInFlightClose } = await import("./instance-lifecycle.ts");
  const opened = await openServing(checkedDefinition, {
    workdir,
    ...(options.root === undefined ? { projectDir: checkedDefinition.dir } : {}),
    stateRoot,
    secrets: options.secrets ?? {},
    env: options.env ?? {},
    ownEnv: options.env ?? {},
    runsAs: NOT_HOSTED,
    ...(options.name === undefined ? {} : { name: options.name }),
    auth: "state",
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.harness === undefined ? {} : { harness: options.harness }),
    ...(options.sandbox === undefined ? {} : { sandbox: options.sandbox }),
    ...(options.database === undefined ? {} : { database: options.database }),
    ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
    ...(options.layers === undefined ? {} : { layers: options.layers }),
    ...(options.verifyApproval === undefined ? {} : { verifyApproval: options.verifyApproval }),
  });
  const { agent, invoker } = opened;
  type LocalAgentState =
    | { readonly _tag: "idle" }
    | { readonly _tag: "serving"; readonly ready: Deferred.Deferred<Service, PromiseFailure> }
    | { readonly _tag: "served"; readonly service: Service }
    | { readonly _tag: "closed"; readonly done: Deferred.Deferred<void, PromiseFailure> };
  const state = Ref.makeUnsafe<LocalAgentState>({ _tag: "idle" });

  const serveEffect = Effect.fn("serving.localAgent.serve")(function* (serveOptions: ServeAgentOptions = {}) {
    const decision = yield* Ref.modify(
      state,
      (
        current,
      ): readonly [
        (
          | { readonly _tag: "lead"; readonly ready: Deferred.Deferred<Service, PromiseFailure> }
          | { readonly _tag: "refused"; readonly reason: string }
        ),
        LocalAgentState,
      ] => {
        if (current._tag === "closed") return [{ _tag: "refused", reason: "this agent is closed" }, current];
        if (current._tag !== "idle") return [{ _tag: "refused", reason: "this agent is already served" }, current];
        const ready = Deferred.makeUnsafe<Service, PromiseFailure>();
        return [
          { _tag: "lead", ready },
          { _tag: "serving", ready },
        ];
      },
    );
    if (decision._tag === "refused") {
      return yield* Effect.fail(new PromiseFailure(new Error(decision.reason)));
    }
    const outcome = yield* Effect.uninterruptible(
      fromPromise(async () => {
        const { serveAgent } = await import("../service.ts");
        return serveAgent(opened, serveOptions);
      }).pipe(
        Effect.exit,
        Effect.tap((exit) =>
          Ref.update(state, (current): LocalAgentState => {
            if (current._tag !== "serving" || current.ready !== decision.ready) return current;
            return Exit.isSuccess(exit) ? { _tag: "served", service: exit.value } : { _tag: "idle" };
          }),
        ),
        Effect.tap((exit) => Deferred.done(decision.ready, exit)),
      ),
    );
    return yield* outcome;
  });

  const closeEffect = Effect.fn("serving.localAgent.close")(function* () {
    const decision = yield* Ref.modify(
      state,
      (
        current,
      ): readonly [
        (
          | { readonly _tag: "join"; readonly done: Deferred.Deferred<void, PromiseFailure> }
          | {
              readonly _tag: "lead";
              readonly done: Deferred.Deferred<void, PromiseFailure>;
              readonly previous: LocalAgentState;
            }
        ),
        LocalAgentState,
      ] => {
        if (current._tag === "closed") return [{ _tag: "join", done: current.done }, current];
        const done = Deferred.makeUnsafe<void, PromiseFailure>();
        return [
          { _tag: "lead", done, previous: current },
          { _tag: "closed", done },
        ];
      },
    );
    if (decision._tag === "join") return yield* Deferred.await(decision.done);
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        let service: Service | undefined;
        if (decision.previous._tag === "served") {
          service = decision.previous.service;
        } else if (decision.previous._tag === "serving") {
          const servedExit = yield* Effect.exit(Deferred.await(decision.previous.ready));
          if (Exit.isSuccess(servedExit)) service = servedExit.value;
        }
        const failures: unknown[] = [];
        if (service !== undefined) {
          const serviceClose = service.close;
          const exit = yield* Effect.exit(fromPromise(() => serviceClose()));
          if (Exit.isFailure(exit)) failures.push(originalError(exit.cause));
        }
        const agentExit = yield* Effect.exit(fromPromise(() => agent.close()));
        if (Exit.isFailure(agentExit)) failures.push(originalError(agentExit.cause));
        const finalExit =
          failures.length === 0
            ? Exit.void
            : Exit.fail(
                new PromiseFailure(
                  failures.length === 1 ? failures[0] : new AggregateError(failures, "the agent did not close cleanly"),
                ),
              );
        yield* Deferred.done(decision.done, finalExit);
      }),
    );
    return yield* Deferred.await(decision.done);
  });

  let localClose: Promise<void> | undefined;
  return {
    info: agent.info,
    usage: agent.usage,
    sessions: agent.sessions,
    messages: agent.messages,
    invoke: invoker.invoke,
    invokeStream: invoker.invokeStream,
    ...(agent.closed === undefined ? {} : { closed: agent.closed }),
    ready: () => Ref.getUnsafe(state)._tag !== "closed" && (agent.ready?.() ?? true),
    busy: () => opened.busy(),
    updateSecrets: async (nextSecrets) => {
      if (Ref.getUnsafe(state)._tag === "closed") {
        throw agentError("unavailable", "The agent is closed");
      }
      await opened.updateSecrets(nextSecrets);
    },
    serve: (serveOptions = {}) => runServingPromise(serveEffect(serveOptions)),
    close: () => {
      if (localClose === undefined) {
        localClose = runServingPromise(closeEffect());
        trackInFlightClose(opened.storageKey, localClose);
      }
      return localClose;
    },
  };
}
