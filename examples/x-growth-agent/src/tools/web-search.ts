import { defineTool, needs } from "@fastagent-sh/fastagent";
import {
  DUANG_READ_SECRETS,
  callDuang,
  formatDuangError,
  resolveDuangConfig,
} from "../duang.ts";

export default needs(DUANG_READ_SECRETS, (secrets) =>
  defineTool({
    name: "web_search",
    description:
      "Search the live web via Duang (web.search) to verify documentation, release notes, benchmarks, or news URLs before citing them in X drafts.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          minLength: 1,
          description: "Search query, e.g. \"fastagent.sh always-on agents benchmark\"",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 10,
          description: "Number of search results to return (1-10, default 5)",
        },
      },
      required: ["query"],
      additionalProperties: false,
    } as const,
    async execute({ query, limit = 5 }) {
      const config = resolveDuangConfig(secrets);
      const res = await callDuang(
        config,
        {
          capability: "web.search",
          input: { query: query.trim(), limit },
          max_cost_usd: config.maxCostUsd,
        },
        AbortSignal.timeout(35_000),
      );
      if (res.state === "no_result") {
        return JSON.stringify({ query, results: [], callId: res.call_id, chargedUsd: res.cost?.charged_usd ?? "0" });
      }
      if (res.state !== "succeeded") {
        throw new Error(formatDuangError("web.search", res));
      }
      return JSON.stringify({
        query,
        output: res.output,
        callId: res.call_id,
        chargedUsd: res.cost?.charged_usd,
      });
    },
  }),
);
