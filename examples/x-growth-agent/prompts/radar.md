---
description: "Scan 100 AI/dev accounts & 6 broad community topics and return natural 1-click X reply & post links"
---
Follow `skills/fastagent-positioning/SKILL.md`, `skills/trend-radar/SKILL.md`, and `skills/brand-voice/SKILL.md`.

1. Call `x_growth_ledger({ action: "plan_radar", focus })` first (extract optional topic focus like `models`, `coding`, `evals`, `ts`, `oss`, `mcp`, `founders`, or `builders` from the parameters below).
2. In ONE `codemode` turn, run `x_get_user_posts` (target handle), brand search (`"fastagent_sh" OR "fastagent.sh"`), all `watchlistBatchQueries`, 2–3 broad community `xQueries`, `hn_search`, and `github_recent_ships`.
3. Pick 3 fresh un-crowded AI/dev conversations (`< 24h`, `replies < 35`, mostly pure community participation with zero FastAgent plug), call `x_growth_ledger(mark_seen)` directly, then batch `x_get_thread` and `x_compose_link` for 3 varied, natural human replies (40–180 chars—vary tone, do NOT end every reply with a formal interview question!) + 1 natural standalone post.
4. Output the clean numbered sheet with `[View thread](...) · [Reply on X](...)` and `[Post on X](...)` directly on each item.

Parameters: $ARGUMENTS
