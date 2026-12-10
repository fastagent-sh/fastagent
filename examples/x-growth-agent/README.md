# 24/7 X (Twitter) Growth Agent (FastAgent + Duang)

An always-on X growth and developer-relations teammate that wakes on a cloud schedule to monitor live X mentions, industry keywords, and peer accounts via [Duang](https://duang.ai)—then pauses at `$0` idle for `growth-editor` approval before publishing a single post or reply.

## Why FastAgent + Duang

- **No `$100–$200/mo` X API Basic tier to read X:** Uses Duang's normalized X data APIs (`x.tweets.search`, `x.user.profile`, `x.user.tweets`, `x.tweet.get`, `x.tweet.replies`) plus `web.search`, billed pay-per-call from `$0.000015/call` (new Duang teams include **$1 free starter credit**, zero monthly floor, `$0` on upstream failures).
- **Mechanical read/write split:** Read-only tools run freely in parallel inside a single QuickJS-WASM `codemode` turn (`codingTools: false`), while `x_publish_post` is kept outside scripts and gated by `requiresApproval` (`requiredRole: "growth-editor"`) plus deterministic `idempotency_key` deduplication so retries can never double-post.
- **Zero raw X credentials on your agent host:** Publishing dispatches through Duang's `$0` encrypted team vault (Postiz `api.postiz.com/public/v1/posts` or X OAuth `api.x.com/2/tweets`). If an account is not connected yet, Duang returns a one-click connect URL verbatim.

## Tools, skills, and slash prompts

- **Read tools (unapproved, `codemode`-batchable):** `x_search_posts`, `x_get_user_posts`, `x_get_thread`, `web_search`
- **Write tool (`requiresApproval`, `growth-editor`):** `x_publish_post` (standalone post, scheduled post via Postiz, reply or quote-post via X OAuth)
- **Skills:** `brand-voice`, `mention-triage`, `trend-radar`
- **Slash prompts:** `/daily-radar`, `/reply-triage`, `/draft-post`

## Run locally in 60 seconds

1. Install dependencies and sign in to a model provider (or export `OPENAI_API_KEY` / `ANTHROPIC_API_KEY`):
   ```bash
   cd examples/x-growth-agent
   npm install
   npx fastagent login openai-codex --method account -g
   ```
2. Create a Duang team key at `https://duang.ai` (new teams start with $1 free credit) and add it to `.env`:
   ```bash
   cat > .env <<'EOF'
   DUANG_API_KEY=your_duang_team_key
   # Optional: publish & schedule via Duang's Postiz app vault
   # POSTIZ_INTEGRATION_ID=your_postiz_x_integration_id
   # Optional: cap per-call Duang spend (defaults to 0.05 USD)
   # DUANG_MAX_COST_USD=0.05
   EOF
   ```
3. Run a real live radar sweep against any public X handle:
   ```bash
   FASTAGENT_MODEL=openai-codex/gpt-6-luna npx fastagent invoke "/daily-radar @fastagent_sh | topics: durable AI agents, TypeScript MCP"
   ```
4. Test the `$0`-idle publishing approval gate (nothing posts until you approve):
   ```bash
   FASTAGENT_MODEL=openai-codex/gpt-6-luna npx fastagent invoke "/draft-post Summarize why always-on agents should sleep between turns based on https://github.com/fastagent-sh/fastagent"
   ```
   FastAgent pauses with `status: awaiting_approval` showing the exact draft text and interrupt ID. Review it, then approve or deny:
   ```bash
   npx fastagent interrupt list
   npx fastagent interrupt deny --session <sessionId> <interruptId> --reason "Tweak opening hook first"
   # Or approve to publish immediately:
   # npx fastagent interrupt approve --session <sessionId> <interruptId>
   ```

## Deploy as a 24/7 cloud cron agent

1. Build and run the HTTP service with an Agent API key (or generate a `Dockerfile` with `npx fastagent deploy init docker`):
   ```bash
   FASTAGENT_API_KEY=change-me FASTAGENT_MODEL=openai-codex/gpt-6-luna npm start
   ```
2. Trigger scheduled sweeps from GitHub Actions cron, Render Cron, or Fly.io with deterministic daily `conversation` and `idempotencyKey` deduplication:
   ```bash
   FASTAGENT_URL=http://127.0.0.1:4310 FASTAGENT_KEY=change-me X_HANDLE=fastagent_sh X_TOPICS="durable AI agents, TypeScript MCP" node cron-trigger.ts
   ```
   Set `X_QUEUE_DRAFT=1` when you want each scheduled sweep to queue one draft in `awaiting_approval` so your editor wakes up to a single approve/deny link.
