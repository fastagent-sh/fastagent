---
description: "Turn any rough thought, observation, or URL into 3 natural X post options with 1-click links"
---
Follow `skills/fastagent-positioning/SKILL.md` and `skills/brand-voice/SKILL.md`.

1. Ground the thought with live context if helpful (`web_search`, `x_search_posts`, `hn_search`, or `github_recent_ships`)—never invent numbers or URLs.
2. Draft **3 natural, varied standalone posts** (100–240 chars unless long-form is requested; zero hashtags, zero AI-slop):
   - Option 1 (**Casual observation**): short, human, conversational take that feels effortless to read
   - Option 2 (**Relatable story / tradeoff**): concrete developer situation or honest opinion with real texture
   - Option 3 (**Open question**): genuine, low-ego prompt that makes other engineers want to chime in
3. Batch `x_compose_link` for all 3 options in `codemode` and output each with its own `[Post on X](<composeUrl>)` line.

Idea / topic / URL: $ARGUMENTS
