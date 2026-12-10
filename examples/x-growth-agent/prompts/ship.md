---
description: "Turn recent GitHub PRs, bug fixes & releases into 3 Build-in-Public / Changelog X post options with 1-click links"
---
Follow `skills/fastagent-positioning/SKILL.md` and `skills/brand-voice/SKILL.md`.

Remember: dry release notes do NOT travel on X—write about the **work, bug, or measurable gap behind the code**.

1. Call `github_recent_ships` on `fastagent-sh/fastagent` (or the repo specified below) to inspect the latest merged PRs, summaries, and releases. Use `web_search` if additional context is needed. Never invent metrics, PR numbers, or URLs.
2. Pick the most compelling recent ship (or the specific PR/topic named below) and draft **3 distinct standalone post options** (160–265 chars each unless long-form is requested; zero hashtags, zero marketing clichés):
   - Option 1 (`[3-Beat Bug Story]`): what broke → how it hid → crisp 1-line root cause reveal
   - Option 2 (`[Before / After]`): concrete before/after gap + unglamorous list of what changed
   - Option 3 (`[Build-in-Public Changelog]`): what shipped, one honest caveat or deliberate non-goal, and the real PR/repo URL
3. Batch `x_compose_link` for all 3 options in one `codemode` turn and output each option cleanly with its own `[Post on X](<composeUrl>)` line. Do NOT call `x_publish_post` unless explicitly asked to auto-publish.

PR / release / shipping note (optional): $ARGUMENTS
