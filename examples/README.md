# FastAgent Examples

Four production-grade examples demonstrating FastAgent's core capabilities: zero-invasion Node/Bun & PostgreSQL embedding, `$0`-idle human-in-the-loop approvals (`requiresApproval` & `verifyApproval`), QuickJS-WASM `codemode` fan-out, `SandboxProvider` confinement, and stateless `useChat()` / `AG-UI 1.0` projections (requires Node ≥ 22.22 or Bun ≥ 1.4.4).

| Example | Use case | Key FastAgent features |
| --- | --- | --- |
| [`saas-copilot`](./saas-copilot/) | Multi-tenant B2B SaaS copilot embedded in a Hono backend | `openAgent()`, `openPostgresDatabase()` shared pool, `verifyApproval`, `uiMessageStreamHandler` (`useChat`), `agUiHandler` (`AG-UI 1.0`), resumable SSE |
| [`incident-triage-agent`](./incident-triage-agent/) | Scale-to-zero AI SRE for alert triage & gated rollbacks | `POST /v1/invoke` (`whenBusy: "steer"`), QuickJS-WASM `codemode` diagnostic fan-out, `$0`-idle `requiresApproval` rollback gate, Fly.io scale-to-zero |
| [`pr-review-agent`](./pr-review-agent/) | Background PR code review triggered from GitHub Actions | `read-only` OS sandbox, `defineTool`, `needs()`, per-PR `conversation` & `Idempotency-Key` |
| [`deep-research-agent`](./deep-research-agent/) | Long-running technical research & scheduled daily brief | `codemode` multi-source fan-out & filtering, `/daily-brief` prompt template, durable crash recovery, external Cron `POST /v1/invoke` |
