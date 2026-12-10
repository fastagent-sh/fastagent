# GitHub Repository Agent

A self-hosted, multi-model AI teammate for any GitHub repository (works with Anthropic, OpenAI, Gemini, DeepSeek, or local models).

- **Review pull requests** (`/review-pr`) with real GitHub diffs, CI status, and optional line-level inline comments.
- **Diagnose failing CI** (`/diagnose-ci`) directly from GitHub Actions job logs, separating real bugs from flakes.
- **Sweep stale issues & PRs** (`/sweep-stale`) conservatively without blindly closing active discussions.
- **Answer `@fastagent` mentions** in Issue/PR threads, keeping per-thread memory and pausing for maintainer approval before posting or closing anything on GitHub.

Works out of the box against **any real public GitHub repository**—no mocked APIs, no workflow graph DSL.

## Try it locally in 60 seconds

```bash
git clone https://github.com/fastagent-sh/fastagent.git
cd fastagent/examples/github-repo-agent
npm install

# 1. Sign in once (or put ANTHROPIC_API_KEY / OPENAI_API_KEY / DEEPSEEK_API_KEY in .env)
npx @fastagent-sh/fastagent login

# 2. Pick a model matching the provider you signed into (run `npx @fastagent-sh/fastagent models` to browse)
export FASTAGENT_MODEL="anthropic/claude-sonnet-5-5"   # or e.g. openai/gpt-5.5, deepseek/deepseek-v4-pro

# 3. Review a real public PR (no GITHUB_TOKEN needed for public repos)
npx @fastagent-sh/fastagent invoke "/review-pr fastagent-sh/fastagent#1299"
```

Or launch an interactive chat session with built-in starter prompts:

```bash
npm run dev
```

For **private repositories**, raw **GitHub Actions failure logs**, and **posting comments/reviews**, pass your GitHub token (reuses your existing `gh` login):

```bash
export GITHUB_TOKEN="$(gh auth token)"

# Diagnose a failing PR or branch (accepts either owner/repo#number or owner/repo <branch-or-sha>)
npx @fastagent-sh/fastagent invoke "/diagnose-ci <owner>/<repo>#1"

# Run a conservative stale-issue sweep
npx @fastagent-sh/fastagent invoke "/sweep-stale <owner>/<repo>"
```

## Try approval-gated GitHub writes locally (10 seconds)

Every write tool (`github_post_comment`, `github_submit_pr_review`, `github_triage_issue`) automatically pauses before touching GitHub so a maintainer can inspect the exact arguments and approve—even hours or days later in a fresh process:

```bash
# 1. Agent calls `github_post_comment` and pauses (exits cleanly with 0 MB RAM while waiting)
npx @fastagent-sh/fastagent invoke --no-input "Post a comment on <owner>/<repo>#1 saying 'Approval check passed'"

# 2. See the parked request and exact arguments
npx @fastagent-sh/fastagent interrupt list

# 3. Approve and resume in a new process (posts the comment once)
npx @fastagent-sh/fastagent interrupt approve <interruptId> --session <sessionId>
```

## Connect to GitHub Actions (two modes)

### Mode A — Zero-Deploy Runner (fastest, no external server)

Runs directly inside GitHub Actions using only an LLM API key:

```bash
# Inside your target repository:
mkdir -p .github/fastagent-agent .github/workflows
cp -r path/to/examples/github-repo-agent/* .github/fastagent-agent/
cp .github/fastagent-agent/workflow.runner-zero-deploy.yml .github/workflows/fastagent-runner.yml
```

Then add one provider secret (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `DEEPSEEK_API_KEY`) and optionally set repository variable `FASTAGENT_MODEL`. Each Issue/PR thread keeps durable SQLite memory via `actions/cache`, reacts with 👀 while working and 🚀/😕 when done, and reads your checked-out repo directly. *(Mode A covers same-repo PR reviews and read-only `@fastagent` replies; for multi-day `/approve` pauses on GitHub mutations, use Mode B.)*

### Mode B — Hosted Scale-to-Zero Service (full `/approve` & `/deny` loop)

Deploy once as a scale-to-zero Fly.io, Cloud Run, Docker, or Kubernetes service:

```bash
# Container note: standard unprivileged Docker/Fly containers do not expose Linux bubblewrap userns.
# Before deploying a container, set `sandbox: "off"` (container boundary) or a cloud sandbox (`"e2b"` / `"modal"`)
# in `fastagent.config.ts`.
npx @fastagent-sh/fastagent deploy init fly
npx @fastagent-sh/fastagent deploy check --json
```

Copy [`workflow.fastagent.yml`](./workflow.fastagent.yml) to `.github/workflows/fastagent.yml` and set `FASTAGENT_URL` and `FASTAGENT_API_KEY`. It allows `OWNER`, `MEMBER`, and `COLLABORATOR` mentions, reacts with 👀 / 🚀 / 😕, posts approval cards when a write tool pauses, and resumes when a maintainer replies `/approve` or `/deny <reason>`.

> **Security boundary note (`verifyApproval`):** When running standalone via `fastagent start`, maintainer authorization is enforced by the GitHub Actions `author_association` allowlist, trusted `github-actions[bot]` markers, and your `FASTAGENT_API_KEY`. If multiple untrusted callers share the same Agent API, embed the compiled package with `openAgent({ verifyApproval })` (see [`../saas-copilot/server.ts`](../saas-copilot/server.ts)) so the runtime itself enforces `policy.requiredRole === "repo-maintainer"` on every `/resolve` call.

## How it works under the hood

- **Per-thread durability & steering:** Each Issue/PR maps to one named `conversation` (`gh-<owner>-<repo>-<number>`), deduplicates webhook retries with `Idempotency-Key`, and lets follow-up comments steer in-flight work (`whenBusy: "steer"`).
- **Host-only secrets & sandboxing:** `GITHUB_TOKEN` is injected only into the trusted host tool callbacks via `needs()` and never enters the sandbox (`sandbox: "read-only"` locally, or swap to `"e2b"` / `"modal"` for isolated cloud test/patch MicroVMs).
- **Batched read-only tool calls:** `codemode: true` lets models batch read-only GitHub API lookups in one turn while keeping mutating approval-gated tools strictly gated.
