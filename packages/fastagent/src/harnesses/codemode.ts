/**
 * Serving-layer QuickJS-WASM `codemode` tool aggregation shared identically across `pi-durable` and `dsh`.
 *
 * Reuses `@earendil-works/pi-codemode` (`CodemodeSandbox`, `parseCodemodeSource`, `renderToolSample`,
 * `resolveSchemaRef`, `toCodemodeIdentifier`), shared `buildSandboxCodingTools`, durable `ScopedKvStore`
 * (`Memory | SQLite | PostgreSQL`, fork-copied and delete-cleaned), and Okapi BM25 tool discovery while
 * strictly refusing `requiresApproval` tools, `api.requestInput()`, and tools outside `session.tools`.
 */
import { renderToolSample, resolveSchemaRef, toCodemodeIdentifier } from "@earendil-works/pi-codemode/declarations";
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
import type { HarnessRuntimeAgent, HarnessTelemetryContext, SandboxSession } from "../harness.ts";
import type { PostgresDatabase } from "../postgres.ts";
import {
  type KvTableSpec,
  type ScopedKvStore,
  openMemoryKvStore,
  openPostgresKvStore,
  openSqliteKvStore,
} from "../storage/kv.ts";
import { CODEMODE_TOOL_NAME, type ResolvedCodemodeConfig } from "./config.ts";
import type { CodingToolName } from "./define.ts";
import { BASH_STRUCTURED_OUTPUT_SCHEMA, buildSandboxCodingTools } from "./sandbox-coding-tools.ts";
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
const DEFAULT_SEARCH_LIMIT = 8;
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

export function postgresCodemodeStore(database: PostgresDatabase, instance: string): ScopedKvStore {
  return openPostgresKvStore(database, instance, CODEMODE_KV_SPEC);
}

const CODEMODE_DESCRIPTION = [
  "Run JavaScript that batches and filters non-interactive tool calls in an isolated QuickJS-WASM sandbox.",
  "Pass raw JavaScript async function body (not JSON, no markdown code fence): top-level `await` and `return` work. No Node APIs, filesystem, network, env vars, or timers exist inside the VM.",
  '- Call tools via `await tools.<jsName>({ ...args })` (or `await tools["<raw-name>"]({ ...args })`). Parallelize independent calls with `Promise.all` / `Promise.allSettled` and return only filtered summaries.',
  "- Globals: `text(value)`, `console.log(...)`, `return value`, `exit()`, `store(key, value)` / `load(key)` (durable session-scoped JSON), `ALL_TOOLS`, `await searchTools(query, { limit?, namespace? })`, `await describeTool(name)`, `await describeNamespace(name)`.",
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
  /** Hidden from `<codemode>` prompt declarations and `searchTools()` (e.g. `write`/`edit` in `read-only` sandbox). */
  readonly hiddenFromDiscovery: boolean;
  readonly sample: string;
  readonly searchDoc: IndexedSearchDocument;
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

/**
 * Recursively extract property names and descriptions from a JSON Schema, following local `$ref` pointers
 * (`#/$defs/...`, `#/definitions/...`) once so MCP schemas placing models in `$defs` remain searchable.
 */
function extractSchemaSearchText(schema: unknown, root: unknown = schema, seen = new Set<object>()): string {
  if (typeof schema !== "object" || schema === null) return "";
  if (seen.has(schema)) return "";
  seen.add(schema);
  const record = schema as Record<string, unknown>;
  const parts: string[] = [];

  if (typeof record.$ref === "string") {
    const resolved = resolveSchemaRef(record.$ref, root);
    if (resolved !== undefined) parts.push(extractSchemaSearchText(resolved, root, seen));
  }
  if (typeof record.description === "string") parts.push(record.description);
  if (typeof record.properties === "object" && record.properties !== null) {
    for (const [propName, propSchema] of Object.entries(record.properties as Record<string, unknown>)) {
      parts.push(propName, extractSchemaSearchText(propSchema, root, seen));
    }
  }
  if (record.items !== undefined) {
    if (Array.isArray(record.items)) {
      for (const item of record.items) parts.push(extractSchemaSearchText(item, root, seen));
    } else {
      parts.push(extractSchemaSearchText(record.items, root, seen));
    }
  }
  for (const branchKey of ["anyOf", "oneOf", "allOf"] as const) {
    const branches = record[branchKey];
    if (Array.isArray(branches)) {
      for (const branch of branches) parts.push(extractSchemaSearchText(branch, root, seen));
    }
  }
  return parts.filter(Boolean).join(" ");
}

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });
const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "with",
]);

function stemWord(term: string): string {
  if (term.length > 4 && term.endsWith("ies")) return `${term.slice(0, -3)}y`;
  if (term.length > 4 && /(ches|shes|sses|xes|zes)$/.test(term)) return term.slice(0, -2);
  if (term.length > 3 && term.endsWith("s") && !term.endsWith("ss")) return term.slice(0, -1);
  return term;
}

/** Tokenize identifiers (`camelCase`, `snake_case`) and natural-language descriptions with stemming. */
function tokenizeSearch(text: string): readonly string[] {
  const normalized = text
    .normalize("NFC")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ");
  const words = /^[a-z0-9 ]*$/.test(normalized)
    ? normalized.split(" ")
    : Array.from(wordSegmenter.segment(normalized), (seg) => (seg.isWordLike ? seg.segment : ""));
  return words.filter((w) => w.length > 0 && !STOP_WORDS.has(w)).map((w) => (/^[a-z0-9]+$/.test(w) ? stemWord(w) : w));
}

function normalizeExactName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_$]/g, "_");
}

function isExactNameQuery(normalizedQuery: string, toolName: string): boolean {
  const normalizedTool = normalizeExactName(toolName);
  return normalizedTool === normalizedQuery || normalizedTool.endsWith(`__${normalizedQuery}`);
}

interface IndexedSearchDocument {
  readonly name: string;
  readonly nameTerms: ReadonlySet<string>;
  readonly localNameTerms: readonly string[];
  readonly namespaceTerms: ReadonlySet<string>;
  readonly textCounts: ReadonlyMap<string, number>;
  readonly textLength: number;
}

function indexSearchDocument(params: {
  readonly name: string;
  readonly namespace?: string;
  readonly description: string;
  readonly schemaText: string;
}): IndexedSearchDocument {
  const textCounts = new Map<string, number>();
  let textLength = 0;
  for (const term of tokenizeSearch(`${params.description} ${params.schemaText}`)) {
    textCounts.set(term, (textCounts.get(term) ?? 0) + 1);
    textLength += 1;
  }
  const segments = params.name.split("__");
  const localPart = segments.at(-1) ?? params.name;
  return {
    name: params.name,
    nameTerms: new Set(tokenizeSearch(params.name)),
    localNameTerms: [...new Set(tokenizeSearch(localPart))],
    namespaceTerms: new Set(tokenizeSearch(params.namespace ?? "")),
    textCounts,
    textLength,
  };
}

const BM25_K1 = 1.2;
const BM25_B = 0.75;
const BM25_NAME_WEIGHT = 3;
const BM25_NAMESPACE_WEIGHT = 0.5;

/**
 * Pure Okapi BM25 tool search matching `pi`'s ranking model:
 * exact name/local-suffix match first, then query-term coverage, then BM25 score with name & local-suffix bonuses.
 */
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
    if (entry.requiresApproval || entry.hiddenFromDiscovery) return false;
    if (nsFilter === undefined || nsFilter === "") return true;
    return (
      entry.namespace !== undefined &&
      (entry.namespace === nsFilter || toCodemodeIdentifier(entry.namespace) === toCodemodeIdentifier(nsFilter))
    );
  });
  const queryTerms = new Set(tokenizeSearch(query));
  if (queryTerms.size === 0) {
    return callable.slice(0, limit).map(({ name, jsName, description, namespace }) => ({
      name,
      jsName,
      description,
      ...(namespace === undefined ? {} : { namespace }),
    }));
  }
  if (callable.length === 0) return [];

  const avgLen = callable.reduce((sum, e) => sum + e.searchDoc.textLength, 0) / callable.length || 1;
  const idf = new Map<string, number>(
    [...queryTerms].map((term) => {
      const df = callable.filter(
        ({ searchDoc }) =>
          searchDoc.nameTerms.has(term) || searchDoc.textCounts.has(term) || searchDoc.namespaceTerms.has(term),
      ).length;
      return [term, Math.log(1 + (callable.length - df + 0.5) / (df + 0.5))];
    }),
  );
  const fullLocalBonus = [...idf.values()].reduce((sum, v) => sum + v, 0);
  const exactQuery = normalizeExactName(query);

  const ranked = callable
    .flatMap((entry) => {
      const doc = entry.searchDoc;
      const norm = BM25_K1 * (1 - BM25_B + (BM25_B * doc.textLength) / avgLen);
      let score = 0;
      let covered = 0;
      for (const term of queryTerms) {
        const count = doc.textCounts.get(term) ?? 0;
        const weight =
          (doc.nameTerms.has(term) ? BM25_NAME_WEIGHT : 0) +
          (doc.namespaceTerms.has(term) ? BM25_NAMESPACE_WEIGHT : 0) +
          (count * (BM25_K1 + 1)) / (count + norm);
        if (weight > 0) covered += 1;
        score += (idf.get(term) ?? 0) * weight;
      }
      if (score === 0) return [];
      if (doc.localNameTerms.length > 0 && doc.localNameTerms.every((t) => queryTerms.has(t))) {
        score += fullLocalBonus;
      }
      return [{ entry, score, covered, exact: isExactNameQuery(exactQuery, entry.name) }];
    })
    .toSorted((a, b) => Number(b.exact) - Number(a.exact) || b.covered - a.covered || b.score - a.score);

  return ranked.slice(0, limit).map(({ entry: { name, jsName, description, namespace } }) => ({
    name,
    jsName,
    description,
    ...(namespace === undefined ? {} : { namespace }),
  }));
}

/** Pure renderer for the `<codemode>` system prompt section within `inlineBudget` tokens. */
function renderCodemodePromptSection(entries: readonly CatalogEntry[], inlineBudget: number): string | undefined {
  const callable = entries.filter((entry) => !entry.requiresApproval && !entry.hiddenFromDiscovery);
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

export interface CodemodeRuntimeOptions {
  readonly config: ResolvedCodemodeConfig;
  readonly store?: ScopedKvStore;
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

export function createCodemodeRuntime(options: CodemodeRuntimeOptions): CodemodeRuntime {
  const { config } = options;
  const kvStore = options.store ?? openMemoryKvStore();
  const ownsStore = options.store === undefined;
  const waiters: WorkerWaiter[] = [];
  let activeWorkers = 0;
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

  const readSessionStore = async (key: string): Promise<Record<string, unknown>> => {
    const raw = await kvStore.get(key);
    if (raw === undefined) return {};
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  };

  const commitSessionStore = async (
    key: string,
    writes: { readonly set: Record<string, unknown>; readonly delete: readonly string[] },
  ): Promise<void> => {
    if (Object.keys(writes.set).length === 0 && writes.delete.length === 0) return;
    const next: Record<string, unknown> = { ...(await readSessionStore(key)) };
    for (const delKey of writes.delete) delete next[delKey];
    for (const [k, v] of Object.entries(writes.set)) next[k] = v;
    if (Object.keys(next).length === 0) {
      await kvStore.del(key);
    } else {
      await kvStore.put(key, JSON.stringify(next));
    }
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
          if (isBash && isBashStructuredDetails(res.details)) {
            return res.details;
          }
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

    const withJsNames = assignUniqueJsNames(rawEntries);
    const built = withJsNames.map((entry): CatalogEntry => {
      const sample = renderToolSample({
        name: entry.name,
        description: entry.description,
        inputSchema: entry.inputSchema,
        outputSchema: entry.outputSchema,
      });
      const searchDoc = indexSearchDocument({
        name: entry.name,
        ...(entry.namespace === undefined ? {} : { namespace: entry.namespace }),
        description: entry.description,
        schemaText: extractSchemaSearchText(entry.inputSchema),
      });
      return { ...entry, sample, searchDoc };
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
      if (closed) {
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
        // Hold the concurrency permit until the OS Worker thread actually exits (important on Bun WASM teardowns).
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
        if (result.ok) {
          await commitSessionStore(storeKey, result.storeWrites);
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

  const wrapAgent = <T extends HarnessRuntimeAgent>(agent: T): T => ({
    ...agent,
    sessions: {
      ...agent.sessions,
      create: async (createOpts) => {
        const created = await agent.sessions.create(createOpts);
        const forkSourceId = createOpts?.forkFrom?.sessionId;
        if (forkSourceId !== undefined && !closed) {
          const parentJson = await kvStore.get(forkSourceId);
          if (parentJson !== undefined) {
            await kvStore.put(created.id, parentJson);
          }
        }
        return created;
      },
      delete: async (sessionId) => {
        await agent.sessions.delete(sessionId);
        if (!closed) {
          await kvStore.del(sessionId);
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
