# GitHub Repository Agent

A self-hosted, multi-model GitHub repository agent inspired by [`cv/pi-action`](https://github.com/cv/pi-action), `claude-code-action`, and `clawsweeper`—built on FastAgent's durable threads, read-only sandboxing, and `$0`-idle maintainer approval gates.

Works out of the box against **any real public GitHub repository** (zero mocked APIs; add `GITHUB_TOKEN` for private repos, CI job logs, and approval-gated writes).

## What it does

- **`@fastagent` thread assistant on Issues & PRs:** One durable `conversation` per issue/PR (`gh-<owner>-<repo>-<number>`). Follow-up comments continue the same thread; mid-run comments steer active work (`whenBusy: "steer"`); duplicate webhook deliveries deduplicate via `Idempotency-Key`.
- **Automated PR code review & inline reviews (`/review-pr`):** Fetches PR metadata, unified diff, and existing review discussion (`github_get_thread`) inside `sandbox: "read-only"`, and can submit line-level PR review comments via `github_submit_pr_review`.
- **CI failure diagnosis (`/diagnose-ci`):** Pulls failing GitHub Check Runs and workflow job logs (`github_get_ci_failures`) to pinpoint the exact failing test, stack trace, and minimal fix.
- **Conservative stale-issue & PR sweep (`/sweep-stale`):** Scans least-recently-updated open issues/PRs (`github_list_stale_issues`) and drafts a conservative triage list—never blindly closing active work.
- **Zero-secret-leak & maintainer-gated `/approve` HITL loop:** `GITHUB_TOKEN` stays in the trusted host runtime via `needs()` and never enters the sandbox. Mutating tools (`github_post_comment`, `github_submit_pr_review`, `github_triage_issue`) pause at `$0` compute (`requiresApproval`, `requiredRole: "repo-maintainer"`), post an approval card on the GitHub thread, and resume when a maintainer comments `/approve` or `/deny`.

## Run against a real repo in 60 seconds

```bash
npm install
npx @fastagent-sh/fastagent info

# 1. Sign in once (or set ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY / DEEPSEEK_API_KEY in .env)
npx @fastagent-sh/fastagent login

# 2. Pick any model from `npx @fastagent-sh/fastagent models` (or uncomment `model` in fastagent.config.ts)
export FASTAGENT_MODEL="anthropic/claude-sonnet-5-5"

# 3. Review any real public pull request (no GITHUB_TOKEN required for public repos)
npx @fastagent-sh/fastagent invoke "/review-pr fastagent-sh/fastagent#1299"

# 4. Diagnose failing CI checks on a branch or PR head SHA
npx @fastagent-sh/fastagent invoke "/diagnose-ci fastagent-sh/fastagent main"

# 5. Run a conservative stale-issue sweep
npx @fastagent-sh/fastagent invoke "/sweep-stale fastagent-sh/fastagent"
```

### Try `$0`-idle HITL approval locally (10 seconds)

Set `GITHUB_TOKEN` (e.g. `export GITHUB_TOKEN="$(gh auth token)"`) and ask the agent to post a comment on your own test issue:

```bash
# 1. Agent calls `github_post_comment` and parks in `awaiting_approval` (process exits cleanly — 0 MB RAM)
npx @fastagent-sh/fastagent invoke --no-input "Post a comment on <owner>/<repo>#1 saying 'HITL check passed'"

# 2. Inspect the parked interrupt and its validated arguments
npx @fastagent-sh/fastagent interrupt list

# 3. Approve and resume in a fresh process (executes the GitHub comment once)
npx @fastagent-sh/fastagent interrupt approve <interruptId> --session <sessionId>
```

Set `GITHUB_TOKEN` in `.env` (or pass via `openAgent({ secrets })` in production) to inspect private repositories, fetch raw GitHub Actions failure logs, and execute approval-gated comments or triage actions.

## Wire to GitHub Actions (two deployment modes)

### Mode A — Zero-Deploy Runner (fastest, no external server)

1. Copy `examples/github-repo-agent/` into `.github/fastagent-agent/` in your repository (or set the repository variable `FASTAGENT_AGENT_DIR` to its path).
2. Copy [`workflow.runner-zero-deploy.yml`](./workflow.runner-zero-deploy.yml) to `.github/workflows/fastagent-runner.yml` and set one provider API key (e.g. `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `DEEPSEEK_API_KEY`).

FastAgent runs directly inside the GitHub Actions runner with `FASTAGENT_ROOT=${{ github.workspace }}` (reading your checked-out repo while caching `.state/` per thread via `actions/cache`) and posts 👀 / 🚀 / 😕 reactions. Note that Mode A runs same-repo PRs and read-only analysis; for multi-day `/approve` HITL write pauses, use Mode B below.

### Mode B — Hosted Scale-to-Zero Service (full multi-day `$0`-idle `/approve` HITL)

```bash
# Deploy as a scale-to-zero Fly.io service (or stateless Docker / Cloud Run / Kubernetes)
npx @fastagent-sh/fastagent deploy init fly
npx @fastagent-sh/fastagent deploy check --json
```

Then copy [`workflow.fastagent.yml`](./workflow.fastagent.yml) to `.github/workflows/fastagent.yml` and configure `FASTAGENT_URL` and `FASTAGENT_API_KEY`. It enforces an `OWNER,MEMBER,COLLABORATOR` allowlist, reacts with 👀 / 🚀 / 😕, posts trusted `github-actions[bot]` approval cards when a mutating tool pauses in `awaiting_approval`, and resumes parked sessions when a maintainer replies `/approve` or `/deny`.

> **Security boundary note (`verifyApproval`):** When running standalone via `fastagent start` (`fastagent deploy init fly`), maintainer authorization is enforced by the GitHub Actions `author_association` gate and your `FASTAGENT_API_KEY`. If multiple untrusted callers share the same Agent API, embed the compiled package in a host server with `openAgent({ verifyApproval })` (see [`../saas-copilot/server.ts`](../saas-copilot/server.ts)) so the runtime itself enforces `policy.requiredRole === "repo-maintainer"` on every `/resolve` call.

## Upgrade to cloud write/test sandboxes

By default, `fastagent.config.ts` runs in `sandbox: "read-only"` so local inspection cannot modify files. To let the agent check out branches, run test suites, and verify patches inside isolated cloud MicroVMs while keeping `GITHUB_TOKEN` strictly outside the sandbox, switch `sandbox` to `"e2b"` or `"modal"` (`npm install e2b` or `npm install modal`).
