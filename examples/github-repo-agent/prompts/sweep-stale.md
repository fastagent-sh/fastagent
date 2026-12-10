Use the `issue-sweep` skill to run a conservative stale-issue and PR triage sweep on: $ARGUMENTS

Call `github_list_stale_issues` and produce a structured markdown summary grouping stale candidates into `Needs Author Info`, `Likely Duplicate / Superseded`, and `Keep Open`, with a one-line rationale per item. If no items exceed the stale threshold, summarize the oldest open items from `oldestOpenItems` so the maintainer still sees repository health at a glance. Do not mutate or close issues unless explicitly asked.
