export type WatchlistCategory =
  | "agent_frameworks"
  | "ts_web_infra"
  | "devtools_founders"
  | "ai_builders"
  | "mcp_applied_ai";

export type PainBucketId =
  | "models_releases"
  | "coding_agents"
  | "ai_engineering"
  | "backend_craft"
  | "oss_shipping"
  | "agents_architecture";

export interface WatchlistEntry {
  readonly handle: string;
  readonly category: WatchlistCategory;
}

export interface PainBucket {
  readonly id: PainBucketId;
  readonly label: string;
  readonly xQueries: readonly string[];
  readonly hnQuery: string;
}

/**
 * 100 curated high-signal developer, founder, and AI infrastructure accounts across 5 ecosystems (20 each).
 * Scanned in rotating batches of 24 per sweep (3 grouped `from:` queries of 8 handles each) so 4 sweeps
 * cover all 100 accounts every day at ~$0.015/sweep via Duang.
 */
export const WATCHLIST_BY_CATEGORY: Readonly<Record<WatchlistCategory, readonly string[]>> = {
  agent_frameworks: [
    "restatedev",
    "triggerdotdev",
    "e2b_dev",
    "mastra_ai",
    "LangChainAI",
    "crewAIInc",
    "inngest",
    "temporalio",
    "modal_labs",
    "daytonaio",
    "browserbase",
    "firecrawl_dev",
    "ExaAILabs",
    "tavilyai",
    "composiohq",
    "letta_ai",
    "agnoagi",
    "pydantic",
    "OpenRouterAI",
    "AnthropicAI",
  ],
  ts_web_infra: [
    "CloudflareDev",
    "vercel",
    "honojs",
    "EffectTS_",
    "bunjavascript",
    "nodejs",
    "deno_land",
    "flydotio",
    "supabase",
    "neon_tech",
    "turso_tech",
    "prisma",
    "DrizzleORM",
    "upstash",
    "railway",
    "render",
    "resend",
    "posthog",
    "linear",
    "stripe",
  ],
  devtools_founders: [
    "rauchg",
    "kiwicopple",
    "zenorocha",
    "jarredsumner",
    "yusukebe",
    "mattpocockuk",
    "colinhacks",
    "t3dotgg",
    "leeerob",
    "cramforce",
    "threepointone",
    "kentcdodds",
    "adamwathan",
    "shadcn",
    "steventey",
    "nutlope",
    "mckaywrigley",
    "shl",
    "levelsio",
    "mitchellh",
  ],
  ai_builders: [
    "swyx",
    "simonw",
    "HamelHusain",
    "jxnlco",
    "hwchase17",
    "jerryjliu0",
    "eugene_yan",
    "shreya_shankar",
    "chipro",
    "karpathy",
    "emollick",
    "alexalbert__",
    "mattshumer_",
    "amasad",
    "charliermarsh",
    "antirez",
    "dhh",
    "GergelyOrosz",
    "b0rk",
    "dan_abramov",
  ],
  mcp_applied_ai: [
    "OpenAIDevs",
    "GoogleDeepMind",
    "deepseek_ai",
    "cursor_ai",
    "windsurf_ai",
    "cline",
    "v0",
    "bolt_new",
    "lovable_dev",
    "replit",
    "helicone_ai",
    "langfuse",
    "braintrustdata",
    "arizeai",
    "weights_biases",
    "huggingface",
    "ollama",
    "vllm_project",
    "n8n_io",
    "dubdotco",
  ],
};

export const WATCHLIST: readonly WatchlistEntry[] = (
  Object.entries(WATCHLIST_BY_CATEGORY) as readonly [WatchlistCategory, readonly string[]][]
).flatMap(([category, handles]) => handles.map((handle) => ({ handle, category })));

export const PAIN_BUCKETS: readonly PainBucket[] = [
  {
    id: "models_releases",
    label: "AI models, benchmarks & real-world model behavior",
    xQueries: [
      '("Claude" OR "GPT" OR "Gemini" OR "DeepSeek") (coding OR benchmark OR latency OR pricing OR reasoning)',
      '("open weights" OR "local LLM" OR "reasoning model" OR "context window") (AI OR coding OR production)',
    ],
    hnQuery: "LLM model benchmark coding latency",
  },
  {
    id: "coding_agents",
    label: "Coding agents & AI-assisted engineering workflows",
    xQueries: [
      '("Claude Code" OR "Codex" OR "Cursor" OR "Windsurf") (workflow OR prompt OR skill OR agents)',
      '("coding agent" OR "vibe coding" OR "AGENTS.md" OR "agent skills") (codebase OR production OR review)',
    ],
    hnQuery: "Claude Code Codex Cursor coding agent workflow",
  },
  {
    id: "ai_engineering",
    label: "AI engineering craft: evals, memory, caching & tool calling",
    xQueries: [
      '("AI engineering" OR "evals" OR "prompt caching" OR "context engineering") (LLM OR agent OR production)',
      '("tool calling" OR "agent memory" OR "structured output" OR "LLM latency") (production OR lessons OR bug)',
    ],
    hnQuery: "AI engineering evals context engineering production",
  },
  {
    id: "backend_craft",
    label: "TypeScript, Node/Bun, SQLite/Postgres & backend simplicity",
    xQueries: [
      '("TypeScript" OR "Bun" OR "Node.js" OR "Hono") (performance OR backend OR architecture OR simple)',
      '("SQLite" OR "Postgres" OR "Fly.io" OR "Cloudflare") (production OR latency OR scale OR simple)',
    ],
    hnQuery: "TypeScript Postgres SQLite backend simplicity",
  },
  {
    id: "oss_shipping",
    label: "Open source, DevTools DX, shipping & engineering culture",
    xQueries: [
      '("open source" OR "devtools" OR "CLI" OR "DX") (shipping OR docs OR developer OR launch)',
      '("AI startup" OR "developer tools" OR "side project") (users OR growth OR lessons OR pricing)',
    ],
    hnQuery: "open source developer tools DX lessons",
  },
  {
    id: "agents_architecture",
    label: "Agent runtimes, MCP, sandboxes & durable execution",
    xQueries: [
      '("MCP" OR "agent sandbox" OR "background agent" OR "always-on agent") (production OR cost OR auth OR tools)',
      '("AI agents" OR "agent runtime" OR "human in the loop") (durable OR crash OR retry OR state OR LangGraph)',
    ],
    hnQuery: "AI agent runtime MCP sandbox durable execution",
  },
];

export interface RadarBatchPlan {
  readonly sinceDate: string;
  readonly watchlistHandles: readonly string[];
  readonly watchlistBatchQueries: readonly string[];
  readonly buckets: readonly {
    readonly id: PainBucketId;
    readonly label: string;
    readonly xQueries: readonly string[];
    readonly hnQuery: string;
  }[];
  readonly nextWatchlistCursor: number;
  readonly nextBucketCursor: number;
}

function isoDateDaysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function matchCategory(focus: string): WatchlistCategory | undefined {
  const f = focus.toLowerCase();
  if (f.includes("founder")) return "devtools_founders";
  if (f.includes("builder") || f.includes("research")) return "ai_builders";
  if (f.includes("mcp") || f.includes("ide") || f.includes("cursor")) return "mcp_applied_ai";
  if (f.includes("ts") || f.includes("web") || f.includes("infra") || f.includes("db")) return "ts_web_infra";
  if (f.includes("agent") || f.includes("framework") || f.includes("sandbox")) return "agent_frameworks";
  return undefined;
}

function matchBucket(focus: string): PainBucket | undefined {
  const f = focus.toLowerCase();
  if (f.includes("model") || f.includes("claude") || f.includes("gpt") || f.includes("gemini") || f.includes("deepseek")) {
    return PAIN_BUCKETS.find((b) => b.id === "models_releases");
  }
  if (f.includes("code") || f.includes("cursor") || f.includes("codex") || f.includes("vibe") || f.includes("skill")) {
    return PAIN_BUCKETS.find((b) => b.id === "coding_agents");
  }
  if (f.includes("eval") || f.includes("memory") || f.includes("cache") || f.includes("context") || f.includes("ai")) {
    return PAIN_BUCKETS.find((b) => b.id === "ai_engineering");
  }
  if (f.includes("ts") || f.includes("backend") || f.includes("sql") || f.includes("postgres") || f.includes("bun") || f.includes("hono")) {
    return PAIN_BUCKETS.find((b) => b.id === "backend_craft");
  }
  if (f.includes("oss") || f.includes("open") || f.includes("dx") || f.includes("ship") || f.includes("devtool")) {
    return PAIN_BUCKETS.find((b) => b.id === "oss_shipping");
  }
  if (f.includes("mcp") || f.includes("hitl") || f.includes("sandbox") || f.includes("durab") || f.includes("agent") || f.includes("runtime")) {
    return PAIN_BUCKETS.find((b) => b.id === "agents_architecture");
  }
  return undefined;
}

export function buildRadarBatchPlan(options: {
  readonly watchlistCursor: number;
  readonly bucketCursor: number;
  readonly batchSize?: number | undefined;
  readonly focus?: string | undefined;
  readonly lookbackDays?: number | undefined;
}): RadarBatchPlan {
  const lookbackDays = options.lookbackDays ?? 2;
  const sinceDate = isoDateDaysAgo(lookbackDays);
  const batchSize = Math.min(32, Math.max(8, options.batchSize ?? 24));
  const focus = options.focus?.trim();

  const category = focus ? matchCategory(focus) : undefined;
  const pool = category ? WATCHLIST_BY_CATEGORY[category] : WATCHLIST.map((w) => w.handle);
  const start = ((options.watchlistCursor % pool.length) + pool.length) % pool.length;

  const picked: string[] = [];
  const take = Math.min(batchSize, pool.length);
  for (let i = 0; i < take; i += 1) {
    picked.push(pool[(start + i) % pool.length]!);
  }

  // Group 8 handles per X search query so 24 accounts take only 3 Duang calls.
  const watchlistBatchQueries = chunk(picked, 8).map(
    (group) => `(${group.map((h) => `from:${h}`).join(" OR ")}) since:${sinceDate} -filter:replies`,
  );

  const focusedBucket = focus ? matchBucket(focus) : undefined;
  const bStart = ((options.bucketCursor % PAIN_BUCKETS.length) + PAIN_BUCKETS.length) % PAIN_BUCKETS.length;
  const selectedBuckets = focusedBucket
    ? [focusedBucket, PAIN_BUCKETS[(bStart + 1) % PAIN_BUCKETS.length]!]
    : [PAIN_BUCKETS[bStart]!, PAIN_BUCKETS[(bStart + 1) % PAIN_BUCKETS.length]!];

  const buckets = selectedBuckets.map((b) => ({
    id: b.id,
    label: b.label,
    xQueries: b.xQueries.map((q) => `${q} since:${sinceDate} -filter:replies lang:en`),
    hnQuery: b.hnQuery,
  }));

  return {
    sinceDate,
    watchlistHandles: picked,
    watchlistBatchQueries,
    buckets,
    nextWatchlistCursor: category ? options.watchlistCursor : (start + take) % WATCHLIST.length,
    nextBucketCursor: (bStart + 2) % PAIN_BUCKETS.length,
  };
}
