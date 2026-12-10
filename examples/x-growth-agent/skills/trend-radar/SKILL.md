---
name: trend-radar
description: "Batch-scan industry keywords, brand mentions, and peer/competitor accounts via codemode and synthesize a prioritized daily X growth brief."
---

# Daily Trend & Competitor Radar

1. In a single `codemode` turn, fan out read-only Duang calls in parallel (`Promise.allSettled`):
   - Brand mentions (`x_search_posts`)
   - 2–3 core industry keyword queries (`x_search_posts` with `sort: "top"` and `sort: "latest"`)
   - Your own account + 1–2 tracked peer accounts (`x_get_user_posts`)
2. Deduplicate tweets by `id`, discard low-signal spam, and compute a quick signal score (replies + quotes + likes + recency).
3. Produce a tight Markdown brief with:
   - **Account snapshot** (followers, recent post performance, Duang USD spend for this sweep)
   - **Top conversations to join** (exact tweet URL, author, engagement, why it matters, suggested reply angle)
   - **2 concrete post angles** backed by live threads or verified web sources
4. Never call `x_publish_post` during a passive radar sweep unless the operator explicitly asks to queue a draft for approval.
