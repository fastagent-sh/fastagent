/**
 * Pure functional core for `codemode`: identifier assignment, recursive `$ref` schema search indexing,
 * Okapi BM25 tool discovery, `<codemode>` prompt section rendering, and bounded result formatting.
 * Zero I/O, zero mutable module state, zero Worker/WASM imports.
 */
import { renderToolSample, resolveSchemaRef, toCodemodeIdentifier } from "@earendil-works/pi-codemode/declarations";
import type { CodemodeCall, CodemodeJsonSchema, CodemodeOutputItem, CodemodeResult } from "@earendil-works/pi-codemode";
import type { ToolExecutionContext, ToolInvocationApi } from "./tool.ts";

const CHARS_PER_TOKEN = 4;
const DEFAULT_SEARCH_LIMIT = 8;

interface IndexedSearchDocument {
  readonly name: string;
  readonly nameTerms: ReadonlySet<string>;
  readonly localNameTerms: readonly string[];
  readonly namespaceTerms: ReadonlySet<string>;
  readonly textCounts: ReadonlyMap<string, number>;
  readonly textLength: number;
}

export interface CatalogEntry {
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
  readonly invoke?: (
    args: unknown,
    parentApi: ToolInvocationApi,
    context: ToolExecutionContext,
  ) => Promise<{ readonly value: unknown; readonly isToolError?: boolean }>;
}

export function mcpNamespaceOf(toolName: string): string | undefined {
  if (!toolName.startsWith("mcp__")) return undefined;
  const rest = toolName.slice("mcp__".length);
  const sep = rest.indexOf("__");
  return sep > 0 ? rest.slice(0, sep) : undefined;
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
  const refResolved = typeof record.$ref === "string" ? resolveSchemaRef(record.$ref, root) : undefined;
  const propParts =
    typeof record.properties === "object" && record.properties !== null
      ? Object.entries(record.properties as Record<string, unknown>).flatMap(([propName, propSchema]) => [
          propName,
          extractSchemaSearchText(propSchema, root, seen),
        ])
      : [];
  const itemParts =
    record.items === undefined
      ? []
      : Array.isArray(record.items)
        ? record.items.map((item) => extractSchemaSearchText(item, root, seen))
        : [extractSchemaSearchText(record.items, root, seen)];
  const branchParts = (["anyOf", "oneOf", "allOf"] as const).flatMap((key) => {
    const branches = record[key];
    return Array.isArray(branches) ? branches.map((b) => extractSchemaSearchText(b, root, seen)) : [];
  });
  return [
    refResolved === undefined ? "" : extractSchemaSearchText(refResolved, root, seen),
    typeof record.description === "string" ? record.description : "",
    ...propParts,
    ...itemParts,
    ...branchParts,
  ]
    .filter(Boolean)
    .join(" ");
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

export function materializeCatalogEntries(
  rawEntries: readonly Omit<CatalogEntry, "jsName" | "sample" | "searchDoc">[],
): readonly CatalogEntry[] {
  return assignUniqueJsNames(rawEntries).map((entry): CatalogEntry => {
    const sample = renderToolSample({
      name: entry.name,
      description: entry.description,
      inputSchema: entry.inputSchema,
      outputSchema: entry.outputSchema,
    });
    const tokens = tokenizeSearch(`${entry.description} ${extractSchemaSearchText(entry.inputSchema)}`);
    const textCounts = new Map<string, number>();
    for (const term of tokens) {
      textCounts.set(term, (textCounts.get(term) ?? 0) + 1);
    }
    const localPart = entry.name.split("__").at(-1) ?? entry.name;
    return {
      ...entry,
      sample,
      searchDoc: {
        name: entry.name,
        nameTerms: new Set(tokenizeSearch(entry.name)),
        localNameTerms: [...new Set(tokenizeSearch(localPart))],
        namespaceTerms: new Set(tokenizeSearch(entry.namespace ?? "")),
        textCounts,
        textLength: tokens.length,
      },
    };
  });
}

const BM25_K1 = 1.2;
const BM25_B = 0.75;
const BM25_NAME_WEIGHT = 3;
const BM25_NAMESPACE_WEIGHT = 0.5;

/**
 * Pure Okapi BM25 tool search matching `pi`'s ranking model:
 * exact name/local-suffix match first, then query-term coverage, then BM25 score with name & local-suffix bonuses.
 */
export function searchCodemodeCatalog(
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

  return callable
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
      const withBonus =
        doc.localNameTerms.length > 0 && doc.localNameTerms.every((t) => queryTerms.has(t))
          ? score + fullLocalBonus
          : score;
      return [{ entry, score: withBonus, covered, exact: isExactNameQuery(exactQuery, entry.name) }];
    })
    .toSorted((a, b) => Number(b.exact) - Number(a.exact) || b.covered - a.covered || b.score - a.score)
    .slice(0, limit)
    .map(({ entry: { name, jsName, description, namespace } }) => ({
      name,
      jsName,
      description,
      ...(namespace === undefined ? {} : { namespace }),
    }));
}

/** Pure renderer for the `<codemode>` system prompt section within `inlineBudget` tokens. */
export function renderCodemodePromptSection(
  entries: readonly CatalogEntry[],
  inlineBudget: number,
): string | undefined {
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
export function formatCodemodeResult(
  result: CodemodeResult,
  options: { readonly wallMs: number; readonly maxOutputTokens: number },
): string {
  const rawItems: CodemodeOutputItem[] = [
    ...result.output,
    ...(result.ok && result.value !== undefined ? [{ type: "text" as const, text: valueToText(result.value) }] : []),
  ];
  const textItems = rawItems.filter(
    (item): item is Extract<CodemodeOutputItem, { type: "text" }> => item.type === "text" && !item.console,
  );
  const consoleLines = rawItems
    .filter(
      (item): item is Extract<CodemodeOutputItem, { type: "text" }> => item.type === "text" && item.console === true,
    )
    .map((item) => item.text);
  const omittedImages = rawItems.filter((item) => item.type === "image").length;

  const sections: string[] = [
    ...textItems.map((item, idx) =>
      textItems.length > 1 ? `==> text ${idx + 1}/${textItems.length} <==\n${item.text}` : item.text,
    ),
    ...(omittedImages > 0
      ? [`[Note: ${omittedImages} image output item(s) omitted; codemode supports text/JSON output only.]`]
      : []),
    ...(consoleLines.length > 0 ? [`<console_output>\n${consoleLines.join("\n")}\n</console_output>`] : []),
    ...(!result.ok ? [formatErrorBlock(result, result.calls)] : []),
  ];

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

export interface CodemodeStoreDelta {
  readonly set: Readonly<Record<string, unknown>>;
  readonly delete: readonly string[];
}

export function applyCodemodeStoreWrites(
  current: Readonly<Record<string, unknown>>,
  writes: CodemodeStoreDelta,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...current };
  for (const delKey of writes.delete) delete next[delKey];
  for (const [k, v] of Object.entries(writes.set)) next[k] = v;
  return next;
}

/**
 * Fold historical `codemode` `tool_result` `details.storeWrites` deltas in chronological order to
 * reconstruct the exact point-in-time `store()` state as of a rewound `forkFrom.entryId`.
 */
export function reconstructStoreFromEntries(
  entries: readonly { readonly kind: string; readonly data: unknown }[],
  codemodeToolName: string,
): Record<string, unknown> {
  let state: Record<string, unknown> = {};
  for (const entry of entries) {
    if (entry.kind !== "tool_result" || typeof entry.data !== "object" || entry.data === null) continue;
    const data = entry.data as {
      readonly toolName?: unknown;
      readonly isError?: unknown;
      readonly details?: unknown;
    };
    if (data.toolName !== codemodeToolName || data.isError === true) continue;
    if (typeof data.details !== "object" || data.details === null) continue;
    const rawWrites = (data.details as { readonly storeWrites?: unknown }).storeWrites;
    if (typeof rawWrites !== "object" || rawWrites === null) continue;
    const candidate = rawWrites as { readonly set?: unknown; readonly delete?: unknown };
    const setObj =
      typeof candidate.set === "object" && candidate.set !== null && !Array.isArray(candidate.set)
        ? (candidate.set as Record<string, unknown>)
        : {};
    const delList = Array.isArray(candidate.delete)
      ? candidate.delete.filter((k): k is string => typeof k === "string")
      : [];
    if (Object.keys(setObj).length > 0 || delList.length > 0) {
      state = applyCodemodeStoreWrites(state, { set: setObj, delete: delList });
    }
  }
  return state;
}
