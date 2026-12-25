import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  // Run `fastagent models` to pick a model, or pass `--model provider/modelId`.
  // model: "anthropic/claude-sonnet-4-6",
  // Read-only OS sandbox by default (switch to "e2b" or "modal" for isolated write/test runs in cloud MicroVMs).
  sandbox: "read-only",
  codingTools: ["read", "bash"],
  // Batch read-only GitHub API lookups in one turn while keeping mutating approval-gated tools outside codemode.
  piCodemode: [
    "github_get_ci_failures",
    "github_get_thread",
    "github_list_stale_issues",
  ],
  starters: [
    "/review-pr fastagent-sh/fastagent#1299",
    "/diagnose-ci fastagent-sh/fastagent main",
    "/sweep-stale fastagent-sh/fastagent",
  ],
});
