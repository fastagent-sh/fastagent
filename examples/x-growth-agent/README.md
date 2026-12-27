# 24/7 X (Twitter) Growth Agent (FastAgent + Duang + Fly.io + Slack)

An always-on X growth and developer-relations teammate designed to grow early-stage technical accounts (0 → 1,000+ followers) through real engineering substance—powered by [Duang](https://duang.ai), scale-to-zero Fly.io hosting, Slack Webhook notifications, and `$0`-idle human approvals.

## How the growth loop works

1. **Wake every 3 hours on a cloud schedule (`workflow.x-growth-cron.yml` + `cron-trigger.ts`):** Wakes your sleeping Fly.io deployment via `POST /v1/invoke` with a deterministic slot `idempotencyKey`.
2. **Single-turn `codemode` radar across 100 curated accounts, 6 pain-point buckets & 4 live sources:**
   - **100-account rotating Watchlist + 6 pain-point X search buckets (`x_growth_ledger` `plan_radar`)** grouped into 3 batched `from:` queries (24 fresh accounts per sweep, auto-stamped with 48h `since:` filters, covering all 100 accounts every 4 sweeps via Duang at `~$0.015`/sweep).
   - **Hacker News** (`hn_search`, **$0 free** on Duang) + **Web grounding** (`web_search`).
   - **Real shipped code** (`github_recent_ships`) from your public GitHub repo (`fastagent-sh/fastagent`) for Bug-Story & Before/After Build-in-Public posts.
   - **Direct 1-click X compose links (`x_compose_link`)** and durable deduplication ledger (`.growth/ledger.json` on Fly.io `/data`) so every `/daily-radar` item opens X pre-filled in one click at `$0` X API fees.
3. **Park the #1 draft at `$0` idle & ping Slack with a 1-click X intent link:** Calls `x_publish_post` (mechanically gated by `requiresApproval`, `requiredRole: "growth-editor"`). `cron-trigger.ts` posts the exact draft, parent tweet URL, a pre-filled **`https://x.com/intent/tweet`** link (click once to post in X with **`$0` X API fees**), and copy-pasteable **Approve**, **Edit wording**, and **Skip** CLI commands to your `SLACK_WEBHOOK_URL`, while Fly.io suspends back to `$0` idle.
4. **Zero-fee manual ledger (default) or optional Duang auto-publish:**
   - **Default (`X_PUBLISH_TARGET=manual` — `$0` X API fees):** Click the Slack link to post/reply directly in X, then run `fastagent interrupt approve` to mark the thread replied in `.growth/ledger.json`.
   - **Optional auto-publish (`POSTIZ_INTEGRATION_ID` or `X_PUBLISH_TARGET=x`):** Dispatches directly via Duang's encrypted team vault (`api.postiz.com/public/v1/posts` or `api.x.com/2/tweets`) with deterministic `idempotency_key` deduplication.

## Tools, skills, and slash prompts

- **Read and link tools (available to Pi `codemode`):** `x_search_posts`, `x_get_user_posts`, `x_get_thread`, `hn_search`, `web_search`, `github_recent_ships`, `x_compose_link`
- **Direct ledger access:** `x_growth_ledger`
- **Write tool (`requiresApproval`, `growth-editor`):** `x_publish_post`
- **Skills:** `fastagent-positioning`, `brand-voice`, `mention-triage`, `trend-radar`
- **Slash prompts:** `/radar` (100-account AI community radar), `/reply` (3 thread-aware reply options for any X URL), `/ship` (Build-in-Public & Changelog storyteller from GitHub PRs), `/post` (3 standalone post angles from any rough idea), `/audit` (weekly performance review)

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
   # Optional: cap per-call Duang spend (defaults to 0.05 USD)
   # DUANG_MAX_COST_USD=0.05
   # Optional: switch from default $0-fee manual Slack intent workflow to auto-publishing via Duang:
   # POSTIZ_INTEGRATION_ID=your_postiz_x_integration_id
   # X_PUBLISH_TARGET=x
   EOF
   ```
3. Run a live community radar sweep against any public X handle:
   ```bash
   FASTAGENT_MODEL=openai-codex/gpt-6-luna npx fastagent invoke \
     "/radar handle=@fastagent_sh | github=fastagent-sh/fastagent"
   ```
4. Turn your latest merged GitHub PRs into Build-in-Public / Changelog posts (or test `/post` & `/reply`):
   ```bash
   FASTAGENT_MODEL=openai-codex/gpt-6-luna npx fastagent invoke "/ship"
   ```
   When you enable an automated publishing vault (`POSTIZ_INTEGRATION_ID` or `X_PUBLISH_TARGET=x`) and ask the agent to publish, FastAgent pauses with `status: awaiting_approval` until you resolve it:
   ```bash
   npx fastagent interrupt list
   npx fastagent interrupt deny --session <sessionId> <interruptId> --reason "Tweak opening hook first"
   # Or approve to publish via Duang vault:
   # npx fastagent interrupt approve --session <sessionId> <interruptId>
   ```

## Adapt for your own X account

This example ships pre-configured with `@fastagent_sh` as a live dogfooding reference. To run it for your own product or team, customize just 3 files (plus `X_HANDLE` / `GITHUB_REPO` env vars):
- `SYSTEM.md` & `skills/fastagent-positioning/SKILL.md` — your handle, audience, and product voice.
- `src/watchlist.ts` — swap in your niche's 100 developer/community accounts and 6 topic buckets.
- `slack-manifest.yaml` — replace `<your-app>.fly.dev` with your deployed host URL (or run `npm run start:slack` locally).

## Deploy to Fly.io (scale-to-zero + Slack notifications)

1. Generate the Fly.io `Dockerfile` and scale-to-zero `fly.toml` (`/data` persistent volume, `/health` check, auto-suspend):
   ```bash
   npx fastagent deploy init fly
   npx fastagent deploy check --json
   ```
2. Create the Fly app (single machine `--ha=false` so only one writer mounts `/data`), set secrets, and deploy (note: **zero X API keys** live on Fly.io—your X account stays in Duang's encrypted vault):
   ```bash
   fly launch --copy-config --ha=false --no-deploy
   fly secrets set \
     FASTAGENT_API_KEY="$(openssl rand -hex 24)" \
     FASTAGENT_MODEL="openai/gpt-6-luna" \
     OPENAI_API_KEY="sk-..." \
     DUANG_API_KEY="your_duang_team_key"
   fly deploy --ha=false
   ```
3. **Connect the bidirectional Slack Bot (`slack-bridge.ts` + `slack-manifest.yaml`, optional):**
   - To run `@x-growth` interactively in Slack (`/radar`, `/reply`, `/ship`, `/post`, `/audit`, DMs, and `@mention` threads with native `[View Thread]` / `[Reply on X]` / `[Post on X]` buttons), set the container `CMD` in your generated `Dockerfile` to `CMD ["node", "slack-bridge.ts"]`.
   - Create a Slack App at `https://api.slack.com/apps` using **From a manifest** with `slack-manifest.yaml` (replacing `<your-app>.fly.dev` with your Fly URL), install it to your workspace, and set the Slack secrets on Fly.io:
     ```bash
     fly secrets set \
       SLACK_BOT_TOKEN="xoxb-..." \
       SLACK_SIGNING_SECRET="..."
     ```
4. **Or trigger scheduled sweeps via Cron + Slack Incoming Webhook (`workflow.x-growth-cron.yml`):**
   ```bash
   FASTAGENT_URL="https://<your-app>.fly.dev" \
   FASTAGENT_KEY="<your-FASTAGENT_API_KEY>" \
   SLACK_WEBHOOK_URL="https://hooks.slack.com/services/..." \
   X_HANDLE="fastagent_sh" \
   node cron-trigger.ts
   ```
