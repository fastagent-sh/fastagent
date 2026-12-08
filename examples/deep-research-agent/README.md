# Deep Research & Daily Brief Agent

A long-running research agent that queries live Hacker News discussions and GitHub releases, writes cited Markdown reports to the workspace, and runs on a schedule over scale-to-zero `POST /v1/invoke`:

- **Real external data + `codemode` fan-out:** `search_hacker_news` (Algolia HN API) and `github_releases` (GitHub REST API with optional `GITHUB_TOKEN` via `needs()`) fan out concurrently and filter in one turn (`codemode: true`) before entering model context.
- **Prompt templates + skills:** Run `/daily-brief` (`prompts/daily-brief.md`) to trigger the full multi-step research workflow formatted by `skills/synthesis-report/SKILL.md`.
- **Crash-resilient & steerable:** Long research runs survive restarts and can be steered mid-run over the Agent API.

## Run locally

```bash
npm install
# Sign in once (or set a provider API key in .env — OpenAI, Anthropic, Gemini, DeepSeek) and pick a model:
npx @fastagent-sh/fastagent login
npx @fastagent-sh/fastagent invoke --model anthropic/claude-sonnet-4-6 "/daily-brief"
```

## Trigger from a cron job (scale-to-zero friendly)

```bash
# Terminal 1: serve the Agent API
FASTAGENT_API_KEY=dev-secret npm run dev

# Terminal 2: trigger today's idempotent brief
FASTAGENT_API_KEY=dev-secret node cron-trigger.ts
```

## Operate a deployed instance remotely

```bash
fastagent remote add research https://<your-host> --key '$RESEARCH_AGENT_KEY'
fastagent invoke --remote research "/daily-brief"
```
