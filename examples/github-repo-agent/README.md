# GitHub Repository Agent

A self-hosted, multi-model GitHub repository agent inspired by [`cv/pi-action`](https://github.com/cv/pi-action), `claude-code-action`, and `clawsweeper`—built on FastAgent's durable threads, read-only sandboxing, and `$0`-idle maintainer approval gates.

Works out of the box against **any real public GitHub repository** (zero mocked APIs; add `GITHUB_TOKEN` for private repos, CI job logs, and approval-gated writes).

## What it does

- **`@fastagent` thread assistant on Issues & PRs:** One durable `conversation` per issue/PR (`gh-<owner>-<repo>-<number>`). Follow-up comments continue the same thread; mid-run comments steer active work (`whenBusy: "steer"`); duplicate webhook deliveries deduplicate via `Idempotency-Key`.
- **Automated PR code review (`/review-pr`):** Fetches PR metadata, unified diff, and existing review discussion (`github_get_thread`) and runs read-only checks inside `sandbox: "read-only"`.
- **CI failure diagnosis (`/diagnose-ci`):** Pulls failing GitHub Check Runs and workflow job logs (`github_get_ci_failures`) to pinpoint the exact failing test, stack trace, and minimal fix.
- **Conservative stale-issue & PR sweep (`/sweep-stale`):** Scans least-recently-updated open issues/PRs (`github_list_stale_issues`) and drafts a conservative triage list—never blindly closing active work.
- **Zero-secret-leak & maintainer-gated writes:** `GITHUB_TOKEN` stays in the trusted host runtime via `needs()` and never enters the sandbox. Mutating tools (`github_post_comment`, `github_triage_issue`) pause at `$0` compute (`requiresApproval`, `requiredRole: "repo-maintainer"`) so prompt injection in an external PR cannot abuse repository write permissions.

## Run against a real repo in 60 seconds

```bash
npm install
npx @fastagent-sh/fastagent info

# Sign in once (or set ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY / DEEPSEEK_API_KEY in .env)
npx @fastagent-sh/fastagent login

# 1. Review any real public pull request (no GITHUB_TOKEN required for public repos)
npx @fastagent-sh/fastagent invoke "/review-pr fastagent-sh/fastagent#1299"

# 2. Diagnose failing CI checks on a branch or PR head SHA
npx @fastagent-sh/fastagent invoke "/diagnose-ci fastagent-sh/fastagent main"

# 3. Run a conservative stale-issue sweep
npx @fastagent-sh/fastagent invoke "/sweep-stale fastagent-sh/fastagent"
```

Set `GITHUB_TOKEN` in `.env` (or pass via `openAgent({ secrets })` in production) to inspect private repositories, fetch raw GitHub Actions failure logs, and execute approval-gated comments or triage actions.

## Deploy & wire to GitHub Actions

```bash
# Deploy as a scale-to-zero Fly.io service (or stateless Docker / Cloud Run / Kubernetes)
npx @fastagent-sh/fastagent deploy init fly
npx @fastagent-sh/fastagent deploy check --json
```

Then copy [`workflow.fastagent.yml`](./workflow.fastagent.yml) to `.github/workflows/fastagent.yml` in any repository and configure two repository secrets:

- `FASTAGENT_URL` — your deployed FastAgent base URL
- `FASTAGENT_API_KEY` — your Agent API bearer key

The workflow enforces an explicit `author_association` allowlist (`OWNER`, `MEMBER`, `COLLABORATOR`) on `@fastagent` mentions before invoking the agent, maps each issue/PR to one durable `conversation`, and supports interactive `@fastagent` replies, automatic PR reviews, and weekly stale-issue sweeps.

## Upgrade to cloud write/test sandboxes

By default, `fastagent.config.ts` runs in `sandbox: "read-only"` so local inspection cannot modify files. To let the agent check out branches, run test suites, and verify patches inside isolated cloud MicroVMs while keeping `GITHUB_TOKEN` strictly outside the sandbox, switch `sandbox` to `"e2b"` or `"modal"` (`npm install e2b` or `npm install modal`).
