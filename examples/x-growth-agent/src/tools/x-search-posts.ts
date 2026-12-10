import { defineTool, needs } from "@fastagent-sh/fastagent";
import {
  DUANG_READ_SECRETS,
  callDuang,
  formatDuangError,
  resolveDuangConfig,
} from "../duang.ts";

export default needs(DUANG_READ_SECRETS, (secrets) =>
  defineTool({
    name: "x_search_posts",
    description:
      "Search live X (Twitter) posts via Duang (x.tweets.search). Supports X search syntax such as @fastagent_sh, from:handle, \"exact phrase\", and -filter:replies.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          minLength: 1,
          description: 'X search query, e.g. "@fastagent_sh OR fastagent.sh" or "\\"AI agent\\" TypeScript -filter:replies"',
        },
        sort: {
          type: "string",
          enum: ["latest", "top"],
          description: 'Sort order: "latest" (default) or "top"',
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          description: "Maximum tweets to return (1-20, default 10)",
        },
      },
      required: ["query"],
      additionalProperties: false,
    } as const,
    async execute({ query, sort = "latest", limit = 10 }) {
      const config = resolveDuangConfig(secrets);
      const res = await callDuang(
        config,
        {
          capability: "x.tweets.search",
          input: { query: query.trim(), sort, limit },
          max_cost_usd: config.maxCostUsd,
        },
        AbortSignal.timeout(35_000),
      );
      if (res.state === "no_result") {
        return JSON.stringify({
          query,
          sort,
          tweets: [],
          callId: res.call_id,
          chargedUsd: res.cost?.charged_usd ?? "0",
        });
      }
      if (res.state !== "succeeded") {
        throw new Error(formatDuangError("x.tweets.search", res));
      }
      const output = (res.output ?? {}) as { tweets?: readonly unknown[] };
      return JSON.stringify({
        query,
        sort,
        count: output.tweets?.length ?? 0,
        tweets: output.tweets ?? [],
        callId: res.call_id,
        chargedUsd: res.cost?.charged_usd,
      });
    },
  }),
);
