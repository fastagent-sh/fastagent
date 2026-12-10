---
description: "Audit the past week's X posts and replies from .growth/ledger.json with concrete next-week adjustments"
---
Follow `skills/fastagent-positioning/SKILL.md` to run a weekly X growth performance audit.

1. Batch `x_growth_ledger({ action: "read" })` and `x_get_user_posts` for the handle in ONE `codemode` turn.
2. For up to 5 recently published or replied tweet IDs in the ledger, fetch live metrics via `x_get_thread`.
3. Output a tight 3-part review:
   - **Account & volume:** followers, total posts/replies logged this week, Duang `chargedUsd` for this audit.
   - **What worked / what flopped:** top vs. bottom hooks by views, replies, and quotes.
   - **3 concrete changes for next week:** watchlist swaps, topic focus, and hook adjustments.
4. Do NOT call `x_publish_post`.

Target handle: $ARGUMENTS
