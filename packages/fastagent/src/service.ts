/** The product, as one call: an opened agent becomes a live service: `GET /health`, and the
 * Agent API under `/v1` when it has a key. */
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import type { Agent, AuthApi, InvokeApi } from "@fastagent-sh/client/agent-api";
import { API_PREFIX } from "@fastagent-sh/client/http/contract";
import { createCloseSignal } from "./close-signal.ts";
import { type SecretInput, redactSecret, revealSecret } from "./declared-secrets.ts";
import { text } from "./http/respond.ts";
import { secretEquals } from "./http/secret.ts";
import { type Handler, serveHandler, totalFetch } from "./http/serve.ts";
import { apiHandler, isApiPath } from "./http/server.ts";
import { log } from "./log.ts";
import { PromiseFailure, cleanupQuietly, fromPromise, originalError } from "./promise-bridge.ts";

/** Run `work` at most once uninterruptibly; every caller shares its outcome (Effect 4.0 `cached` does not). */
function once<A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  const outcome = Deferred.makeUnsafe<A, E>();
  const started = Ref.makeUnsafe(false);
  return Effect.gen(function* () {
    const isLeader = yield* Ref.modify(started, (already) => [!already, true] as const);
    if (!isLeader) return yield* Deferred.await(outcome);
    return yield* work.pipe(
      Effect.exit,
      Effect.flatMap((exit) => Deferred.done(outcome, exit)),
      Effect.uninterruptible,
      Effect.andThen(Deferred.await(outcome)),
    );
  });
}

/** The port a serve binds when neither a flag nor `PORT` (start only) names one. */
export const DEFAULT_HTTP_PORT = 8787;

/** What `serve()` answers: `GET /health`, and the Agent API with a key. */
export interface Service {
  /** For an app's own server to route to. */
  fetch(request: Request): Promise<Response>;
  /** Or a server of its own, on this runtime's server: the one way to start one. Answers the port it bound. */
  listen(port: number, host?: string): Promise<number>;
  /** The instance's remote authentication API, when opened on durable storage. */
  readonly auth?: AuthApi;
  /** Whether the service and underlying agent runtime are ready to accept work. */
  ready(): boolean;
  /**
   * Stop the server, giving requests in flight a moment before ending them. It does NOT drain
   * the agent's messages: accepted messages are durable and resume after a restart.
   */
  close(): Promise<void>;
}

/** A serve as the CLI and tests inspect it: whether the Agent API is mounted. */
export interface ServedAgent extends Service {
  /** Whether the Agent API is served, under `/v1`: only with a key. */
  api: boolean;
  /** Mounted stateless protocol projection paths (e.g. `POST /v1/ui-stream`, `POST /v1/ag-ui`, `POST /v1/a2a`). */
  readonly protocolPaths?: readonly string[];
  /** Human-readable active sandbox posture (e.g. `"workspace (e2b)"`, `"read-only (local)"`), omitted when `"off"`. */
  readonly sandboxLabel?: string;
  /** Subscribe to the underlying agent runtime starting shutdown (fires synchronously on close start). */
  onRuntimeClose(listener: () => void): () => void;
}

type ServiceState =
  | { readonly _tag: "idle" }
  | { readonly _tag: "listening"; readonly listener: ReturnType<typeof serveHandler> }
  | { readonly _tag: "closed"; readonly closing: Deferred.Deferred<void, PromiseFailure> };

/** Run an Effect whose failures carry original causes in `PromiseFailure`, rejecting with the original cause. */
async function runServicePromise<A>(effect: Effect.Effect<A, PromiseFailure>): Promise<A> {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  throw originalError(exit.cause);
}

/**
 * A Service over `handler`: answered in process, or served on a server of its own. `endStreams` ends what would hold
 * the server's close open (a Caller watching events), and `shutdown` stops the rest once the server has.
 */
export function serviceOver(
  handler: Handler,
  shutdown: () => Promise<void>,
  endStreams: () => Promise<void> = async () => {},
  isReady: () => boolean = () => true,
): Service {
  const state = Ref.makeUnsafe<ServiceState>({ _tag: "idle" });
  const fetch = totalFetch(handler);

  const listenEffect = Effect.fn("service.listen")(function* (port: number, host?: string) {
    const acquired = yield* Ref.modify(
      state,
      (
        current,
      ): readonly [
        (
          | { readonly _tag: "ok"; readonly listener: ReturnType<typeof serveHandler> }
          | { readonly _tag: "refused"; readonly reason: string }
        ),
        ServiceState,
      ] => {
        if (current._tag === "closed") return [{ _tag: "refused", reason: "the service is closed" }, current];
        if (current._tag === "listening") {
          return [{ _tag: "refused", reason: "the service is already listening" }, current];
        }
        const listener = serveHandler(handler, { port, ...(host === undefined ? {} : { host }) });
        return [
          { _tag: "ok", listener },
          { _tag: "listening", listener },
        ];
      },
    );
    if (acquired._tag === "refused") {
      return yield* Effect.fail(new PromiseFailure(new Error(acquired.reason)));
    }
    const current = acquired.listener;
    return yield* fromPromise(() => current.listening).pipe(
      Effect.onError(() =>
        // A bind that failed holds nothing once its scope is closed, so the service may listen again, elsewhere.
        Ref.update(
          state,
          (s): ServiceState => (s._tag === "listening" && s.listener === current ? { _tag: "idle" } : s),
        ).pipe(Effect.andThen(cleanupQuietly("closing failed listener", current.close))),
      ),
    );
  });

  const closeEffect = Effect.fn("service.close")(function* () {
    const decision = yield* Ref.modify(
      state,
      (
        current,
      ): readonly [
        (
          | { readonly _tag: "join"; readonly closing: Deferred.Deferred<void, PromiseFailure> }
          | {
              readonly _tag: "lead";
              readonly closing: Deferred.Deferred<void, PromiseFailure>;
              readonly listener: ReturnType<typeof serveHandler> | undefined;
            }
        ),
        ServiceState,
      ] => {
        if (current._tag === "closed") return [{ _tag: "join", closing: current.closing }, current];
        const closing = Deferred.makeUnsafe<void, PromiseFailure>();
        const listener = current._tag === "listening" ? current.listener : undefined;
        return [
          { _tag: "lead", closing, listener },
          { _tag: "closed", closing },
        ];
      },
    );
    if (decision._tag === "join") return yield* Deferred.await(decision.closing);
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        // The server first, so nothing new reaches what stops after it; each step runs, and every failure is said.
        const steps: readonly (() => Promise<void>)[] = [
          endStreams,
          () => (decision.listener === undefined ? Promise.resolve() : decision.listener.close()),
          shutdown,
        ];
        const failures: unknown[] = [];
        for (const step of steps) {
          const exit = yield* Effect.exit(fromPromise(step));
          if (Exit.isFailure(exit)) failures.push(originalError(exit.cause));
        }
        const finalExit =
          failures.length === 0
            ? Exit.void
            : Exit.fail(
                new PromiseFailure(
                  failures.length === 1
                    ? failures[0]
                    : new AggregateError(failures, "the service did not close cleanly"),
                ),
              );
        yield* Deferred.done(decision.closing, finalExit);
      }),
    );
    return yield* Deferred.await(decision.closing);
  });

  return {
    fetch,
    ready: () => Ref.getUnsafe(state)._tag !== "closed" && isReady(),
    listen: (port, host) => runServicePromise(listenEffect(port, host)),
    close: () => runServicePromise(closeEffect()),
  };
}

/** Optional stateless protocol projections mounted directly alongside the Agent API. */
export interface ServeProtocolsOptions {
  /** Mount Vercel AI SDK `UIMessageStream` v1 at `POST /v1/ui-stream` (requires `apiKeys`). */
  readonly uiStream?: boolean;
  /** Mount AG-UI 1.0 SSE endpoint at `POST /v1/ag-ui` (requires `apiKeys`). */
  readonly agUi?: boolean;
  /** Mount AAIF A2A 1.0 Agent Card (`GET /.well-known/agent-card.json` & `/.well-known/agent.json`) and `POST /v1/a2a` (requires `apiKeys`). */
  readonly a2a?: boolean;
  /** Optional public URL advertised in the A2A Agent Card (`supportedInterfaces[].url`). */
  readonly publicUrl?: string;
}

/** What {@link serveAgent} needs beyond an opened agent. */
export interface ServeOptions {
  /** The keys the Agent API takes; without one it is not served. */
  apiKeys?: readonly SecretInput[];
  /** Mount `/v1/auth/*` endpoints for remote OAuth / API-key provider sign-in. Default: false. */
  remoteAuth?: boolean;
  /** Optional stateless protocol projections mounted directly on this service (`"all"` or `{ uiStream, agUi, a2a }`). */
  protocols?: "all" | ServeProtocolsOptions;
  /** Optional bounded window (ms) during `close()` to let in-flight turns settle after listener teardown. */
  drainTimeoutMs?: number;
  /** Also close `opened.agent` (flushing workspace and releasing storage locks/leases) when `service.close()` runs. */
  closeAgent?: boolean;
}

/** What the assembly serves: the opened agent, its invoker, and its optional auth manager. */
interface ServableAgent {
  agent: Agent & {
    ready?(): boolean;
    subscribeClose?(listener: () => void): () => void;
    close?(): Promise<void>;
  };
  invoker?: InvokeApi;
  auth?: AuthApi;
  readonly sandbox?: string;
  readonly sandboxProvider?: string;
  waitForIdle?(timeoutMs: number): Promise<boolean>;
}

function bearerAuthorized(req: Request, keys: readonly ReturnType<typeof redactSecret>[]): boolean {
  const header = req.headers.get("authorization");
  if (!header) return false;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!match) return false;
  const token = match[1];
  return keys.some((key) => secretEquals(token, revealSecret(key)));
}

function unauthorizedProtocolResponse(): Response {
  return Response.json(
    { error: { code: "unauthorized", message: "missing or invalid API key", retryable: false } },
    { status: 401, headers: { "www-authenticate": "Bearer" } },
  );
}

interface MountedProtocols {
  readonly uiStream?: Handler;
  readonly agUi?: Handler;
  readonly a2aCard?: Handler;
  readonly a2aRpc?: Handler;
}

/** `GET /health` (and its HEAD) reflects agent readiness (200 ok, 503 unavailable once closing); optional protocol routes share the same Agent API auth gate. */
function surface(
  api: ReturnType<typeof apiHandler> | undefined,
  isReady: () => boolean,
  protocols: MountedProtocols,
  keys: readonly ReturnType<typeof redactSecret>[],
  protocolAbort: AbortSignal,
): Handler {
  const withSignal = (req: Request, handler: Handler): Promise<Response> => {
    if (protocolAbort.aborted) {
      return Promise.resolve(
        Response.json(
          { error: { code: "unavailable", message: "service is shutting down", retryable: true } },
          { status: 503 },
        ),
      );
    }
    const mergedSignal = AbortSignal.any([req.signal, protocolAbort]);
    const forwarded = new Request(req, { signal: mergedSignal });
    return Promise.resolve(handler(forwarded));
  };

  return (req) => {
    const path = new URL(req.url).pathname;
    if (
      protocols.a2aCard !== undefined &&
      (path === "/.well-known/agent-card.json" || path === "/.well-known/agent.json")
    ) {
      return withSignal(req, protocols.a2aCard);
    }
    if (api !== undefined) {
      const protocolHandler =
        path === "/v1/ui-stream"
          ? protocols.uiStream
          : path === "/v1/ag-ui"
            ? protocols.agUi
            : path === "/v1/a2a"
              ? protocols.a2aRpc
              : undefined;
      if (protocolHandler !== undefined) {
        if (!bearerAuthorized(req, keys)) return Promise.resolve(unauthorizedProtocolResponse());
        return withSignal(req, protocolHandler);
      }
      if (isApiPath(path)) return api.fetch(req);
    }
    if (path !== "/health") return text("not found\n", 404);
    if (req.method !== "GET" && req.method !== "HEAD") return text("method not allowed\n", 405);
    const ok = isReady();
    if (req.method === "HEAD") {
      return new Response(null, { status: ok ? 200 : 503, headers: { "content-type": "application/json" } });
    }
    return Response.json(ok ? { status: "ok" } : { status: "unavailable" }, { status: ok ? 200 : 503 });
  };
}

const serveAgentEffect = Effect.fn("service.serveAgent")(function* (opened: ServableAgent, options: ServeOptions = {}) {
  const { agent, invoker } = opened;
  const auth = options.remoteAuth === true ? opened.auth : undefined;
  const redactedKeys = (options.apiKeys ?? []).map(redactSecret);
  const hasApi = redactedKeys.length > 0;
  const protocolAgent =
    invoker === undefined ? agent : { ...agent, invoke: invoker.invoke, invokeStream: invoker.invokeStream };
  const protoOpts: ServeProtocolsOptions | undefined =
    options.protocols === "all" ? { uiStream: true, agUi: true, a2a: true } : options.protocols;
  const wantUiStream = protoOpts?.uiStream === true && hasApi;
  const wantAgUi = protoOpts?.agUi === true && hasApi;
  const wantA2a = protoOpts?.a2a === true;
  const [uiStreamMounted, agUiMounted, a2aMounted] = yield* fromPromise(() =>
    Promise.all([
      wantUiStream
        ? import("@fastagent-sh/client/ui-stream").then(({ uiMessageStreamHandler }) =>
            uiMessageStreamHandler(protocolAgent),
          )
        : undefined,
      wantAgUi ? import("@fastagent-sh/client/ag-ui").then(({ agUiHandler }) => agUiHandler(protocolAgent)) : undefined,
      wantA2a
        ? import("@fastagent-sh/client/a2a").then(({ a2aHandler }) =>
            a2aHandler(protocolAgent, {
              ...(protoOpts.publicUrl === undefined ? {} : { url: protoOpts.publicUrl }),
              rpcPath: "/v1/a2a",
              bearerAuth: hasApi,
            }),
          )
        : undefined,
    ]),
  );
  const api = hasApi
    ? apiHandler(agent, {
        keys: redactedKeys,
        ...(invoker === undefined ? {} : { invoker }),
        ...(auth === undefined ? {} : { auth }),
      })
    : undefined;
  const mountedProtocols: MountedProtocols = {
    ...(uiStreamMounted !== undefined ? { uiStream: uiStreamMounted } : {}),
    ...(agUiMounted !== undefined ? { agUi: agUiMounted } : {}),
    ...(a2aMounted !== undefined ? { a2aCard: a2aMounted } : {}),
    ...(a2aMounted !== undefined && api !== undefined ? { a2aRpc: a2aMounted } : {}),
  };
  const protocolPaths: string[] = [
    ...(mountedProtocols.uiStream !== undefined ? [`${API_PREFIX}/ui-stream`] : []),
    ...(mountedProtocols.agUi !== undefined ? [`${API_PREFIX}/ag-ui`] : []),
    ...(mountedProtocols.a2aRpc !== undefined ? [`${API_PREFIX}/a2a`] : []),
    ...(mountedProtocols.a2aCard !== undefined ? ["/.well-known/agent-card.json"] : []),
  ];
  const protocolAbort = new AbortController();
  const runtimeClose = createCloseSignal();
  if (agent.ready?.() === false) runtimeClose.mark();
  const unsubscribeClose = agent.subscribeClose?.(runtimeClose.mark);
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const lifetime = yield* Scope.make();
  // Scope.close alone does not join concurrent closes or retain their failure. Every later call, the rollback a
  // close itself triggers included, awaits the first one's outcome.
  const shutdown = once(Scope.close(lifetime, Exit.void));
  const rollback = shutdown.pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() =>
        log.error(`[fastagent] cleanup after a failed start also failed: ${String(Cause.squash(cause))}`),
      ),
    ),
  );
  return yield* Effect.gen(function* () {
    if (unsubscribeClose !== undefined) {
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribeClose));
    }
    if (api !== undefined) yield* Effect.addFinalizer(() => cleanupQuietly("closing the Agent API", api.dispose));
    const serviceClose = createCloseSignal();
    const isReady = () => !serviceClose.isClosing() && !runtimeClose.isClosing();
    const drainMs = options.drainTimeoutMs ?? 0;
    const base = serviceOver(
      surface(api, isReady, mountedProtocols, redactedKeys, protocolAbort.signal),
      async () => {
        if (drainMs > 0 && !runtimeClose.isClosing() && opened.waitForIdle !== undefined) {
          await opened.waitForIdle(drainMs);
        }
        await runPromise(shutdown);
        if (options.closeAgent === true && agent.close !== undefined) {
          await agent.close();
        }
      },
      async () => {
        serviceClose.mark();
        protocolAbort.abort();
        await api?.endStreams();
      },
      isReady,
    );
    const sandboxLabel =
      opened.sandbox !== undefined && opened.sandbox !== "off"
        ? opened.sandboxProvider !== undefined
          ? `${opened.sandbox} (${opened.sandboxProvider})`
          : opened.sandbox
        : undefined;
    return {
      ...base,
      close: () => {
        serviceClose.mark();
        return base.close();
      },
      ...(auth === undefined ? {} : { auth }),
      api: api !== undefined,
      ...(protocolPaths.length === 0 ? {} : { protocolPaths }),
      ...(sandboxLabel === undefined ? {} : { sandboxLabel }),
      onRuntimeClose: runtimeClose.subscribe,
    } satisfies ServedAgent;
  }).pipe(
    Scope.provide(lifetime),
    Effect.onError(() => rollback),
  );
});

/** The assembly itself: `/health` and the Agent API with a key, composed into one handler. */
export function serveAgent(opened: ServableAgent, options: ServeOptions = {}): Promise<ServedAgent> {
  return Effect.runPromise(serveAgentEffect(opened, options));
}
