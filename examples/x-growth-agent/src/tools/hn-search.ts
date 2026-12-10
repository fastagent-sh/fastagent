import { defineTool, needs } from "@fastagent-sh/fastagent";
import { DUANG_READ_SECRETS, callDuang, formatDuangError, resolveDuangConfig } from "../duang.ts";

export default needs(DUANG_READ_SECRETS, (secrets) =>
  defineTool({
    name: "hn_search",
    description:
      "Search Hacker News stories via Duang (hackernews.stories.search, $0 free) to spot trending developer discussions worth cross-posting or commenting on X.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          minLength: 1,
          description: 'Search query, e.g. "AI agent runtime" or "durable execution TypeScript"',
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          description: "Maximum stories to return (1-20, default 8)",
        },
      },
      required: ["query"],
      additionalProperties: false,
    } as const,
    async execute({ query, limit = 8 }) {
      const config = resolveDuangConfig(secrets);
      const res = await callDuang(
        config,
        {
          capability: "hackernews.stories.search",
          input: { query: query.trim(), limit },
          max_cost_usd: config.maxCostUsd,
        },
        AbortSignal.timeout(30_000),
      );
      if (res.state === "no_result") {
        return JSON.stringify({ query, stories: [], callId: res.call_id, chargedUsd: res.cost?.charged_usd ?? "0" });
      }
      if (res.state !== "succeeded") {
        throw new Error(formatDuangError("hackernews.stories.search", res));
      }
      return JSON.stringify({
        query,
        output: res.output,
        callId: res.call_id,
        chargedUsd: res.cost?.charged_usd ?? "0",
      });
    },
  }),
);
