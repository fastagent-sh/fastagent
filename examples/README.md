# FastAgent Examples

Four production-grade examples demonstrating FastAgent's core capabilities: zero-invasion Node/Bun backend embedding, `$0`-idle HITL pauses (`requiresApproval` & `verifyApproval`), `codemode` read-only tool batching, `SandboxProvider` isolation, and zero-Node-dep `useChat()` / `AG-UI 1.0` protocol adapters (requires Node ≥ 22.22 or Bun ≥ 1.4.4).

| Example | Use case | Key FastAgent features |
| --- | --- | --- |
| [`saas-copilot`](./saas-copilot/) | Multi-tenant B2B SaaS copilot embedded in a Hono backend | `openAgent()`, `openPostgresDatabase()` shared pool, `verifyApproval`, `uiMessageStreamHandler` (`useChat`), `agUiHandler` (`AG-UI 1.0`), resumable SSE |
| [`incident-triage-agent`](./incident-triage-agent/) | Scale-to-zero AI SRE for alert triage & gated rollbacks | `POST /v1/invoke` (`whenBusy: "steer"`), `codemode` diagnostic fan-out, `$0`-idle `requiresApproval` rollback gate, Fly.io scale-to-zero |
| [`github-repo-agent`](./github-repo-agent/) | Self-hosted GitHub repo teammate (`@fastagent` threads, PR review, CI diagnosis, stale-issue sweep) | `read-only` OS sandbox, `codemode`, real GitHub REST tools (`needs()`), `$0`-idle `requiresApproval` (`repo-maintainer`), per-thread `conversation` & `whenBusy: "steer"` |
| [`deep-research-agent`](./deep-research-agent/) | Long-running technical research & scheduled daily brief | `codemode` multi-source fan-out & filtering, `/daily-brief` prompt template, durable crash recovery, external Cron `POST /v1/invoke` |
