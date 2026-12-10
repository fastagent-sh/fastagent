# FastAgent Examples

Production-grade examples demonstrating FastAgent's core capabilities: zero-invasion Node/Bun backend embedding, interactive Web UI with resumable SSE, `$0`-idle HITL pauses (`requiresApproval` & `verifyApproval`), `codemode` read-only tool batching, `read-only` OS sandboxing, and zero-Node-dep `useChat()` / `AG-UI 1.0` protocol adapters (requires Node ≥ 22.22 or Bun ≥ 1.4.4).

| Example | Use case | Key FastAgent features |
| --- | --- | --- |
| [`saas-copilot`](./saas-copilot/) | Multi-tenant B2B SaaS copilot embedded in a Hono backend with zero-build Web UI | `openAgent()`, `openPostgresDatabase()` shared pool, `verifyApproval`, `uiMessageStreamHandler` (`useChat`), `agUiHandler` (`AG-UI 1.0`), resumable SSE (`?after=`) |
| [`github-repo-agent`](./github-repo-agent/) | Self-hosted GitHub repo teammate (`@fastagent` threads, PR review, CI diagnosis, stale-issue sweep) | `read-only` OS sandbox, `codemode`, real GitHub REST tools (`needs()`), `$0`-idle `requiresApproval` (`repo-maintainer`), per-thread `conversation` & `whenBusy: "steer"` |
