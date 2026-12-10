---
name: trend-radar
description: "Batch-scan curated watchlist accounts, industry keywords, Hacker News ($0), and recent GitHub PRs via codemode, deduplicating against .growth/ledger.json."
---

# Sniper Trend, Watchlist & Ship Radar

1. In a single `codemode` turn, read `x_growth_ledger({ action: "read" })` AND fan out read-only calls in parallel (`Promise.allSettled`):
   - Your own account (`x_get_user_posts`)
   - Brand mentions (`x_search_posts` using plain terms like `"fastagent_sh" OR "fastagent.sh"`, never bare `@handle`)
   - 2–3 core industry keyword queries (`x_search_posts` with `sort: "latest"` and `sort: "top"`)
   - Up to 4–6 watchlist peer accounts (`x_get_user_posts` with `limit: 5`)
   - Hacker News (`hn_search`, `$0` free on Duang) for trending developer discussions
   - Recent merged PRs (`github_recent_ships`) for grounded Build-in-Public material
2. Filter out any tweet whose `id` is already in `seenTweetIds` or `repliedTweetIds`.
3. Rank remaining tweets by recency + engagement velocity (views, replies, quotes, likes) + direct technical fit.
4. Call `x_growth_ledger({ action: "mark_seen", tweetIds })` with the newly surfaced candidate tweet IDs.
5. Produce a tight Markdown brief with:
   - **Account snapshot** (followers, recent post stats, total Duang `chargedUsd`)
   - **Top fresh reply targets (80% leverage)** — exact tweet URL, author, engagement, why it matters, and a concrete technical reply angle
   - **Build-in-Public post angle (20% leverage)** — grounded in a real merged PR or HN trend with real URLs
6. Only call `x_publish_post` if the prompt explicitly asks to queue a draft for `growth-editor` approval (and before calling `x_publish_post` with `replyToTweetId`, read the parent thread via `x_get_thread` if you haven't already!).
