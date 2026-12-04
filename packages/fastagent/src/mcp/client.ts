/** Instance-owned MCP clients: stdio servers, and Streamable HTTP servers with the headers their declaration names. */
import { getSystemErrorMap } from "node:util";
import {
  Client,
  StreamableHTTPClientTransport,
  type Tool,
  type Transport,
  type CallToolResult,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
} from "@modelcontextprotocol/client";
import { DEFAULT_INHERITED_ENV_VARS, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import { PromiseFailure, abortThenJoin, fromPromise, joinPromise, originalError } from "../promise-bridge.ts";
import { McpError } from "../mcp-api.ts";
import type { McpServer } from "./config.ts";
import { log } from "../log.ts";

export interface McpTool {
  name: string;
  server: string;
  definition: Tool;
  requiresApproval?: boolean;
  call(args: Record<string, unknown>, signal?: AbortSignal, progress?: (text: string) => void): Promise<CallToolResult>;
}
export interface McpClients {
  tools: McpTool[];
  /**
   * Update HTTP MCP request headers in place and restart only stdio MCP child processes whose resolved
   * command, args, cwd, or declared env changed. Rolls back newly opened replacements on failure.
   * Optional `beforeCommit` hook can reject synchronously to abort before mutating live connections, or commit
   * sibling state in the same synchronous turn before superseded stdio connections drain.
   */
  updateServers(servers: readonly McpServer[], options?: { readonly onCommit?: () => void }): Promise<void>;
  close(): Promise<void>;
}

export interface McpClientOpenOptions {
  readonly fetch?: typeof globalThis.fetch;
  readonly createStdioTransport?: (server: Extract<McpServer, { type: "stdio" }>) => Transport;
}

/**
 * The SDK starts a stdio server over `{ ...getDefaultEnvironment(), ...env }`, which adds this process's own `HOME`,
 * `PATH`, `USER` and the like under whatever is given. Naming each of them with no value, where `env` holds none,
 * leaves the server with exactly `env`: Node drops a variable whose value is undefined.
 */
function ownEnvironment(env: Record<string, string>): Record<string, string> {
  const withheld = Object.fromEntries(
    DEFAULT_INHERITED_ENV_VARS.filter((name) => !(name in env)).map((name) => [name, undefined]),
  );
  return { ...withheld, ...env } as Record<string, string>;
}

/** One HTTP request to a server: bounded in time, never redirected, and carrying the server's current headers. */
function requestFetch(
  fetchImpl: typeof globalThis.fetch,
  timeoutMs: number,
  getHeaders: () => Readonly<Record<string, string>>,
): typeof globalThis.fetch {
  return (input, init) => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers !== undefined) {
      new Headers(init.headers).forEach((value, key) => {
        headers.set(key, value);
      });
    }
    for (const [key, value] of Object.entries(getHeaders())) {
      headers.set(key, value);
    }
    return fetchImpl(input, {
      ...init,
      headers,
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
  };
}

function stdioServerEquals(
  left: Extract<McpServer, { type: "stdio" }>,
  right: Extract<McpServer, { type: "stdio" }>,
): boolean {
  if (
    left.command !== right.command ||
    left.cwd !== right.cwd ||
    left.protocol !== right.protocol ||
    left.args.length !== right.args.length
  ) {
    return false;
  }
  if (!left.args.every((arg, index) => arg === right.args[index])) return false;
  const leftKeys = Object.keys(left.env);
  const rightKeys = Object.keys(right.env);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => Object.hasOwn(right.env, key) && left.env[key] === right.env[key]);
}

interface OpenedMcpServer {
  server: McpServer;
  readonly listedTools: readonly Tool[];
  readonly setHttpHeaders?: (headers: Readonly<Record<string, string>>) => void;
  callTool(
    rawToolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    progress?: (text: string) => void,
  ): Promise<CallToolResult>;
  retire(): Promise<void>;
  close(): Promise<void>;
}

const openSingleMcpServerEffect = Effect.fn("mcp.openSingleServer")(function* (
  server: McpServer,
  options: Required<Pick<McpClientOpenOptions, "fetch">> & Pick<McpClientOpenOptions, "createStdioTransport">,
) {
  const services = yield* Effect.context<never>();
  const runPromiseExit = Effect.runPromiseExitWith(services);
  const runSync = Effect.runSyncWith(services);
  const lifetime = yield* Scope.make();
  const cleanupErrors = yield* Ref.make<unknown[]>([]);
  const closeOutcome = Ref.makeUnsafe<Deferred.Deferred<void, PromiseFailure> | undefined>(undefined);
  let currentHeaders: Readonly<Record<string, string>> = server.type === "http" ? { ...server.headers } : {};
  let inFlight = 0;
  let retiring = false;
  let retireIdle: PromiseWithResolvers<void> | undefined;

  const runEffect = Effect.fn("mcp.callTool")(function* <A>(work: Effect.Effect<A, unknown>) {
    const fiber = yield* Effect.forkIn(work, lifetime);
    return yield* Fiber.join(fiber);
  });
  const run = async <A>(work: Effect.Effect<A, unknown>): Promise<A> => {
    if (Ref.getUnsafe(closeOutcome) !== undefined) throw new McpError("connection", "MCP clients are closed");
    const result = await runPromiseExit(runEffect(work));
    if (Exit.isFailure(result)) throw originalError(result.cause);
    return result.value;
  };
  const closeEffect = Effect.fn("mcp.closeServer")(function* () {
    const decision = yield* Ref.modify(
      closeOutcome,
      (
        current,
      ): readonly [
        {
          readonly isLeader: boolean;
          readonly deferred: Deferred.Deferred<void, PromiseFailure>;
        },
        Deferred.Deferred<void, PromiseFailure>,
      ] => {
        if (current !== undefined) return [{ isLeader: false, deferred: current }, current];
        const next = Deferred.makeUnsafe<void, PromiseFailure>();
        return [{ isLeader: true, deferred: next }, next];
      },
    );
    if (!decision.isLeader) return yield* Deferred.await(decision.deferred);
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        yield* Scope.close(lifetime, Exit.void);
        const errors = yield* Ref.get(cleanupErrors);
        const finalExit =
          errors.length === 0
            ? Exit.void
            : Exit.fail(new PromiseFailure(new AggregateError(errors, "MCP cleanup failed")));
        yield* Deferred.done(decision.deferred, finalExit);
      }),
    );
    return yield* Deferred.await(decision.deferred);
  });
  const close = async (): Promise<void> => {
    const exit = await runPromiseExit(closeEffect());
    if (Exit.isFailure(exit)) throw originalError(exit.cause);
  };

  return yield* Effect.gen(function* () {
    const client = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new Client(
            { name: "FastAgent", version: "1" },
            {
              versionNegotiation: {
                mode: server.protocol !== undefined ? { pin: server.protocol } : "auto",
                probe: { timeoutMs: 15_000, maxRetries: 0 },
              },
            },
          ),
      ),
      (acquired) =>
        joinPromise(() => acquired.close()).pipe(
          Effect.catchCause((cause) =>
            Ref.update(cleanupErrors, (list) => [
              ...list,
              mcpFailure(originalError(cause), "MCP cleanup", server.name),
            ]),
          ),
        ),
    );
    client.onerror = (error) => log.warn(`[mcp] ${mcpFailure(error, "Protocol error", server.name).message}`);
    const disconnected = Ref.makeUnsafe(false);
    client.onclose = () => {
      runSync(Ref.set(disconnected, true));
    };
    const transport = yield* Effect.acquireRelease(
      Effect.try({
        try: (): Transport => {
          if (server.type === "stdio") {
            if (options.createStdioTransport !== undefined) {
              return options.createStdioTransport(server);
            }
            const stdio = new StdioClientTransport({
              command: server.command,
              args: server.args,
              cwd: server.cwd,
              env: ownEnvironment(server.env),
              stderr: "pipe",
            });
            // Draining prevents a noisy child from blocking. Raw stderr can contain its supplied secrets.
            stdio.stderr?.on("data", () => {});
            return stdio;
          }
          return new StreamableHTTPClientTransport(new URL(server.url), {
            fetch: requestFetch(options.fetch, 60_000, () => currentHeaders),
          });
        },
        catch: (cause) => new PromiseFailure(cause),
      }),
      (acquired) =>
        joinPromise(() => acquired.close()).pipe(
          Effect.catchCause((cause) =>
            Ref.update(cleanupErrors, (list) => [
              ...list,
              mcpFailure(originalError(cause), "MCP transport cleanup", server.name),
            ]),
          ),
        ),
    );
    yield* fromPromise(() => client.connect(transport, { timeout: 30_000 }));
    if (!client.getServerCapabilities()?.tools) {
      return yield* Effect.fail(
        new PromiseFailure(
          new McpError(
            "protocol",
            "MCP server does not offer tools; other capabilities are not supported",
            server.name,
          ),
        ),
      );
    }
    const listed = yield* fromPromise(() => client.listTools(undefined, { timeout: 30_000 }));
    return {
      server,
      listedTools: listed.tools,
      ...(server.type === "http"
        ? {
            setHttpHeaders: (headers: Readonly<Record<string, string>>) => {
              currentHeaders = { ...headers };
            },
          }
        : {}),
      async callTool(rawToolName, args, signal, progress) {
        if (Ref.getUnsafe(disconnected))
          throw new McpError("connection", "MCP server disconnected; reopen the agent to reconnect", server.name);
        inFlight += 1;
        const abort = new AbortController();
        const forwarded = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
        try {
          return await run(
            abortThenJoin(
              "MCP tool",
              () =>
                client.callTool(
                  { name: rawToolName, arguments: args },
                  {
                    signal: forwarded,
                    timeout: 60_000,
                    ...(progress
                      ? {
                          onprogress: (value) =>
                            progress(
                              `MCP ${server.name}: ${value.progress}${value.total === undefined ? "" : `/${value.total}`}`,
                            ),
                        }
                      : {}),
                  },
                ),
              () => abort.abort(),
            ),
          );
        } catch (error) {
          if (signal?.aborted) throw signal.reason;
          if (forwarded.aborted) {
            throw new McpError("connection", "MCP clients are closed", server.name);
          }
          throw mcpFailure(error, "MCP tool call", server.name);
        } finally {
          inFlight -= 1;
          if (retiring && inFlight === 0) {
            retireIdle?.resolve();
          }
        }
      },
      async retire() {
        retiring = true;
        if (inFlight > 0 && Ref.getUnsafe(closeOutcome) === undefined) {
          retireIdle ??= Promise.withResolvers<void>();
          await retireIdle.promise;
        }
        await close();
      },
      close() {
        retireIdle?.resolve();
        return close();
      },
    } satisfies OpenedMcpServer;
  }).pipe(
    Scope.provide(lifetime),
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        const openErr = mcpFailure(originalError(cause), "MCP open", server.name);
        const cleanupExit = yield* Effect.exit(closeEffect());
        if (Exit.isFailure(cleanupExit)) {
          return yield* Effect.fail(
            new PromiseFailure(
              new AggregateError([openErr, originalError(cleanupExit.cause)], "MCP open and cleanup failed"),
            ),
          );
        }
        return yield* Effect.fail(new PromiseFailure(openErr));
      }),
    ),
  );
});

async function openSingleMcpServer(
  server: McpServer,
  options: Required<Pick<McpClientOpenOptions, "fetch">> & Pick<McpClientOpenOptions, "createStdioTransport">,
): Promise<OpenedMcpServer> {
  const exit = await Effect.runPromiseExit(openSingleMcpServerEffect(server, options));
  if (Exit.isSuccess(exit)) return exit.value;
  throw originalError(exit.cause);
}

export async function openMcpClients(
  servers: readonly McpServer[],
  /** HTTP `fetch` stand-in or transport options for tests. Default: the global `fetch`. */
  optionsOrFetch: typeof globalThis.fetch | McpClientOpenOptions = globalThis.fetch,
): Promise<McpClients> {
  const resolvedOptions =
    typeof optionsOrFetch === "function"
      ? { fetch: optionsOrFetch }
      : {
          fetch: optionsOrFetch.fetch ?? globalThis.fetch,
          ...(optionsOrFetch.createStdioTransport ? { createStdioTransport: optionsOrFetch.createStdioTransport } : {}),
        };

  const connections = new Map<string, OpenedMcpServer>();
  const retiring = new Set<OpenedMcpServer>();
  const tools: McpTool[] = [];
  const names = new Set<string>();
  let closed = false;
  let closePromise: Promise<void> | undefined;

  const closeAll = async (list: readonly OpenedMcpServer[]): Promise<void> => {
    const errors: unknown[] = [];
    for (const conn of [...list].toReversed()) {
      try {
        await conn.close();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, "MCP cleanup failed");
    }
  };

  try {
    for (const server of servers) {
      const conn = await openSingleMcpServer(server, resolvedOptions);
      connections.set(server.name, conn);
      for (const definition of conn.listedTools) {
        const name = `mcp__${server.name}__${definition.name}`;
        if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name) || names.has(name)) {
          throw new McpError("configuration", `Invalid or duplicate MCP tool name ${name}`, server.name);
        }
        names.add(name);
        const requiresApproval =
          server.requiresApproval === true ||
          (Array.isArray(server.requiresApproval) &&
            (server.requiresApproval.includes(definition.name) || server.requiresApproval.includes(name)));
        tools.push({
          name,
          server: server.name,
          definition,
          ...(requiresApproval ? { requiresApproval: true } : {}),
          async call(args, signal, progress) {
            if (closed) throw new McpError("connection", "MCP clients are closed");
            const active = connections.get(server.name);
            if (active === undefined) {
              throw new McpError("connection", `MCP server "${server.name}" is unavailable`, server.name);
            }
            return active.callTool(definition.name, args, signal, progress);
          },
        });
      }
    }
  } catch (error) {
    const openErr = error instanceof McpError ? error : mcpFailure(error, "MCP open");
    try {
      await closeAll([...connections.values()]);
    } catch (cleanupErr) {
      throw new AggregateError([openErr, cleanupErr], "MCP open and cleanup failed");
    }
    throw openErr;
  }

  return {
    tools,
    async updateServers(nextServers, updateOptions) {
      if (closed) throw new McpError("connection", "MCP clients are closed");
      if (nextServers.length !== connections.size) {
        throw new McpError("configuration", "Cannot add or remove MCP servers during live secret update");
      }
      const replacements = new Map<string, OpenedMcpServer>();
      const httpUpdates: Array<{
        readonly conn: OpenedMcpServer;
        readonly server: Extract<McpServer, { type: "http" }>;
      }> = [];
      try {
        for (const next of nextServers) {
          const prev = connections.get(next.name);
          if (prev === undefined || prev.server.type !== next.type || prev.server.protocol !== next.protocol) {
            throw new McpError(
              "configuration",
              `Cannot change MCP server topology during live secret update (${next.name})`,
              next.name,
            );
          }
          if (next.type === "http") {
            if (prev.server.type === "http" && prev.server.url !== next.url) {
              throw new McpError(
                "configuration",
                `Cannot change HTTP MCP URL during live secret update (${next.name})`,
                next.name,
              );
            }
            httpUpdates.push({ conn: prev, server: next });
            continue;
          }
          if (prev.server.type === "stdio" && stdioServerEquals(prev.server, next)) {
            continue;
          }
          const reopened = await openSingleMcpServer(next, resolvedOptions);
          replacements.set(next.name, reopened);
        }
      } catch (error) {
        await Promise.allSettled([...replacements.values()].map((conn) => conn.close()));
        throw error;
      }

      if (closed) {
        await Promise.allSettled([...replacements.values()].map((conn) => conn.close()));
        throw new McpError("connection", "MCP clients are closed");
      }

      try {
        updateOptions?.onCommit?.();
      } catch (commitError) {
        await Promise.allSettled([...replacements.values()].map((conn) => conn.close()));
        throw commitError;
      }

      const superseded: OpenedMcpServer[] = [];
      for (const { conn, server } of httpUpdates) {
        conn.setHttpHeaders?.(server.headers);
        conn.server = server;
      }
      for (const [serverName, replacement] of replacements) {
        const prev = connections.get(serverName);
        if (prev !== undefined) {
          superseded.push(prev);
          retiring.add(prev);
        }
        connections.set(serverName, replacement);
      }
      await Promise.all(
        superseded.map((prev) =>
          prev
            .retire()
            .catch((error: unknown) => {
              log.warn(`[mcp] closing superseded stdio server failed: ${String(error)}`);
            })
            .finally(() => {
              retiring.delete(prev);
            }),
        ),
      );
    },
    close() {
      closed = true;
      closePromise ??= closeAll([...retiring, ...connections.values()]);
      return closePromise;
    },
  };
}

const safeReasons = new Map<string, string>([
  ...getSystemErrorMap().values(),
  ["ENOTFOUND", "DNS name not found"],
  ["ERR_SSL_WRONG_VERSION_NUMBER", "TLS peer did not speak the expected protocol"],
  ["UND_ERR_CONNECT_TIMEOUT", "connection timed out"],
  ["UND_ERR_HEADERS_TIMEOUT", "response headers timed out"],
  ["UND_ERR_BODY_TIMEOUT", "response body timed out"],
  ["UND_ERR_SOCKET", "socket closed or failed"],
  ["UND_ERR_CLOSED", "HTTP client closed"],
  ["UND_ERR_DESTROYED", "HTTP client destroyed"],
  ["ERR_TLS_CERT_ALTNAME_INVALID", "TLS certificate hostname mismatch"],
  ["CERT_HAS_EXPIRED", "TLS certificate expired"],
  ["DEPTH_ZERO_SELF_SIGNED_CERT", "untrusted self-signed TLS certificate"],
  ["SELF_SIGNED_CERT_IN_CHAIN", "untrusted TLS certificate chain"],
  ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "TLS certificate could not be verified"],
  ["UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "TLS certificate issuer is not trusted"],
  [SdkErrorCode.EraNegotiationFailed, "MCP protocol version mismatch between client and server"],
]);
const sdkCodes = new Set<string>(Object.values(SdkErrorCode));
const errorNames = new Set([
  "Error",
  "TypeError",
  "SyntaxError",
  "RangeError",
  "ReferenceError",
  "URIError",
  "EvalError",
  "AbortError",
  "TimeoutError",
  "AggregateError",
  "SdkError",
]);

function safeFailureReason(error: unknown): string {
  const pending = [error];
  const seen = new Set<Error>();
  const reasons = new Set<string>();
  while (pending.length) {
    const current = pending.pop();
    if (!(current instanceof Error) || seen.has(current)) continue;
    seen.add(current);
    const code = "code" in current && typeof current.code === "string" ? current.code : undefined;
    if (code !== undefined) {
      const reason = safeReasons.get(code);
      if (reason !== undefined) reasons.add(`${code}: ${reason}`);
      else if (sdkCodes.has(code)) reasons.add(code);
    }
    // SDK 2.4's pinned stdio probe omits structured close data; recognize only its fixed diagnostic prefix.
    if (
      current.message === "Connection closed during the version negotiation probe" ||
      (current instanceof SdkError &&
        current.code === SdkErrorCode.EraNegotiationFailed &&
        current.message.startsWith(
          "Version negotiation failed: the connection closed during the server/discover probe before the server offered pinned protocol version ",
        ))
    )
      reasons.add("CONNECTION_CLOSED: server closed during protocol discovery");
    if (
      current instanceof SdkHttpError &&
      Number.isInteger(current.status) &&
      current.status >= 100 &&
      current.status <= 599
    )
      reasons.add(`HTTP ${current.status}`);
    pending.push(current.cause);
    if (current instanceof AggregateError && Array.isArray(current.errors)) pending.push(...current.errors);
  }
  if (reasons.size) return [...reasons].join("; ");
  return error instanceof Error ? (errorNames.has(error.name) ? error.name : "Error") : "unknown error";
}

/** A failure said as an `McpError`. Messages, paths, args, stderr and raw causes can carry credentials: only allowlisted facts escape. */
function mcpFailure(error: unknown, operation: string, server?: string): McpError {
  if (error instanceof McpError)
    return error.server || !server ? error : new McpError(error.code, error.message, server);
  if (error instanceof SdkHttpError && (error.status === 401 || error.status === 403))
    return new McpError(
      "authorization_required",
      `${operation}: the MCP server refused the request (HTTP ${error.status}): check the credentials its headers carry`,
      server,
    );
  return new McpError("connection", `${operation} failed (${safeFailureReason(error)})`, server);
}
