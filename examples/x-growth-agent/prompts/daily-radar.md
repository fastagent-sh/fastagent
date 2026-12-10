---
description: "Run a scored, deduplicated X + HN + GitHub radar sweep with ready-to-queue drafts"
---
Follow `skills/fastagent-positioning/SKILL.md`, `skills/trend-radar/SKILL.md`, and `skills/brand-voice/SKILL.md` to run a growth radar sweep.

1. Batch `x_growth_ledger({ action: "read" })`, `x_get_user_posts`, `x_search_posts`, `hn_search`, and `github_recent_ships` in ONE `codemode` turn via `Promise.allSettled`.
2. Exclude tweet IDs already in `seenTweetIds` / `repliedTweetIds`, score fresh threads (`Tier S` / `Tier A`), and mark newly surfaced candidate tweet IDs seen via `x_growth_ledger({ action: "mark_seen", tweetIds })`.
3. Deliver the tight numbered Action Sheet (`1`–`3` top reply targets with concrete ready-to-send drafts <= 220 chars + `4` Build-in-Public post draft grounded in a real PR/HN thread + total Duang `chargedUsd`), ending with: `Reply "queue 1", "queue 2", "queue 3", or "queue 4" to open the approval card.`
4. Do NOT call `x_publish_post` unless explicitly instructed below to queue a draft immediately.

Parameters: $ARGUMENTS
