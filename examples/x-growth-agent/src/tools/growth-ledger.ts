import { defineTool } from "@fastagent-sh/fastagent";
import { assertTweetId } from "../duang.ts";
import { advanceRadarCursors, markTweetsSeen, readGrowthLedger } from "../ledger.ts";
import { WATCHLIST, buildRadarBatchPlan } from "../watchlist.ts";

export default defineTool({
  name: "x_growth_ledger",
  description:
    'Durable growth ledger & rotating 100-account radar planner (.growth/ledger.json). Use action "plan_radar" at the start of every radar sweep to get the next rotating slice of 24 accounts (as 3 grouped X search queries) + 2 fresh 48h pain-point buckets + seenTweetIds, "read" to inspect history, or "mark_seen" to record surfaced tweet IDs.',
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["plan_radar", "read", "mark_seen"],
        description:
          '"plan_radar" rotates through the 100-account watchlist and 6 pain-point buckets with 48h `since:` filters; "read" returns ledger state; "mark_seen" records surfaced tweet IDs.',
      },
      focus: {
        type: "string",
        description:
          'Optional topic/category focus for "plan_radar" (e.g. "mcp", "hitl", "sandbox", "ts", "saas", "founders", "builders").',
      },
      batchSize: {
        type: "integer",
        minimum: 8,
        maximum: 32,
        description: 'Number of accounts to rotate per "plan_radar" sweep (8-32, default 24).',
      },
      tweetIds: {
        type: "array",
        items: { type: "string" },
        description: 'Numeric tweet IDs to record when action is "mark_seen".',
      },
    },
    required: ["action"],
    additionalProperties: false,
  } as const,
  async execute({ action, focus, batchSize, tweetIds }) {
    if (action === "read") {
      return JSON.stringify({ ...readGrowthLedger(), totalWatchlistAccounts: WATCHLIST.length });
    }
    if (action === "plan_radar") {
      const current = readGrowthLedger();
      const plan = buildRadarBatchPlan({
        watchlistCursor: current.watchlistCursor,
        bucketCursor: current.bucketCursor,
        batchSize,
        focus,
      });
      advanceRadarCursors(plan.nextWatchlistCursor, plan.nextBucketCursor);
      return JSON.stringify({
        totalWatchlistAccounts: WATCHLIST.length,
        sinceDate: plan.sinceDate,
        watchlistHandles: plan.watchlistHandles,
        watchlistBatchQueries: plan.watchlistBatchQueries,
        buckets: plan.buckets,
        seenTweetIds: current.seenTweetIds,
        repliedTweetIds: current.repliedTweetIds,
      });
    }
    const ids = (tweetIds ?? []).map((id) => assertTweetId(id));
    if (ids.length === 0) {
      throw new Error('tweetIds must contain at least one numeric tweet ID when action is "mark_seen"');
    }
    const updated = markTweetsSeen(ids);
    return JSON.stringify({
      ok: true,
      added: ids.length,
      totalSeen: updated.seenTweetIds.length,
      updatedAt: updated.updatedAt,
    });
  },
});
