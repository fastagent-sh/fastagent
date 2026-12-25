/**
 * Serving-layer QuickJS-WASM `codemode` runtime shared identically across `pi-durable`, `dsh`, and custom harnesses.
 * Isolates WASM Worker execution, thread-exit slot accounting, single-writer lease-fenced `ScopedKvStore` persistence,
 * and strict HITL (`requiresApproval` / `api.requestInput`) + `session.tools` boundaries over `codemode-catalog.ts`.
 */
import { toCodemodeIdentifier } from "@earendil-works/pi-codemode/declarations";
import { CodemodeSourceError, parseCodemodeSource } from "@earendil-works/pi-codemode/source";
import type {
  CodemodeCall,
  CodemodeJsonSchema,
  CodemodeSandbox,
  CodemodeTool,
  CodemodeWasmModule,
} from "@earendil-works/pi-codemode";
import type { HarnessRuntimeAgent, HarnessTelemetryContext, SandboxSession } from "../harness.ts";
import type { FencedPgWriter } from "../storage/postgres-kit.ts";
import type { PostgresDatabase } from "../postgres.ts";
import {
  type KvTableSpec,
  type ScopedKvStore,
  openMemoryKvStore,
  openPostgresKvStore,
  openSqliteKvStore,
} from "../storage/kv.ts";
import {
  type CatalogEntry,
  type CodemodeStoreDelta,
  applyCodemodeStoreWrites,
  formatCodemodeResult,
  materializeCatalogEntries,
  mcpNamespaceOf,
  reconstructStoreFromEntries,
  renderCodemodePromptSection,
  searchCodemodeCatalog,
} from "./codemode-catalog.ts";
import { CODEMODE_TOOL_NAME, type ResolvedCodemodeConfig } from "./config.ts";
import type { CodingToolName } from "./define.ts";
import { BASH_STRUCTURED_OUTPUT_SCHEMA, buildSandboxCodingTools } from "./sandbox-coding-tools.ts";
import {
  type PortableTool,
  REQUEST_TOOL_INPUT,
  type ToolDetails,
  type ToolExecutionApi,
  type ToolExecutionContext,
  type ToolInvocationApi,
  retainToolOutput,
  sessionIdOf,
} from "./tool.ts";

const MAX_CONCURRENT_WORKERS = 8;
const MAX_TRUNCATION_EXAMPLES = 5;
const MAX_TRUNCATION_MESSAGE_CHARS = 512;
const TEXT_OUTPUT_SCHEMA: CodemodeJsonSchema = { type: "string" };

const CODEMODE_KV_SPEC: KvTableSpec = {
  table: "fastagent_codemode_store",
  keyColumn: "session_id",
  valueColumn: "values_json",
  label: "codemode store",
};

export function memoryCodemodeStore(): ScopedKvStore {
  return openMemoryKvStore();
}

export function sqliteCodemodeStore(filePath: string): ScopedKvStore {
  return openSqliteKvStore(filePath, { ...CODEMODE_KV_SPEC, journalMode: "WAL" });
}

export function postgresCodemodeStore(
  database: PostgresDatabase,
  instance: string,
  writer: FencedPgWriter,
): ScopedKvStore {
  return openPostgresKvStore(database, instance, CODEMODE_KV_SPEC, writer);
}

const CODEMODE_DESCRIPTION = [
  "Run JavaScript that batches and filters non-interactive tool calls in an isolated QuickJS-WASM sandbox.",
  "Pass raw JavaScript async function body (not JSON, no markdown code fence): top-level `await` and `return` work. No Node APIs, filesystem, network, env vars, or timers exist inside the VM.",
  '- Call tools via `await tools.<jsName>({ ...args })` (or `await tools["<raw-name>"]({ ...args })`). Parallelize independent calls with `Promise.all` / `Promise.allSettled` and return only filtered summaries.',
  "- Globals: `text(value)`, `console.log(...)`, `return value`, `exit()`, `store(key, value)` / `load(key)` (durable session-scoped JSON), `ALL_TOOLS`, `await searchTools(query, { limit?, namespace? })`, `await describeTool(name)`, `await describeNamespace(name)`.",
  "- Tools requiring human approval or interactive input cannot run inside `codemode`; invoke mutating/approval-gated tools directly as top-level tool calls.",
  '- Optional first line: `// @options: {"max_output_tokens": 10000, "timeout_ms": 60000}`',
].join("\n");

function isApprovalGatedTool(tool: Pick<PortableTool, "requiresApproval">): boolean {
  return tool.requiresApproval !== undefined;
}

function cutPreview(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

function truncatedReasonFromDetails(details: unknown): string | undefined {
  if (typeof details !== "object" || details === null || Array.isArray(details)) return undefined;
  const record = details as Record<string, unknown>;
  if (record.truncated !== true) return undefined;
  return typeof record.truncationMessage === "string" && record.truncationMessage.length > 0
    ? record.truncationMessage
    : "tool output was truncated";
}

function isBashStructuredDetails(
  value: unknown,
): value is { readonly output: string; readonly exitCode: number; readonly truncated: boolean } {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.output === "string" &&
    typeof candidate.exitCode === "number" &&
    typeof candidate.truncated === "boolean"
  );
}

function abortErrorOf(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error
    ? reason
    : new Error(typeof reason === "string" ? reason : "Codemode execution aborted");
}

interface WorkerWaiter {
  readonly grant: () => void;
  readonly reject: (error: Error) => void;
  readonly cleanup: () => void;
}

export interface CodemodeRuntimeOptions {
  readonly config: ResolvedCodemodeConfig;
  readonly store?: ScopedKvStore;
  /** Returns `true` once the single-writer storage lease is lost or shutdown has started; blocks zombie KV writes. */
  readonly isFenced?: () => boolean;
  readonly codingTools: readonly CodingToolName[];
  readonly sandboxSession?: SandboxSession;
  readonly getProcessEnv: () => Readonly<Record<string, string>>;
  readonly skillTools: readonly PortableTool[];
  /** Live authored tools (`liveSecrets.getCode().tools`), read dynamically so `updateSecrets()` takes effect immediately. */
  readonly getAuthoredTools: () => readonly PortableTool[];
  readonly mcpTools: readonly PortableTool[];
  /** Optional per-session `session.tools` allowlist lookup (`undefined` means unrestricted). */
  readonly getSessionAllowedTools?: (sessionId: string) => Promise<readonly string[] | undefined>;
  readonly telemetry?: HarnessTelemetryContext;
}

export interface CodemodeRuntime {
  readonly tool: PortableTool;
  renderPromptSection(): string | undefined;
  /** Wrap a `HarnessRuntimeAgent` so `sessions.create({ forkFrom })` copies codemode store state and `sessions.delete` prunes it. */
  wrapAgent<T extends HarnessRuntimeAgent>(agent: T): T;
  close(): Promise<void>;
}

export function createCodemodeRuntime(options: CodemodeRuntimeOptions): CodemodeRuntime {
  const { config } = options;
  const kvStore = options.store ?? openMemoryKvStore();
  const ownsStore = options.store === undefined;
  const waiters: WorkerWaiter[] = [];
  let activeWorkers = 0;
  const activeSandboxes = new Set<CodemodeSandbox>();
  let wasmPromise: Promise<CodemodeWasmModule> | undefined;
  let closed = false;

  const isWriteFenced = (): boolean => closed || options.isFenced?.() === true;

  const releaseWorkerSlot = (): void => {
    while (waiters.length > 0 && !closed) {
      const next = waiters.shift();
      if (next !== undefined) {
        next.cleanup();
        next.grant();
        return;
      }
    }
    activeWorkers = Math.max(0, activeWorkers - 1);
  };

  const acquireWorkerSlot = (signal?: AbortSignal): Promise<() => void> => {
    if (isWriteFenced()) return Promise.reject(new Error("Codemode runtime is closed"));
    if (signal?.aborted) return Promise.reject(abortErrorOf(signal));
    let released = false;
    const releaseOnce = () => {
      if (released) return;
      released = true;
      releaseWorkerSlot();
    };
    if (activeWorkers < MAX_CONCURRENT_WORKERS) {
      activeWorkers += 1;
      return Promise.resolve(releaseOnce);
    }
    return new Promise<() => void>((resolve, reject) => {
      const onAbort = () => {
        const idx = waiters.indexOf(entry);
        if (idx !== -1) waiters.splice(idx, 1);
        entry.cleanup();
        reject(abortErrorOf(signal as AbortSignal));
      };
      const entry: WorkerWaiter = {
        grant: () => resolve(releaseOnce),
        reject,
        cleanup: () => signal?.removeEventListener("abort", onAbort),
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      waiters.push(entry);
    });
  };

  const storeLocks = new Map<string, Promise<void>>();
  const withSessionStoreLock = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = storeLocks.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    storeLocks.set(key, settled);
    try {
      return await run;
    } finally {
      if (storeLocks.get(key) === settled) storeLocks.delete(key);
    }
  };

  const readSessionStore = async (key: string): Promise<Record<string, unknown>> => {
    const raw = await kvStore.get(key);
    if (raw === undefined) return {};
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  };

  const commitSessionStore = async (key: string, writes: CodemodeStoreDelta): Promise<void> => {
    if (Object.keys(writes.set).length === 0 && writes.delete.length === 0) return;
    await withSessionStoreLock(key, async () => {
      if (isWriteFenced()) {
        throw new Error("Instance storage lease is no longer held");
      }
      const next = applyCodemodeStoreWrites(await readSessionStore(key), writes);
      if (isWriteFenced()) {
        throw new Error("Instance storage lease is no longer held");
      }
      if (Object.keys(next).length === 0) {
        await kvStore.del(key);
      } else {
        await kvStore.put(key, JSON.stringify(next));
      }
    });
  };

  const buildSnapshotCatalog = (allowedToolSet?: ReadonlySet<string>): readonly CatalogEntry[] => {
    const codingPortables =
      options.sandboxSession === undefined || options.codingTools.length === 0
        ? []
        : buildSandboxCodingTools(options.codingTools, {
            session: options.sandboxSession,
            env: options.getProcessEnv,
          });
    const readOnlySandbox = options.sandboxSession?.mode === "read-only";
    const codingNameSet = new Set<string>(codingPortables.map((t) => t.name));

    const allSources: readonly PortableTool[] = [
      ...codingPortables,
      ...options.skillTools,
      ...options.getAuthoredTools(),
      ...options.mcpTools,
    ].filter((tool) => tool.name !== CODEMODE_TOOL_NAME);

    const rawEntries = allSources.map((tool): Omit<CatalogEntry, "jsName" | "sample" | "searchDoc"> => {
      const isCoding = codingNameSet.has(tool.name);
      const isBash = isCoding && tool.name === "bash";
      const hiddenFromDiscovery = isCoding && readOnlySandbox && (tool.name === "write" || tool.name === "edit");
      const namespace = isCoding ? undefined : mcpNamespaceOf(tool.name);
      const inputSchema = tool.parameters as CodemodeJsonSchema;
      const outputSchema: CodemodeJsonSchema = isBash ? BASH_STRUCTURED_OUTPUT_SCHEMA : TEXT_OUTPUT_SCHEMA;
      const requiresApproval = isApprovalGatedTool(tool);

      return {
        name: tool.name,
        description: tool.description,
        ...(namespace === undefined ? {} : { namespace }),
        inputSchema,
        outputSchema,
        requiresApproval,
        hiddenFromDiscovery,
        invoke: async (rawArgs, parentApi, ctx) => {
          if (isApprovalGatedTool(tool)) {
            throw new Error(
              `Tool "${tool.name}" requires human approval and must be called directly as a top-level tool call, not inside codemode`,
            );
          }
          let parsedArgs: unknown = rawArgs ?? {};
          if (tool.validateArguments !== undefined) {
            const checked = await tool.validateArguments(parsedArgs);
            if (!checked.ok) {
              throw new Error(`Invalid arguments for "${tool.name}": ${checked.message}`);
            }
            parsedArgs = checked.value;
          }
          let streamed = "";
          let streamTruncated = false;
          const rejectInteractiveInput = async (): Promise<never> => {
            throw new Error(
              `Tool "${tool.name}" requires interactive human input and must be called directly as a top-level tool call, not inside codemode`,
            );
          };
          const childApi: ToolExecutionApi = {
            output(chunk: string) {
              const next = streamed + chunk;
              const retained = retainToolOutput(next, tool.outputLimits);
              if (retained !== next) streamTruncated = true;
              streamed = retained;
              const latest = streamed
                .split(/\r?\n/)
                .map((l) => l.trim())
                .filter(Boolean)
                .at(-1);
              if (latest !== undefined) {
                parentApi.output(`[${tool.name}] ${latest}\n`);
              }
            },
            async executeTool(nestedName, nestedArgs, nestedCtx) {
              const target = catalogByName.get(nestedName);
              if (target === undefined) throw new Error(`Unknown tool: ${nestedName}`);
              if (allowedToolSet !== undefined && !allowedToolSet.has(nestedName)) {
                throw new Error(`Tool "${nestedName}" is not enabled in this session`);
              }
              if (target.requiresApproval) {
                throw new Error(
                  `Tool "${nestedName}" requires human approval and must be called directly as a top-level tool call, not inside codemode`,
                );
              }
              const nestedOutcome = await target.invoke?.(nestedArgs, parentApi, {
                abortSignal: nestedCtx?.abortSignal ?? ctx.abortSignal,
                ...(nestedCtx?.sessionId !== undefined
                  ? { sessionId: nestedCtx.sessionId }
                  : ctx.sessionId !== undefined
                    ? { sessionId: ctx.sessionId }
                    : {}),
              });
              return nestedOutcome?.isToolError ? { isError: true } : {};
            },
            requestInput: rejectInteractiveInput as ToolExecutionApi["requestInput"],
          };
          Object.defineProperty(childApi, REQUEST_TOOL_INPUT, {
            enumerable: false,
            value: rejectInteractiveInput,
          });
          const res = await tool.execute(parsedArgs, childApi, ctx);
          if (isBash && isBashStructuredDetails(res.details)) {
            return { value: res.details, ...(res.isError ? { isToolError: true } : {}) };
          }
          const explicitText = (res.output ?? [])
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("\n");
          const finalText = explicitText.length > 0 ? explicitText : streamed.trimEnd();
          const detailTruncation = truncatedReasonFromDetails(res.details);
          const truncated =
            detailTruncation ??
            (explicitText.length === 0 && streamTruncated ? "streamed output exceeded tool outputLimits" : undefined);
          if (res.isError === true) {
            return {
              value: finalText || `Tool "${tool.name}" failed`,
              isToolError: true,
              ...(truncated === undefined ? {} : { truncated }),
            };
          }
          return { value: finalText, ...(truncated === undefined ? {} : { truncated }) };
        },
      };
    });

    const built = materializeCatalogEntries(rawEntries);
    const catalogByName = new Map<string, CatalogEntry>(built.map((e) => [e.name, e]));
    return built;
  };

  const runScript = async (
    rawCode: string,
    parentApi: ToolInvocationApi,
    context: ToolExecutionContext,
    sessionId: string | undefined,
  ): Promise<{
    readonly text: string;
    readonly isError: boolean;
    readonly calls: readonly CodemodeCall[];
    readonly storeWrites?: { readonly set: Record<string, ToolDetails>; readonly delete: string[] };
  }> => {
    if (isWriteFenced()) {
      throw new Error("Codemode runtime is closed");
    }
    let parsed: ReturnType<typeof parseCodemodeSource>;
    try {
      parsed = parseCodemodeSource(rawCode);
    } catch (error) {
      if (error instanceof CodemodeSourceError) {
        return { text: `Invalid codemode input: ${error.message}`, isError: true, calls: [] };
      }
      throw error;
    }

    const effectiveTimeoutMs =
      parsed.options.timeoutMs === undefined ? config.timeoutMs : Math.min(parsed.options.timeoutMs, config.timeoutMs);
    const effectiveMaxOutputTokens =
      parsed.options.maxOutputTokens === undefined
        ? config.maxOutputTokens
        : Math.min(parsed.options.maxOutputTokens, config.maxOutputTokens);

    const allowedToolList =
      sessionId !== undefined && options.getSessionAllowedTools !== undefined
        ? await options.getSessionAllowedTools(sessionId)
        : undefined;
    const allowedToolSet = allowedToolList === undefined ? undefined : new Set(allowedToolList);

    const storeKey = sessionId ?? "__ephemeral__";
    const catalog = buildSnapshotCatalog(allowedToolSet);
    const sessionCatalog =
      allowedToolSet === undefined ? catalog : catalog.filter((entry) => allowedToolSet.has(entry.name));

    const { CodemodeSandbox: SandboxCtor, loadQuickJSWasm } = await import("@earendil-works/pi-codemode");
    wasmPromise ??= loadQuickJSWasm().catch((error: unknown) => {
      wasmPromise = undefined;
      throw error;
    });
    const wasm = wasmPromise;
    let stopped = false;
    let nextCallSeq = 0;
    let truncatedCalls = 0;
    const truncations: { readonly seq: number; readonly message: string }[] = [];
    const noteTruncation = (seq: number, jsName: string, reason: string): void => {
      if (stopped) return;
      truncatedCalls += 1;
      const last = truncations.at(-1);
      if (truncations.length === MAX_TRUNCATION_EXAMPLES && last !== undefined && seq > last.seq) return;
      if (truncations.length === MAX_TRUNCATION_EXAMPLES) truncations.pop();
      truncations.push({ seq, message: cutPreview(`tools.${jsName}: ${reason}`, MAX_TRUNCATION_MESSAGE_CHARS) });
      truncations.sort((a, b) => a.seq - b.seq);
    };

    const sandboxTools: CodemodeTool[] = [
      {
        name: CODEMODE_TOOL_NAME,
        description: "[Recursive codemode execution is forbidden]",
        execute: () => {
          throw new Error('Tool "codemode" cannot be invoked recursively from inside a codemode script');
        },
      },
      ...catalog.map((entry): CodemodeTool => {
        if (allowedToolSet !== undefined && !allowedToolSet.has(entry.name)) {
          return {
            name: entry.name,
            description: "[Not enabled in this session]",
            execute: () => {
              throw new Error(`Tool "${entry.name}" is not enabled in this session`);
            },
          };
        }
        if (entry.requiresApproval) {
          return {
            name: entry.name,
            description: `[Requires human approval — call "${entry.name}" directly as a top-level tool call, not inside codemode]`,
            inputSchema: entry.inputSchema,
            outputSchema: entry.outputSchema,
            execute: () => {
              throw new Error(
                `Tool "${entry.name}" requires human approval and must be called directly as a top-level tool call, not inside codemode`,
              );
            },
          };
        }
        return {
          name: entry.name,
          description: entry.description,
          inputSchema: entry.inputSchema,
          outputSchema: entry.outputSchema,
          execute: async (callArgs, callCtx) => {
            const callSeq = nextCallSeq;
            nextCallSeq += 1;
            parentApi.output(`[codemode] -> ${entry.name}\n`);
            const execContext: ToolExecutionContext = {
              abortSignal: callCtx.signal,
              ...(sessionId === undefined ? {} : { sessionId }),
            };
            const callBody = async () => {
              const out = await entry.invoke?.(callArgs, parentApi, execContext);
              // Structured tools (bash) expose `truncated` directly to scripts; warn only for unstructured text tools.
              if (out?.truncated !== undefined && entry.outputSchema === TEXT_OUTPUT_SCHEMA) {
                noteTruncation(callSeq, entry.jsName, out.truncated);
              }
              if (out?.isToolError && entry.outputSchema !== BASH_STRUCTURED_OUTPUT_SCHEMA) {
                throw new Error(typeof out.value === "string" ? out.value : `Tool "${entry.name}" failed`);
              }
              return out?.value;
            };
            if (options.telemetry === undefined) {
              return callBody();
            }
            return options.telemetry.startSpan(
              {
                name: "fastagent.codemode.tool",
                attributes: {
                  "tool.name": entry.name,
                  ...(sessionId === undefined ? {} : { "session.id": sessionId }),
                },
              },
              callBody,
            );
          },
        };
      }),
    ];

    const namespaces = Map.groupBy(
      sessionCatalog.filter(
        (entry) => !entry.requiresApproval && !entry.hiddenFromDiscovery && entry.namespace !== undefined,
      ),
      (entry) => entry.namespace as string,
    );

    const sandboxGlobals: CodemodeTool[] = [
      {
        name: "searchTools",
        spread: true,
        execute: (rawArgs) => {
          const list = Array.isArray(rawArgs) ? rawArgs : [];
          const [query, searchOpts] = list as [unknown, unknown];
          if (typeof query !== "string") throw new Error("searchTools() expects a query string");
          const typedOpts =
            typeof searchOpts === "object" && searchOpts !== null && !Array.isArray(searchOpts)
              ? (searchOpts as { readonly limit?: number; readonly namespace?: string })
              : undefined;
          return searchCodemodeCatalog(sessionCatalog, query, typedOpts);
        },
      },
      {
        name: "describeTool",
        spread: true,
        execute: (rawArgs) => {
          const [name] = Array.isArray(rawArgs) ? rawArgs : [];
          if (typeof name !== "string") throw new Error("describeTool() expects a tool name");
          const match = sessionCatalog.find((entry) => entry.name === name || entry.jsName === name);
          if (match === undefined || match.hiddenFromDiscovery) return undefined;
          if (match.requiresApproval) {
            return `Tool "${match.name}" requires human approval and must be called directly as a top-level tool call, not inside codemode.`;
          }
          return match.sample;
        },
      },
      {
        name: "describeNamespace",
        spread: true,
        execute: (rawArgs) => {
          const [name] = Array.isArray(rawArgs) ? rawArgs : [];
          if (typeof name !== "string") throw new Error("describeNamespace() expects a namespace name");
          const matchedKey = [...namespaces.keys()].find(
            (ns) => ns === name || toCodemodeIdentifier(ns) === toCodemodeIdentifier(name),
          );
          if (matchedKey === undefined) return undefined;
          const nsEntries = namespaces.get(matchedKey) ?? [];
          return {
            name: matchedKey,
            description: `MCP server "${matchedKey}" tools.`,
            tools: nsEntries.map((entry) => entry.jsName),
          };
        },
      },
    ];

    const releaseSlot = await acquireWorkerSlot(context.abortSignal);
    let workerStarted = false;
    try {
      if (isWriteFenced()) {
        throw new Error("Codemode runtime is closed");
      }
      context.abortSignal?.throwIfAborted();
      const initialStore = await readSessionStore(storeKey);
      const sandbox = new SandboxCtor({
        wasm,
        tools: sandboxTools,
        globals: sandboxGlobals,
        timeoutMs: effectiveTimeoutMs,
        memoryLimitBytes: config.memoryLimitBytes,
        onWorkerStarted: (exited) => {
          workerStarted = true;
          void exited.finally(releaseSlot);
        },
      });
      activeSandboxes.add(sandbox);
      const startedAt = performance.now();
      try {
        const result = await sandbox.execute(parsed.code, {
          timeoutMs: effectiveTimeoutMs,
          store: initialStore,
          ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
        });
        const wallMs = Math.max(0, performance.now() - startedAt);
        const hasStoreWrites =
          result.ok && (Object.keys(result.storeWrites.set).length > 0 || result.storeWrites.delete.length > 0);
        if (result.ok && hasStoreWrites) {
          await commitSessionStore(storeKey, result.storeWrites);
        }
        return {
          text: formatCodemodeResult(result, {
            wallMs,
            maxOutputTokens: effectiveMaxOutputTokens,
            ...(truncatedCalls > 0
              ? { nestedTruncations: { warnings: truncations.map((t) => t.message), total: truncatedCalls } }
              : {}),
          }),
          isError: !result.ok,
          calls: result.calls,
          ...(result.ok && hasStoreWrites
            ? {
                storeWrites: {
                  set: result.storeWrites.set as Record<string, ToolDetails>,
                  delete: [...result.storeWrites.delete],
                },
              }
            : {}),
        };
      } finally {
        stopped = true;
        activeSandboxes.delete(sandbox);
        await sandbox.close().catch(() => undefined);
      }
    } finally {
      if (!workerStarted) releaseSlot();
    }
  };

  const tool: PortableTool = {
    name: CODEMODE_TOOL_NAME,
    description: CODEMODE_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description: "Raw JavaScript async function body (no JSON wrapper, no markdown code fence).",
        },
      },
      required: ["code"],
      additionalProperties: false,
    },
    outputLimits: { maxBytes: 4 * 1024 * 1024, maxLines: 100_000 },
    replay: "unsafe",
    validateArguments: async (rawArgs) => {
      if (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs)) {
        return { ok: false, message: "arguments must be an object with a string `code` property" };
      }
      const code = (rawArgs as { readonly code?: unknown }).code;
      if (typeof code !== "string") {
        return { ok: false, message: "`code` must be a string" };
      }
      return { ok: true, value: { code } };
    },
    execute: async (rawArgs, api, context) => {
      const { code } = rawArgs as { readonly code: string };
      const resolvedSessionId = await sessionIdOf(api, context);
      const executeBody = async () => {
        const outcome = await runScript(code, api, context, resolvedSessionId);
        return {
          output: [{ type: "text" as const, text: outcome.text }],
          ...(outcome.isError ? { isError: true } : {}),
          details: {
            calls: outcome.calls.map((c) => ({ name: c.name, status: c.status, durationMs: c.durationMs })),
            ...(outcome.storeWrites === undefined ? {} : { storeWrites: outcome.storeWrites }),
          },
        };
      };
      if (options.telemetry === undefined) return executeBody();
      return options.telemetry.startSpan(
        {
          name: "fastagent.codemode",
          attributes: {
            "codemode.calls_max_timeout_ms": config.timeoutMs,
            ...(resolvedSessionId === undefined ? {} : { "session.id": resolvedSessionId }),
          },
        },
        executeBody,
      );
    },
  };

  const readAllChronologicalEntries = async (
    agent: HarnessRuntimeAgent,
    sessionId: string,
  ): Promise<{ readonly kind: string; readonly data: unknown }[]> => {
    const newest = await agent.sessions.entries(sessionId, { limit: 500 });
    const pages: (readonly { readonly kind: string; readonly data: unknown }[])[] = [newest.data];
    for (let before = newest.prev; before !== undefined; ) {
      const older = await agent.sessions.entries(sessionId, { before, limit: 500 });
      pages.unshift(older.data);
      before = older.prev;
    }
    return pages.flat();
  };

  const wrapAgent = <T extends HarnessRuntimeAgent>(agent: T): T => ({
    ...agent,
    sessions: {
      ...agent.sessions,
      create: async (createOpts) => {
        const created = await agent.sessions.create(createOpts);
        const forkFrom = createOpts?.forkFrom;
        if (forkFrom !== undefined && !isWriteFenced()) {
          if (forkFrom.entryId === undefined) {
            await withSessionStoreLock(forkFrom.sessionId, async () => {
              const parentJson = await kvStore.get(forkFrom.sessionId);
              if (parentJson !== undefined && !isWriteFenced()) {
                await withSessionStoreLock(created.id, () => kvStore.put(created.id, parentJson));
              }
            });
          } else {
            const entries = await readAllChronologicalEntries(agent, created.id);
            const reconstructed = reconstructStoreFromEntries(entries, CODEMODE_TOOL_NAME);
            if (Object.keys(reconstructed).length > 0 && !isWriteFenced()) {
              await withSessionStoreLock(created.id, () => kvStore.put(created.id, JSON.stringify(reconstructed)));
            }
          }
        }
        return created;
      },
      delete: async (sessionId) => {
        await agent.sessions.delete(sessionId);
        if (!isWriteFenced()) {
          await withSessionStoreLock(sessionId, () => kvStore.del(sessionId));
        }
      },
    },
  });

  return {
    tool,
    renderPromptSection: () => renderCodemodePromptSection(buildSnapshotCatalog(), config.inlineBudget),
    wrapAgent,
    close: async () => {
      closed = true;
      for (const waiter of waiters.splice(0)) {
        waiter.cleanup();
        waiter.reject(new Error("Codemode runtime is closed"));
      }
      await Promise.all([...activeSandboxes].map((sbx) => sbx.close().catch(() => undefined)));
      activeSandboxes.clear();
      if (ownsStore) {
        await kvStore.close();
      }
    },
  };
}
