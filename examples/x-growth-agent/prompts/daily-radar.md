---
description: "Run a single-turn codemode radar sweep across brand mentions, industry keywords, and tracked accounts"
---
Run a daily X growth radar sweep for the target account and topics below.

1. Batch read-only calls (`x_get_user_posts` and `x_search_posts`) in one `codemode` script via `Promise.allSettled`.
2. Summarize account status, top live conversations worth replying to (with real URLs and engagement counts), and 2 grounded post ideas.
3. Report the total Duang `chargedUsd` across the sweep. Do not call `x_publish_post` unless explicitly requested.

Target handle & topics: $ARGUMENTS
