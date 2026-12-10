---
description: "Scan 100 AI/dev accounts & 6 broad community topics and return direct 1-click X reply & discussion links"
---
Follow `skills/fastagent-positioning/SKILL.md`, `skills/trend-radar/SKILL.md`, and `skills/brand-voice/SKILL.md`.

1. Call `x_growth_ledger({ action: "plan_radar", focus })` first (extract optional topic focus like `models`, `coding`, `evals`, `ts`, `oss`, `mcp`, `founders`, or `builders` from the parameters below).
2. In ONE `codemode` turn, run `x_get_user_posts` (target handle), brand search (`"fastagent_sh" OR "fastagent.sh"`), all `watchlistBatchQueries`, 2–3 broad community `xQueries`, `hn_search`, and `github_recent_ships`.
3. Filter out `seenTweetIds`/`repliedTweetIds`, pick the top 3 fresh un-crowded AI/dev conversations (`< 12h`, `replies < 35`, aiming for ~80% pure community insight with zero product mention and ~20% natural domain crossover), batch `x_get_thread` + `x_growth_ledger(mark_seen)` + `x_compose_link` for all 3 replies + 1 engaging standalone discussion-starter post.
4. Output the crisp numbered 1-click Action Sheet with `[View thread](...) · [Reply on X](...)` and `[Post on X](...)` directly on each item.

Parameters: $ARGUMENTS
