---
name: ci-triage
description: Diagnose failing GitHub Actions jobs and check runs from live CI metadata and log tails.
---

# CI Failure Triage Playbook

1. Call `github_get_ci_failures` with the repository and git ref (branch name, PR head SHA, or commit SHA).
2. Separate genuine code/test regressions from infrastructure flakes (timeouts, registry 502s, rate limits).
3. Quote the exact failing job name, failing test/command, and relevant error lines from the log tail.
4. Propose the smallest concrete fix (exact file and change) or the exact local reproduction command.
5. Never suggest weakening assertions, skipping tests, or disabling guards to make CI green.
