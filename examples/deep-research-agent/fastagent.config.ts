import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  // Run `fastagent models` to pick a model, or pass `--model provider/modelId`.
  // model: "anthropic/claude-sonnet-4-6",
  // Allow reading and writing Markdown reports inside the instance workspace (without bash),
  // and enable QuickJS-WASM `codemode` so multi-source HN + GitHub queries fan out and filter in one turn.
  codingTools: ["read", "write"],
  codemode: true,
  starters: [
    "/daily-brief",
    "Compare recent releases and Hacker News sentiment around MCP and AI agent runtimes",
  ],
});
