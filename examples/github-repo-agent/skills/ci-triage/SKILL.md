---
name: ci-triage
description: Diagnose failing GitHub Actions jobs and check runs from live CI metadata and log tails.
---

# CI Failure Triage Playbook

1. If given a pull request reference (e.g. `owner/repo#1`), call `github_get_thread` first to obtain the PR's `headSha` and diff; then call `github_get_ci_failures` with that `headSha` (or with the branch/SHA directly when given `owner/repo <ref>`).
2. Separate genuine code/test regressions from infrastructure flakes (timeouts, registry 502s, rate limits).
3. Quote the exact failing job name, failing test/command, and relevant error lines from the log tail.
4. Propose the smallest concrete fix grounded in actual source/diff code when available—never invent variable names you have not seen; if you only saw logs, describe the exact condition to fix and include the local reproduction command.
5. Never suggest weakening assertions, skipping tests, or disabling guards to make CI green.
