/**
 * Serving-layer QuickJS-WASM `codemode` tool aggregation shared identically across `pi-durable` and `dsh`.
 * Enforces read/write HITL separation and per-session tool allowlists (`session.tools`): approval-gated
 * tools (`requiresApproval`), interactive `api.requestInput()` calls, and tools outside the session's allowlist
 * are strictly refused inside QuickJS.
 */
import { renderToolSample, toCodemodeIdentifier } from "@earendil-works/pi-codemode/declarations";
import { CodemodeSourceError, parseCodemodeSource } from "@earendil-works/pi-codemode/source";
import type {
  CodemodeCall,
  CodemodeJsonSchema,
  CodemodeOutputItem,
  CodemodeResult,
  CodemodeSandbox,
  CodemodeTool,
  CodemodeWasmModule,
} from "@earendil-works/pi-codemode";
import type { HarnessTelemetryContext, SandboxSession } from "../harness.ts";
import { CODEMODE_TOOL_NAME, type ResolvedCodemodeConfig } from "./config.ts";
import type { CodingToolName } from "./define.ts";
import {
  type PortableTool,
  REQUEST_TOOL_INPUT,
  type ToolExecutionApi,
  type ToolExecutionContext,
  type ToolInvocationApi,
  retainToolOutput,
  sessionIdOf,
} from "./tool.ts";

const CHARS_PER_TOKEN = 4;
const MAX_CONCURRENT_WORKERS = 8;
const MAX_STORED_SESSIONS = 128;
const MAX_READ_BYTES = 1024 * 1024;
const MAX_BASH_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_BASH_TIMEOUT_MS = 30_000;
const DEFAULT_SEARCH_LIMIT = 8;
const TEXT_OUTPUT_SCHEMA: CodemodeJsonSchema = { type: "string" };
const BASH_OUTPUT_SCHEMA: CodemodeJsonSchema = {
  type: "object",
  properties: {
    output: { type: "string" },
    exitCode: { type: "integer" },
    truncated: { type: "boolean" },
  },
  required: ["output", "exitCode", "truncated"],
};

const CODEMODE_DESCRIPTION = [
  "Run JavaScript that batches and filters non-interactive tool calls in an isolated QuickJS-WASM sandbox.",
  "Pass raw JavaScript async function body (not JSON, no markdown code fence): top-level `await` and `return` work. No Node APIs, filesystem, network, env vars, or timers exist inside the VM.",
  '- Call tools via `await tools.<jsName>({ ...args })` (or `await tools["<raw-name>"]({ ...args })`). Parallelize independent calls with `Promise.all` / `Promise.allSettled` and return only filtered summaries.',
  "- Globals: `text(value)`, `console.log(...)`, `return value`, `exit()`, `store(key, value)` / `load(key)` (session-scoped JSON), `ALL_TOOLS`, `await searchTools(query, { limit?, namespace? })`, `await describeTool(name)`, `await describeNamespace(name)`.",
  "- Tools requiring human approval or interactive input cannot run inside `codemode`; invoke mutating/approval-gated tools directly as top-level tool calls.",
  '- Optional first line: `// @options: {"max_output_tokens": 10000, "timeout_ms": 60000}`',
].join("\n");

interface CatalogEntry {
  readonly name: string;
  readonly jsName: string;
  readonly description: string;
  readonly namespace?: string;
  readonly inputSchema: CodemodeJsonSchema;
  readonly outputSchema: CodemodeJsonSchema;
  readonly requiresApproval: boolean;
  readonly sample: string;
  readonly searchText: string;
  readonly invoke?: (args: unknown, parentApi: ToolInvocationApi, context: ToolExecutionContext) => Promise<unknown>;
}

function mcpNamespaceOf(toolName: string): string | undefined {
  if (!toolName.startsWith("mcp__")) return undefined;
  const rest = toolName.slice("mcp__".length);
  const sep = rest.indexOf("__");
  return sep > 0 ? rest.slice(0, sep) : undefined;
}

function isApprovalGatedTool(tool: Pick<PortableTool, "requiresApproval">): boolean {
  return tool.requiresApproval !== undefined;
}

function assignUniqueJsNames<T extends { readonly name: string }>(
  items: readonly T[],
): readonly (T & { readonly jsName: string })[] {
  const used = new Set<string>();
  return items.map((item) => {
    const base = toCodemodeIdentifier(item.name) || "tool";
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `${base}_${suffix}`;
      suffix++;
    }
    used.add(candidate);
    return { ...item, jsName: candidate };
  });
}

function schemaPropertyTerms(schema: unknown): string {
  if (typeof schema !== "object" || schema === null) return "";
  const props = (schema as { readonly properties?: Record<string, { readonly description?: unknown }> }).properties;
  if (typeof props !== "object" || props === null) return "";
  return Object.entries(props)
    .map(([key, val]) => `${key} ${typeof val?.description === "string" ? val.description : ""}`)
    .join(" ");
}

function tokenizeQuery(text: string): readonly string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
}

/** Pure keyword/BM25-style relevance search over callable `codemode` tools. */
function searchCodemodeCatalog(
  entries: readonly CatalogEntry[],
  query: string,
  options?: { readonly limit?: number; readonly namespace?: string },
): readonly {
  readonly name: string;
  readonly jsName: string;
  readonly description: string;
  readonly namespace?: string;
}[] {
  const limit = options?.limit ?? DEFAULT_SEARCH_LIMIT;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) {
    throw new Error("searchTools() limit must be a positive integer");
  }
  const nsFilter = options?.namespace?.trim();
  const callable = entries.filter((entry) => {
    if (entry.requiresApproval) return false;
    if (nsFilter === undefined || nsFilter === "") return true;
    return (
      entry.namespace !== undefined &&
      (entry.namespace === nsFilter || toCodemodeIdentifier(entry.namespace) === toCodemodeIdentifier(nsFilter))
    );
  });
  const terms = tokenizeQuery(query);
  if (terms.length === 0) {
    return callable.slice(0, limit).map(({ name, jsName, description, namespace }) => ({
      name,
      jsName,
      description,
      ...(namespace === undefined ? {} : { namespace }),
    }));
  }
  const scored = callable
    .map((entry) => {
      const hay = entry.searchText;
      const lowerName = entry.name.toLowerCase();
      let score = 0;
      for (const term of terms) {
        if (lowerName === term || entry.jsName.toLowerCase() === term) score += 10;
        else if (lowerName.includes(term)) score += 5;
        else if (hay.includes(term)) score += 2;
      }
      return { entry, score };
    })
    .filter(({ score }) => score > 0)
    .toSorted((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name));

  return scored.slice(0, limit).map(({ entry: { name, jsName, description, namespace } }) => ({
    name,
    jsName,
    description,
    ...(namespace === undefined ? {} : { namespace }),
  }));
}

/** Pure renderer for the `<codemode>` system prompt section within `inlineBudget` tokens. */
function renderCodemodePromptSection(entries: readonly CatalogEntry[], inlineBudget: number): string | undefined {
  const callable = entries.filter((entry) => !entry.requiresApproval);
  const gatedNames = entries.filter((entry) => entry.requiresApproval).map((entry) => entry.name);
  if (callable.length === 0 && gatedNames.length === 0) return undefined;

  const grouped = Map.groupBy(callable, (entry) => entry.namespace ?? "");
  const orderedKeys = [...grouped.keys()].toSorted((a, b) => {
    if (a === "") return -1;
    if (b === "") return 1;
    return a.localeCompare(b);
  });
  const queues = orderedKeys.map((key) =>
    (grouped.get(key) ?? [])
      .map((entry) => {
        const heading =
          entry.jsName === entry.name ? `### \`${entry.jsName}\`` : `### \`${entry.jsName}\` (\`${entry.name}\`)`;
        const section = `${heading}\n${entry.sample.trim()}`;
        return { name: entry.name, section, cost: Math.ceil(section.length / CHARS_PER_TOKEN) };
      })
      .toSorted((a, b) => a.cost - b.cost || a.name.localeCompare(b.name)),
  );

  const shown = new Set<string>();
  let remaining = inlineBudget;
  let active = queues.map((q) => [...q]).filter((q) => q.length > 0);
  while (active.length > 0) {
    active = active.filter((queue) => {
      const next = queue[0];
      if (next === undefined || next.cost > remaining) return false;
      remaining -= next.cost;
      shown.add(next.name);
      queue.shift();
      return queue.length > 0;
    });
  }

  const blocks: string[] = [];
  if (callable.length > 0) {
    blocks.push("Tools callable inside `codemode` scripts (`await tools.<name>(args)`):");
    if (shown.size < callable.length) {
      blocks.push(
        "Additional tools are omitted for brevity; discover them with `await searchTools(query)` or `await describeTool(name)`.",
      );
    }
    for (const key of orderedKeys) {
      const groupEntries = grouped.get(key) ?? [];
      if (key !== "") {
        blocks.push(`## ${key}\nMCP server "${key}" tools.`);
      }
      for (const entry of groupEntries) {
        if (!shown.has(entry.name)) continue;
        const heading =
          entry.jsName === entry.name ? `### \`${entry.jsName}\`` : `### \`${entry.jsName}\` (\`${entry.name}\`)`;
        blocks.push(`${heading}\n${entry.sample.trim()}`);
      }
    }
  }
  if (gatedNames.length > 0) {
    blocks.push(
      `Approval-gated tools excluded from \`codemode\` (call directly as top-level tool calls): ${gatedNames.map((n) => `\`${n}\``).join(", ")}.`,
    );
  }
  return blocks.join("\n\n");
}

function valueToText(value: unknown): string {
  return typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
}

function formatErrorBlock(
  result: Extract<CodemodeResult, { readonly ok: false }>,
  calls: readonly CodemodeCall[],
): string {
  const { error } = result;
  const head =
    error.kind === "script"
      ? (error.stack ?? `${error.name ?? "Error"}: ${error.message}`)
      : error.kind === "timeout"
        ? `Script timed out: ${error.message}`
        : error.kind === "aborted"
          ? `Script aborted: ${error.message}`
          : `Script sandbox failed: ${error.message}`;
  const callSummary =
    calls.length === 0
      ? "No tool calls were made."
      : `Tool calls made before failure (not undone): ${calls.map((c) => `${c.name} (${c.status})`).join(", ")}`;
  return `Script error:\n${head}\n\n${callSummary}`;
}

/** Pure formatter turning a QuickJS `CodemodeResult` into bounded model-facing text. */
function formatCodemodeResult(
  result: CodemodeResult,
  options: { readonly wallMs: number; readonly maxOutputTokens: number },
): string {
  const rawItems: CodemodeOutputItem[] = [...result.output];
  if (result.ok && result.value !== undefined) {
    rawItems.push({ type: "text", text: valueToText(result.value) });
  }
  const textItems = rawItems.filter(
    (item): item is Extract<CodemodeOutputItem, { type: "text" }> => item.type === "text" && !item.console,
  );
  const consoleLines = rawItems
    .filter(
      (item): item is Extract<CodemodeOutputItem, { type: "text" }> => item.type === "text" && item.console === true,
    )
    .map((item) => item.text);
  const omittedImages = rawItems.filter((item) => item.type === "image").length;

  const sections: string[] = textItems.map((item, idx) =>
    textItems.length > 1 ? `==> text ${idx + 1}/${textItems.length} <==\n${item.text}` : item.text,
  );
  if (omittedImages > 0) {
    sections.push(`[Note: ${omittedImages} image output item(s) omitted; codemode supports text/JSON output only.]`);
  }
  if (consoleLines.length > 0) {
    sections.push(`<console_output>\n${consoleLines.join("\n")}\n</console_output>`);
  }
  if (!result.ok) {
    sections.push(formatErrorBlock(result, result.calls));
  }

  const combined = sections.join("\n");
  const charBudget = options.maxOutputTokens * CHARS_PER_TOKEN;
  const body =
    combined.length <= charBudget
      ? combined
      : (() => {
          const half = Math.floor(charBudget / 2);
          const head = combined.slice(0, half);
          const tail = half > 0 ? combined.slice(-half) : "";
          const omittedTokens = Math.ceil((combined.length - head.length - tail.length) / CHARS_PER_TOKEN);
          return `Warning: truncated output (original token count: ${Math.ceil(combined.length / CHARS_PER_TOKEN)})\n\n${head}…${omittedTokens} tokens truncated…${tail}`;
        })();

  const header = `${result.ok ? "Script completed" : "Script failed"}\nWall time ${(options.wallMs / 1000).toFixed(1)} seconds\nOutput:\n`;
  return `${header}${body}`;
}

function buildSandboxCodingEntries(params: {
  readonly codingTools: readonly CodingToolName[];
  readonly sandboxSession: SandboxSession | undefined;
  readonly getProcessEnv: () => Readonly<Record<string, string>>;
}): readonly Omit<CatalogEntry, "jsName" | "sample" | "searchText">[] {
  const { codingTools, sandboxSession, getProcessEnv } = params;
  if (sandboxSession === undefined || codingTools.length === 0) return [];
  const enabled = new Set<CodingToolName>(codingTools);
  const readOnly = sandboxSession.mode === "read-only";
  const entries: Omit<CatalogEntry, "jsName" | "sample" | "searchText">[] = [];

  if (enabled.has("read")) {
    entries.push({
      name: "read",
      description: "Read a UTF-8 text file inside the workspace.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path relative to the workspace root." },
          offset: { type: "integer", minimum: 1, description: "1-indexed starting line number." },
          limit: { type: "integer", minimum: 1, description: "Maximum number of lines to return." },
        },
        required: ["path"],
      },
      outputSchema: TEXT_OUTPUT_SCHEMA,
      requiresApproval: false,
      invoke: async (rawArgs, _api, ctx) => {
        const args = (typeof rawArgs === "object" && rawArgs !== null ? rawArgs : {}) as {
          readonly path?: unknown;
          readonly offset?: unknown;
          readonly limit?: unknown;
        };
        if (typeof args.path !== "string" || args.path.trim() === "") {
          throw new Error('read requires a non-empty string "path"');
        }
        const stat = await sandboxSession.stat(args.path, ctx.abortSignal);
        if (stat === undefined) throw new Error(`ENOENT: no such file or directory, open '${args.path}'`);
        if (stat.kind === "directory") throw new Error(`Cannot read directory: ${args.path}`);
        if (stat.size > MAX_READ_BYTES) {
          throw new Error(`File exceeds ${MAX_READ_BYTES} byte read limit: ${args.path}`);
        }
        const bytes = await sandboxSession.readBytes(
          args.path,
          ctx.abortSignal === undefined ? undefined : { signal: ctx.abortSignal },
        );
        const lines = new TextDecoder("utf-8").decode(bytes).split(/\r?\n/);
        const start = typeof args.offset === "number" && args.offset > 1 ? Math.floor(args.offset) - 1 : 0;
        const end = typeof args.limit === "number" && args.limit > 0 ? start + Math.floor(args.limit) : lines.length;
        return lines.slice(start, end).join("\n");
      },
    });
  }

  if (enabled.has("write") && !readOnly) {
    entries.push({
      name: "write",
      description: "Create or overwrite a UTF-8 text file inside the workspace.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path relative to the workspace root." },
          content: { type: "string", description: "Full file contents to write." },
        },
        required: ["path", "content"],
      },
      outputSchema: TEXT_OUTPUT_SCHEMA,
      requiresApproval: false,
      invoke: async (rawArgs, _api, ctx) => {
        const args = (typeof rawArgs === "object" && rawArgs !== null ? rawArgs : {}) as {
          readonly path?: unknown;
          readonly content?: unknown;
        };
        if (typeof args.path !== "string" || typeof args.content !== "string") {
          throw new Error('write requires string "path" and "content"');
        }
        await sandboxSession.writeBytes(args.path, args.content, ctx.abortSignal);
        return `Wrote ${args.path}`;
      },
    });
  }

  if (enabled.has("edit") && !readOnly) {
    entries.push({
      name: "edit",
      description: "Replace an exact unique substring in a file inside the workspace.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path relative to the workspace root." },
          oldText: { type: "string", description: "Exact unique text to replace." },
          newText: { type: "string", description: "Replacement text." },
        },
        required: ["path", "oldText", "newText"],
      },
      outputSchema: TEXT_OUTPUT_SCHEMA,
      requiresApproval: false,
      invoke: async (rawArgs, _api, ctx) => {
        const args = (typeof rawArgs === "object" && rawArgs !== null ? rawArgs : {}) as {
          readonly path?: unknown;
          readonly oldText?: unknown;
          readonly newText?: unknown;
        };
        if (typeof args.path !== "string" || typeof args.oldText !== "string" || typeof args.newText !== "string") {
          throw new Error('edit requires string "path", "oldText", and "newText"');
        }
        await sandboxSession.resolvePath(args.path, "write");
        const bytes = await sandboxSession.readBytes(
          args.path,
          ctx.abortSignal === undefined ? undefined : { signal: ctx.abortSignal },
        );
        const current = new TextDecoder("utf-8").decode(bytes);
        const first = current.indexOf(args.oldText);
        if (first === -1) throw new Error(`oldText not found in ${args.path}`);
        if (current.indexOf(args.oldText, first + 1) !== -1) {
          throw new Error(`oldText matched multiple locations in ${args.path}`);
        }
        const updated = current.slice(0, first) + args.newText + current.slice(first + args.oldText.length);
        await sandboxSession.writeBytes(args.path, updated, ctx.abortSignal);
        return `Edited ${args.path}`;
      },
    });
  }

  if (enabled.has("bash")) {
    entries.push({
      name: "bash",
      description: "Execute a shell command confined to the workspace sandbox.",
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to execute." },
          timeoutMs: { type: "integer", minimum: 100, description: "Timeout in milliseconds (default: 30000)." },
        },
        required: ["command"],
      },
      outputSchema: BASH_OUTPUT_SCHEMA,
      requiresApproval: false,
      invoke: async (rawArgs, _api, ctx) => {
        const args = (typeof rawArgs === "object" && rawArgs !== null ? rawArgs : {}) as {
          readonly command?: unknown;
          readonly timeoutMs?: unknown;
        };
        if (typeof args.command !== "string" || args.command.trim() === "") {
          throw new Error('bash requires a non-empty string "command"');
        }
        const timeoutMs =
          typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs) && args.timeoutMs >= 100
            ? Math.floor(args.timeoutMs)
            : DEFAULT_BASH_TIMEOUT_MS;
        let collected = "";
        let truncated = false;
        const execRes = await sandboxSession.exec({
          command: args.command,
          cwd: sandboxSession.workdir,
          env: getProcessEnv(),
          timeoutMs,
          ...(ctx.abortSignal === undefined ? {} : { signal: ctx.abortSignal }),
          onOutput: (chunk) => {
            if (truncated) return;
            if (collected.length + chunk.text.length > MAX_BASH_OUTPUT_BYTES) {
              collected += chunk.text.slice(0, Math.max(0, MAX_BASH_OUTPUT_BYTES - collected.length));
              truncated = true;
            } else {
              collected += chunk.text;
            }
          },
        });
        return {
          output: collected,
          exitCode: execRes.exitCode,
          truncated,
        };
      },
    });
  }

  return entries;
}

export interface CodemodeRuntimeOptions {
  readonly config: ResolvedCodemodeConfig;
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
  close(): Promise<void>;
}

interface WorkerWaiter {
  readonly grant: () => void;
  readonly reject: (error: Error) => void;
  readonly cleanup: () => void;
}

function abortErrorOf(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error
    ? reason
    : new Error(typeof reason === "string" ? reason : "Codemode execution aborted");
}

export function createCodemodeRuntime(options: CodemodeRuntimeOptions): CodemodeRuntime {
  const { config } = options;
  const waiters: WorkerWaiter[] = [];
  let activeWorkers = 0;
  const sessionStores = new Map<string, Record<string, unknown>>();
  const activeSandboxes = new Set<CodemodeSandbox>();
  let wasmPromise: Promise<CodemodeWasmModule> | undefined;
  let closed = false;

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
    if (closed) return Promise.reject(new Error("Codemode runtime is closed"));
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

  const readSessionStore = (key: string): Record<string, unknown> => {
    const found = sessionStores.get(key);
    if (found === undefined) return {};
    // Refresh insertion order for simple bounded LRU eviction.
    sessionStores.delete(key);
    sessionStores.set(key, found);
    return { ...found };
  };

  const commitSessionStore = (
    key: string,
    writes: { readonly set: Record<string, unknown>; readonly delete: readonly string[] },
  ): void => {
    if (Object.keys(writes.set).length === 0 && writes.delete.length === 0) return;
    const next: Record<string, unknown> = { ...(sessionStores.get(key) ?? {}) };
    for (const delKey of writes.delete) delete next[delKey];
    for (const [k, v] of Object.entries(writes.set)) next[k] = v;
    sessionStores.delete(key);
    sessionStores.set(key, next);
    while (sessionStores.size > MAX_STORED_SESSIONS) {
      const oldest = sessionStores.keys().next().value;
      if (oldest === undefined) break;
      sessionStores.delete(oldest);
    }
  };

  const buildSnapshotCatalog = (allowedToolSet?: ReadonlySet<string>): readonly CatalogEntry[] => {
    const codingEntries = buildSandboxCodingEntries({
      codingTools: options.codingTools,
      sandboxSession: options.sandboxSession,
      getProcessEnv: options.getProcessEnv,
    });
    const portableSources: readonly PortableTool[] = [
      ...options.skillTools,
      ...options.getAuthoredTools(),
      ...options.mcpTools,
    ].filter((tool) => tool.name !== CODEMODE_TOOL_NAME);

    const portableEntries = portableSources.map((tool): Omit<CatalogEntry, "jsName" | "sample" | "searchText"> => {
      const namespace = mcpNamespaceOf(tool.name);
      const inputSchema = tool.parameters as CodemodeJsonSchema;
      const requiresApproval = isApprovalGatedTool(tool);
      return {
        name: tool.name,
        description: tool.description,
        ...(namespace === undefined ? {} : { namespace }),
        inputSchema,
        outputSchema: TEXT_OUTPUT_SCHEMA,
        requiresApproval,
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
          const rejectInteractiveInput = async (): Promise<never> => {
            throw new Error(
              `Tool "${tool.name}" requires interactive human input and must be called directly as a top-level tool call, not inside codemode`,
            );
          };
          const childApi: ToolExecutionApi = {
            output(chunk: string) {
              streamed = retainToolOutput(streamed + chunk, tool.outputLimits);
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
              await target.invoke?.(nestedArgs, parentApi, {
                abortSignal: nestedCtx?.abortSignal ?? ctx.abortSignal,
                ...(nestedCtx?.sessionId !== undefined
                  ? { sessionId: nestedCtx.sessionId }
                  : ctx.sessionId !== undefined
                    ? { sessionId: ctx.sessionId }
                    : {}),
              });
              return {};
            },
            requestInput: rejectInteractiveInput as ToolExecutionApi["requestInput"],
          };
          Object.defineProperty(childApi, REQUEST_TOOL_INPUT, {
            enumerable: false,
            value: rejectInteractiveInput,
          });
          const res = await tool.execute(parsedArgs, childApi, ctx);
          const explicitText = (res.output ?? [])
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("\n");
          const finalText = explicitText.length > 0 ? explicitText : streamed.trimEnd();
          if (res.isError === true) {
            throw new Error(finalText || `Tool "${tool.name}" failed`);
          }
          return finalText;
        },
      };
    });

    const withJsNames = assignUniqueJsNames([...codingEntries, ...portableEntries]);
    const built = withJsNames.map((entry): CatalogEntry => {
      const sample = renderToolSample({
        name: entry.name,
        description: entry.description,
        inputSchema: entry.inputSchema,
        outputSchema: entry.outputSchema,
      });
      const searchText =
        `${entry.name} ${entry.jsName} ${entry.namespace ?? ""} ${entry.description} ${schemaPropertyTerms(entry.inputSchema)}`.toLowerCase();
      return { ...entry, sample, searchText };
    });
    const catalogByName = new Map<string, CatalogEntry>(built.map((e) => [e.name, e]));
    return built;
  };

  const runScript = async (
    rawCode: string,
    parentApi: ToolInvocationApi,
    context: ToolExecutionContext,
    sessionId: string | undefined,
  ): Promise<{ readonly text: string; readonly isError: boolean; readonly calls: readonly CodemodeCall[] }> => {
    if (closed) {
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
            parentApi.output(`[codemode] -> ${entry.name}\n`);
            const execContext: ToolExecutionContext = {
              abortSignal: callCtx.signal,
              ...(sessionId === undefined ? {} : { sessionId }),
            };
            if (options.telemetry === undefined) {
              return entry.invoke?.(callArgs, parentApi, execContext);
            }
            return options.telemetry.startSpan(
              {
                name: "fastagent.codemode.tool",
                attributes: {
                  "tool.name": entry.name,
                  ...(sessionId === undefined ? {} : { "session.id": sessionId }),
                },
              },
              () => Promise.resolve(entry.invoke?.(callArgs, parentApi, execContext)),
            );
          },
        };
      }),
    ];

    const namespaces = Map.groupBy(
      sessionCatalog.filter((entry) => !entry.requiresApproval && entry.namespace !== undefined),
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
          if (match === undefined) return undefined;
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
    try {
      if (closed) {
        throw new Error("Codemode runtime is closed");
      }
      context.abortSignal?.throwIfAborted();
      const sandbox = new SandboxCtor({
        wasm,
        tools: sandboxTools,
        globals: sandboxGlobals,
        timeoutMs: effectiveTimeoutMs,
        memoryLimitBytes: config.memoryLimitBytes,
      });
      activeSandboxes.add(sandbox);
      const startedAt = performance.now();
      try {
        const result = await sandbox.execute(parsed.code, {
          timeoutMs: effectiveTimeoutMs,
          store: readSessionStore(storeKey),
          ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
        });
        const wallMs = Math.max(0, performance.now() - startedAt);
        if (result.ok) {
          commitSessionStore(storeKey, result.storeWrites);
        }
        return {
          text: formatCodemodeResult(result, { wallMs, maxOutputTokens: effectiveMaxOutputTokens }),
          isError: !result.ok,
          calls: result.calls,
        };
      } finally {
        activeSandboxes.delete(sandbox);
        await sandbox.close().catch(() => undefined);
      }
    } finally {
      releaseSlot();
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
      const resolvedSessionId = await sessionIdOf(api, context).catch(() => context.sessionId);
      const executeBody = async () => {
        const outcome = await runScript(code, api, context, resolvedSessionId);
        return {
          output: [{ type: "text" as const, text: outcome.text }],
          ...(outcome.isError ? { isError: true } : {}),
          details: {
            calls: outcome.calls.map((c) => ({ name: c.name, status: c.status, durationMs: c.durationMs })),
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

  return {
    tool,
    renderPromptSection: () => renderCodemodePromptSection(buildSnapshotCatalog(), config.inlineBudget),
    close: async () => {
      closed = true;
      for (const waiter of waiters.splice(0)) {
        waiter.cleanup();
        waiter.reject(new Error("Codemode runtime is closed"));
      }
      sessionStores.clear();
      await Promise.all([...activeSandboxes].map((sbx) => sbx.close().catch(() => undefined)));
      activeSandboxes.clear();
    },
  };
}
