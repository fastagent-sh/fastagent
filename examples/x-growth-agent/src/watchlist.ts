export type WatchlistCategory =
  | "agent_frameworks"
  | "ts_web_infra"
  | "devtools_founders"
  | "ai_builders"
  | "mcp_applied_ai";

export type PainBucketId = "frameworks" | "always_on" | "hitl_durability" | "multi_tenant" | "mcp_tools" | "hn_crossover";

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
    id: "frameworks",
    label: "Framework friction & TypeScript agents",
    xQueries: [
      '("LangGraph" OR "CrewAI" OR "Mastra") ("TypeScript" OR "production" OR "state")',
      '("AI SDK" OR "useChat" OR "AG-UI") (agent OR stream OR resume OR durable)',
    ],
    hnQuery: "TypeScript AI agent framework production",
  },
  {
    id: "always_on",
    label: "Always-on / background agents & idle sandbox cost",
    xQueries: [
      '("always-on agent" OR "background agent" OR "24/7 agent" OR "OpenClaw") (server OR VPS OR cost OR sleep OR idle)',
      '("agent sandbox" OR "MicroVM" OR "E2B" OR "Modal") (agent OR cost OR latency OR cold)',
    ],
    hnQuery: "AI agent sandbox MicroVM idle cost",
  },
  {
    id: "hitl_durability",
    label: "HITL approvals, crash recovery & idempotency",
    xQueries: [
      '("human in the loop" OR "HITL" OR "tool approval") ("AI agent" OR "agents")',
      '("AI agent" OR "coding agent") (crash OR retry OR idempotency OR durable OR checkpoint)',
    ],
    hnQuery: "durable AI agent crash recovery human in the loop",
  },
  {
    id: "multi_tenant",
    label: "Multi-tenant SaaS copilots & backend embedding",
    xQueries: [
      '("multi-tenant" OR "SaaS copilot" OR "AI copilot") (Hono OR Postgres OR SQLite OR backend)',
      '("AI agent" OR "agent runtime") ("multi-tenant" OR "per-tenant" OR "Durable Objects")',
    ],
    hnQuery: "multi-tenant AI agent backend Postgres",
  },
  {
    id: "mcp_tools",
    label: "MCP & tool calling in production",
    xQueries: [
      '("MCP" OR "Model Context Protocol") ("production" OR "context window" OR "auth" OR "bloat")',
      '("tool calling" OR "MCP server") (TypeScript OR latency OR tokens OR sandbox)',
    ],
    hnQuery: "Model Context Protocol MCP production",
  },
  {
    id: "hn_crossover",
    label: "General AI engineering & runtime architecture",
    xQueries: [
      '("agent harness" OR "agent runtime" OR "coding agent") (production OR architecture OR eval)',
      '("AI agents") ("in production" OR "lessons learned" OR "postmortem")',
    ],
    hnQuery: "AI agents in production architecture lessons",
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
  if (f.includes("mcp")) return PAIN_BUCKETS.find((b) => b.id === "mcp_tools");
  if (f.includes("hitl") || f.includes("approv") || f.includes("durab") || f.includes("crash")) {
    return PAIN_BUCKETS.find((b) => b.id === "hitl_durability");
  }
  if (f.includes("sandbox") || f.includes("idle") || f.includes("sleep") || f.includes("always") || f.includes("cost")) {
    return PAIN_BUCKETS.find((b) => b.id === "always_on");
  }
  if (f.includes("tenant") || f.includes("saas") || f.includes("copilot") || f.includes("hono")) {
    return PAIN_BUCKETS.find((b) => b.id === "multi_tenant");
  }
  if (f.includes("ts") || f.includes("langgraph") || f.includes("framework") || f.includes("sdk")) {
    return PAIN_BUCKETS.find((b) => b.id === "frameworks");
  }
  if (f.includes("hn") || f.includes("runtime") || f.includes("harness")) {
    return PAIN_BUCKETS.find((b) => b.id === "hn_crossover");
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
