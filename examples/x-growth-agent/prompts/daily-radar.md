---
description: "Rotate across 100 developer accounts & 6 pain-point buckets and return direct 1-click X reply/post links"
---
Follow `skills/fastagent-positioning/SKILL.md`, `skills/trend-radar/SKILL.md`, and `skills/brand-voice/SKILL.md`.

1. Call `x_growth_ledger({ action: "plan_radar", focus })` first (extract optional topic focus like `mcp`, `hitl`, `sandbox`, `ts`, `saas`, `founders`, or `builders` from the parameters below).
2. In ONE `codemode` turn, run `x_get_user_posts` (target handle), brand search (`"fastagent_sh" OR "fastagent.sh"`), all `watchlistBatchQueries`, 2–3 pain-point `xQueries`, `hn_search`, and `github_recent_ships`.
3. Filter out `seenTweetIds`/`repliedTweetIds`, prioritize fresh un-crowded **Golden Sniper** threads (`< 12h`, `replies < 35`, `views >= 500`), batch `x_get_thread` + `x_growth_ledger(mark_seen)` + `x_compose_link` for top 3 replies + 1 Build-in-Public post (Bug Story or Before/After).
4. Output the numbered 1-click Action Sheet with `[View thread](...) · [Reply on X](...)` and `[Post on X](...)` directly on each item—never ask the user to type `queue 1`.

Parameters: $ARGUMENTS
