# Scale-to-Zero AI SRE Incident Triage Agent

An on-call triage agent built for webhook-driven alerting (Sentry, Datadog, PagerDuty) on scale-to-zero infrastructure:

- **Alert-storm safe:** `webhook-trigger.ts` calls `POST /v1/invoke` with `conversation: "incident:<id>"`, `idempotencyKey: "<alert-event-id>"`, and `whenBusy: "steer"` so duplicate webhooks never re-run and follow-up signals steer an active investigation.
- **Single-turn `codemode` diagnostics + `$0`-idle HITL approval:** Read-only probes (`probe_endpoint`, `recent_commits`) batch concurrently in one turn (`codemode: true`), while `rollback_service` uses `requiresApproval` to park durably at `$0` idle compute until an on-call engineer approves via `fastagent interrupt approve` or `AG-UI 1.0`.
- **Hardened against untrusted alert payloads:** `codingTools: false` disables built-in shell/file access.

## Run locally

```bash
npm install
# Sign in once (or set a provider API key in .env — OpenAI, Anthropic, Gemini, DeepSeek) and pick a model:
npx @fastagent-sh/fastagent login
FASTAGENT_API_KEY=dev-secret FASTAGENT_MODEL=anthropic/claude-sonnet-4-6 npm run dev
```

In a second terminal, simulate an incoming alert webhook:

```bash
FASTAGENT_API_KEY=dev-secret node webhook-trigger.ts
```

## Deploy with OpenTelemetry traces

```bash
npx @fastagent-sh/fastagent deploy init fly
npx @fastagent-sh/fastagent deploy check
```

Set `OTEL_EXPORTER_OTLP_ENDPOINT` on the host to export tool latency, token usage, and GenAI spans without capturing sensitive log payloads.
