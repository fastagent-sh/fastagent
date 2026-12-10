---
description: "Audit the past week's published X posts and replies from .growth/ledger.json to see what drove real engagement"
---
Run a weekly X growth performance audit for the target handle below.

1. Call `x_growth_ledger({ action: "read" })` and `x_get_user_posts` for the handle in one `codemode` turn.
2. For any recently published tweet IDs recorded in the ledger (up to 5), fetch current metrics via `x_get_thread`.
3. Summarize which hooks, topics, and reply targets generated the highest views, replies, and quotes, and recommend 3 concrete adjustments for next week's watchlist and voice.
4. Report total Duang `chargedUsd` for this audit. Do not call `x_publish_post`.

Target handle: $ARGUMENTS
