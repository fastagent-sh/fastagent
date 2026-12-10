---
name: trend-radar
description: "Batch-scan watchlist accounts, X keywords, HN ($0), and GitHub ships via codemode, inspect top threads, and output 1-click pre-filled X compose links directly."
---

# Sniper Trend, Watchlist & Ship Radar (1-Click Output)

## Step 1 — Discovery Fan-Out (`codemode`)

In ONE `codemode` turn (`Promise.allSettled`), read `x_growth_ledger({ action: "read" })` and scan:
1. Own account (`x_get_user_posts`, `limit: 5`)
2. Brand mentions (`x_search_posts` with `"fastagent_sh" OR "fastagent.sh"`, never bare `@`)
3. 2–3 high-intent X keyword queries (`x_search_posts` with `sort: "latest"` and `sort: "top"`)
4. Watchlist accounts (`x_get_user_posts`, `limit: 5` each, up to 4–6 accounts)
5. Hacker News (`hn_search`, `$0` free) for trending developer discussions
6. Recent merged PRs (`github_recent_ships`) for grounded Build-in-Public material

## Step 2 — Score, Inspect Top Threads & Build 1-Click Links (`codemode`)

Exclude any tweet ID already in `seenTweetIds` or `repliedTweetIds`, and drop spam, giveaways, generic listicles, and stale posts (`> 48h` unless unusually high momentum).

Score remaining X threads:
- **Tier S (Reply NOW):** Posted `< 12h`, `>= 2,000 views` (or known high-signal builder), directly touching durable execution, HITL approvals, agent state, sandboxes, MCP, or TypeScript agent backends.
- **Tier A (Strong Fit):** Posted `< 36h`, `>= 1,000 views` or active technical discussion (`>= 5 replies`).
- **Drop:** Low-reach noise (`< 300 views`, unless a direct question about FastAgent/Duang).

For the **top 2–3 reply targets**, batch in `codemode`:
- `x_get_thread` on each target so every draft reply avoids repeating existing comments;
- `x_growth_ledger({ action: "mark_seen", tweetIds })` for all surfaced candidates;
- `x_compose_link` for every reply draft AND for 1 Build-in-Public standalone post draft (never hand-build `x.com/intent/tweet` URLs).

## Step 3 — 1-Click Operator Output Format

Keep the entire brief scannable and directly executable (NO `queue 1` step):

1. **Snapshot (1–2 lines):** `@handle` followers / latest post reach + exact Duang `chargedUsd` total.
2. **Reply Opportunities (`1`–`3`):** For each item, put the draft blockquote and the exact link line on its own line:
   - `1. **[Tier S] @author** · <views> views · <likes> likes · <replies> replies`
   - 1-line context on what the thread is debating
   - `> <ready-to-post reply draft, 110–220 chars, zero hashtags, zero gratuitous links>`
   - `[View thread](<parentUrl>) · [Reply on X](<composeUrl>)`
3. **Build-in-Public Post (`4`):**
   - `4. **[Build-in-Public]** <real merged PR or HN topic>`
   - `> <ready-to-post standalone draft, 160–265 chars>`
   - `[Post on X](<composeUrl>)`
4. **Footer (1 line):** `Click any Reply/Post on X button to open pre-filled, or reply here to tweak a draft (e.g. "make #2 shorter").`
