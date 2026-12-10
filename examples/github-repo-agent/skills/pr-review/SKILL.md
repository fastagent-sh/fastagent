---
name: pr-review
description: Structured security, correctness, and regression code review for GitHub pull requests.
---

# Pull Request Review Checklist

1. Call `github_get_thread` to inspect the pull request title, description, `changedFilePaths`, unified diff, and prior review comments.
2. If `diffTruncated` is true, check `changedFilePaths` and `omittedDiffFiles` before claiming tests or files are missing—never guess about code inside omitted files, and note what was truncated if relevant.
3. If CI checks are failing on the head commit, also call `github_get_ci_failures` before writing the review.
4. Focus strictly on high-signal issues:
   - **Correctness & edge cases:** null/empty inputs, race conditions, state corruption, broken callers.
   - **Security & secrets:** auth/RBAC gaps, injection vectors, secret leaks into logs or sandboxes.
   - **Missing regression tests:** risky new branches or bugfixes without a targeted test.
5. Skip pure formatting nitpicks handled by linters.
6. Group findings under `Blocking`, `Should Fix`, and `Suggestion` with exact file paths, concrete failure scenarios, and the smallest fix. End with `Verdict: Approve` or `Verdict: Request Changes`.
7. When explicitly asked to post line-level review feedback directly on GitHub, call `github_submit_pr_review` with exact diff `path` and 1-based `line` numbers (which pauses for maintainer approval before posting).
