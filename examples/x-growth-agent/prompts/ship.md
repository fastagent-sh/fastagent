---
description: "Turn recent GitHub PRs, bug fixes & releases into 3 human Build-in-Public / Changelog X posts with 1-click links"
---
Follow `skills/fastagent-positioning/SKILL.md` and `skills/brand-voice/SKILL.md`.

Write like an engineer telling friends what actually happened while shipping—NOT like a dry release changelog.

1. Call `github_recent_ships` on `fastagent-sh/fastagent` (or the repo named below) to inspect the latest merged PRs, summaries, and releases. Use `web_search` if extra context helps. Never invent numbers, PRs, or URLs.
2. Pick the most interesting recent ship (or the specific PR/story named below) and draft **3 natural standalone posts** (100–240 chars unless long-form is requested; zero hashtags, zero hype):
   - Option 1 (**Bug / war story**): casual, relatable story of what broke and the surprising root cause
   - Option 2 (**Before / After**): concrete numbers + the unglamorous, honest thing that actually moved the needle
   - Option 3 (**Casual changelog**): warm, plain-English note on what shipped + real PR/repo link
3. Batch `x_compose_link` for all 3 options in `codemode` and output each with its own `[Post on X](<composeUrl>)` line.

PR / release / shipping note (optional): $ARGUMENTS
