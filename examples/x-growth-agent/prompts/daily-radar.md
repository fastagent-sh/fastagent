---
description: "Run a scored X + HN + GitHub radar and return direct 1-click pre-filled X reply & post links"
---
Follow `skills/fastagent-positioning/SKILL.md`, `skills/trend-radar/SKILL.md`, and `skills/brand-voice/SKILL.md`.

1. In `codemode`, read `x_growth_ledger({ action: "read" })` and batch `x_get_user_posts`, `x_search_posts`, `hn_search`, and `github_recent_ships` in parallel.
2. Pick the top 2–3 fresh `Tier S`/`Tier A` reply targets (excluding `seenTweetIds`/`repliedTweetIds`), inspect their threads via `x_get_thread`, mark candidates seen via `x_growth_ledger({ action: "mark_seen", tweetIds })`, and call `x_compose_link` for each reply + 1 Build-in-Public post.
3. Output the crisp numbered 1-click Action Sheet with `[View thread](...) · [Reply on X](...)` and `[Post on X](...)` directly on each item—do NOT ask the user to type `queue 1`, and do NOT call `x_publish_post` unless explicitly instructed below.

Parameters: $ARGUMENTS
