import { defineTool } from "@fastagent-sh/fastagent";
import { assertTweetId } from "../duang.ts";
import { markTweetsSeen, readGrowthLedger } from "../ledger.ts";

export default defineTool({
  name: "x_growth_ledger",
  description:
    "Read or update the durable growth ledger (.growth/ledger.json) tracking already-seen tweet IDs, replied tweet IDs, and published posts so scheduled sweeps never repeat the same recommendations.",
  parameters: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["read", "mark_seen"],
        description: '"read" returns seen/replied tweet IDs and recent published posts; "mark_seen" records surfaced tweet IDs.',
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
  async execute({ action, tweetIds }) {
    if (action === "read") {
      return JSON.stringify(readGrowthLedger());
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
