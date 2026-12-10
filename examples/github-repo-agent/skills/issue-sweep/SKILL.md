---
name: issue-sweep
description: Conservative weekly stale-issue and duplicate triage modeled on ClawSweeper.
---

# Conservative Issue & PR Sweep

1. Call `github_list_stale_issues` to inspect the oldest untouched open issues and pull requests.
2. Categorize each candidate conservatively:
   - **Likely resolved / superseded:** cite the PR or release if known.
   - **Needs author response:** waiting on reproduction steps for >30 days.
   - **Keep open:** active bugs, roadmap items, or recent maintainer replies.
3. Never call `github_triage_issue` to close an issue unless explicitly asked by a maintainer—when proposing closures or labels, provide a clear per-issue rationale so the maintainer can review and approve safely.
