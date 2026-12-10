---
description: "Run a deduplicated codemode radar across watchlist accounts, X keywords, HN ($0), and recent GitHub ships"
---
Run a deduplicated X growth radar sweep for the target account, watchlist, topics, and GitHub repository below.

1. Read `x_growth_ledger({ action: "read" })` and batch all read-only calls (`x_get_user_posts`, `x_search_posts`, `hn_search`, `github_recent_ships`) in one `codemode` script via `Promise.allSettled`.
2. Exclude tweet IDs already in `seenTweetIds` or `repliedTweetIds`, then mark newly surfaced candidate tweet IDs seen via `x_growth_ledger({ action: "mark_seen", tweetIds })`.
3. Output a tight brief covering: Account snapshot + total Duang `chargedUsd`, top fresh reply targets (exact URL + engagement + technical angle), and 1–2 Build-in-Public post ideas grounded in real merged PRs or HN discussions.
4. Do not call `x_publish_post` unless the instructions below explicitly ask to queue a draft for approval.

Brief parameters: $ARGUMENTS
