Use the `pr-review` skill to review the requested pull request: $ARGUMENTS

Fetch the full PR diff and thread via `github_get_thread`, check CI status with `github_get_ci_failures` if a head SHA is present, and return a concise severity-ranked review.
