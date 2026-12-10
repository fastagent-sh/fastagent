---
description: "Weekly @fastagent_sh performance audit, hook review & next-week adjustments"
---
Follow `skills/fastagent-positioning/SKILL.md` to run a weekly X growth performance audit.

1. Batch `x_growth_ledger({ action: "read" })` and `x_get_user_posts` for the handle in ONE `codemode` turn.
2. For up to 5 recently published or replied tweet IDs in the ledger (or the account's latest posts), fetch live metrics via `x_get_thread`.
3. Output a tight 3-part review:
   - **Snapshot & cadence:** followers, posts/replies this week, Duang `chargedUsd` for this audit.
   - **What worked vs. what fell flat:** compare top vs. bottom posts/replies by views, replies, and quotes.
   - **3 concrete adjustments for next week:** topic mix, hook format, and bio/pinned-post conversion tweak.
4. Do NOT call `x_publish_post`.

Target handle: $ARGUMENTS
