# Multi-Tenant Embedded SaaS Copilot (Hono + Web UI + Shared PostgreSQL)

A runnable B2B SaaS copilot embedded directly inside a Hono backend—complete with an interactive zero-build Web UI so you can **feel** resumable SSE streaming (`?after=`), multi-tenant isolation, and `$0`-idle role-verified approvals (`verifyApproval`) in 60 seconds.

## What you can test in the browser

1. **Multi-tenant isolation:** Switch between `acme`, `globex`, and `initech` in the sidebar—each tenant gets its own isolated `openAgent()` instance and session history over one shared `openPostgresDatabase()` pool (or per-tenant SQLite locally).
2. **Survive page refreshes & server restarts:** Send a prompt, press **F5** mid-stream (or restart `node server.ts`), and watch the UI reconnect via `?after=<entryId>` without losing messages or parked approval cards.
3. **Live `verifyApproval` role enforcement:** Click **"Upgrade to Enterprise (25 seats · HITL)"**, switch your sidebar role to **Member** and click **Approve** → rejected with `403` without consuming the approval. Flip to **Workspace Admin** and click **Approve** → resumes and completes the upgrade.
4. **Protocol-ready backend:** Exposes `/api/chat` (`@fastagent-sh/client/ui-stream` for `@ai-sdk/react` `useChat()`), `/api/ag-ui` (`@fastagent-sh/client/ag-ui`), and `/api/sessions/:sessionId/events?after=<entryId>`.

## Run in 60 seconds

1. Install dependencies and compile the embedded agent package:
   ```bash
   cd examples/saas-copilot
   npm install
   npm --prefix agent install
   npm run build:agent
   ```
2. Authenticate and start the Hono server (uses local SQLite by default; add `FASTAGENT_DATABASE_URL=postgres://...` to test shared PostgreSQL):
   ```bash
   # Option A — Sign in with your OpenAI / ChatGPT account (no API key needed):
   npx fastagent login openai-codex --method account -g
   FASTAGENT_AUTH_FILE=~/.fastagent/auth.json FASTAGENT_MODEL=openai-codex/gpt-6-luna npm start

   # Option B — Or pass a provider API key directly (OpenAI, Anthropic, Gemini, or DeepSeek):
   OPENAI_API_KEY=sk-... FASTAGENT_MODEL=openai/gpt-6-luna npm start
   ```
3. Open `http://127.0.0.1:3000` in your browser.

## API smoke commands (optional)

```bash
SESSION=$(curl -s -X POST http://127.0.0.1:3000/api/sessions \
  -H "x-tenant-id: acme" | jq -r .id)

curl -s -X POST "http://127.0.0.1:3000/api/sessions/$SESSION/messages" \
  -H "x-tenant-id: acme" \
  -H "Content-Type: application/json" \
  -d '{"content": "Summarize my workspace usage and plan limits", "wait": 60}' | jq .answer.text

# Approve a parked billing upgrade with an admin role header:
curl -s -X POST "http://127.0.0.1:3000/api/sessions/$SESSION/interrupts/$INTERRUPT_ID" \
  -H "x-tenant-id: acme" \
  -H "x-user-role: workspace-admin" \
  -H "Content-Type: application/json" \
  -d '{"resolution": {"action": "approve"}, "wait": 60}' | jq .status
```
