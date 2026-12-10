import { defineAgent } from "@fastagent-sh/fastagent";

/**
 * 24/7 cloud X (Twitter) growth agent backed by Duang (https://duang.ai):
 * - `codingTools: false`: no local shell or filesystem access; every external read/write goes through typed tools.
 * - `codemode: true`: batches read-only Duang X & web calls in a single QuickJS-WASM turn while keeping
 *   `x_publish_post` outside scripts so every public post/reply pauses at `$0`-idle HITL approval.
 */
export default defineAgent({
  codingTools: false,
  codemode: true,
  maxSteps: 14,
  starters: [
    "/daily-radar @fastagent_sh | topics: durable AI agents, TypeScript MCP",
    "/draft-post Summarize why always-on agents should sleep between turns",
  ],
});
