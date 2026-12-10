---
description: "Turn any rough idea, observation, or URL into 3 sharp X post angles with 1-click links"
---
Follow `skills/fastagent-positioning/SKILL.md` and `skills/brand-voice/SKILL.md`.

1. Ground the idea with live context if helpful (`web_search`, `x_search_posts`, `hn_search`, or `github_recent_ships`)—never fabricate stats or URLs.
2. Draft **3 distinct standalone X post angles** (160–265 chars each unless long-form is requested; zero hashtags, zero AI-slop phrases):
   - Option 1 (`[Discussion Starter]`): an honest engineering question or observation that invites replies
   - Option 2 (`[Contrarian Tradeoff]`): a specific technical opinion with a clear reason (no tribe/framework bashing)
   - Option 3 (`[Punchy Takeaway]`): tightest, most copy-link-worthy version
3. Batch `x_compose_link` for all 3 options in one `codemode` turn and output each option with its own `[Post on X](<composeUrl>)` line. Do NOT call `x_publish_post` unless explicitly asked to auto-publish.

Idea / topic / URL: $ARGUMENTS
