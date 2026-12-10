---
name: trend-radar
description: "Rotate across 100 curated developer accounts and 6 pain-point search buckets via x_growth_ledger(plan_radar), filter for fresh un-crowded golden sniper threads, inspect replies, and output direct 1-click X compose links."
---

# 100-Account Rotating Sniper Radar (1-Click Output)

## Step 1 — Get Next Rotating Batch (`x_growth_ledger`)

Call `x_growth_ledger({ action: "plan_radar", focus })` first (pass `focus` if the operator asked for a specific topic such as `mcp`, `hitl`, `sandbox`, `ts`, `saas`, `founders`, or `builders`).

It returns:
- `watchlistBatchQueries`: **3 grouped `from:` X search queries covering 24 fresh accounts** from the 100-account watchlist, pre-stamped with `since:<48h YYYY-MM-DD> -filter:replies`
- `buckets`: **2 rotating developer pain-point buckets** with pre-stamped `since:<48h>` `xQueries` and a `$0` `hnQuery`
- `seenTweetIds` and `repliedTweetIds` to exclude

## Step 2 — Single-Turn Parallel Fan-Out (`codemode`)

In ONE `codemode` turn (`Promise.allSettled`), run:
1. Own account snapshot (`x_get_user_posts`, `limit: 5`)
2. Brand mentions (`x_search_posts` with `"fastagent_sh" OR "fastagent.sh"`, never bare `@`)
3. All `watchlistBatchQueries` (`x_search_posts`, `sort: "latest"`, `limit: 15`)
4. 2–3 pain-point `xQueries` from `buckets` (`x_search_posts`, `sort: "top"`, `limit: 12`)
5. 1–2 `$0` Hacker News queries from `buckets` (`hn_search`, `limit: 6`)
6. Recent merged PRs (`github_recent_ships`, `limit: 6`) for Build-in-Public Bug-Story / Before-After material

## Step 3 — Golden Sniper Filter, Thread Inspection & 1-Click Links (`codemode`)

Exclude any tweet ID already in `seenTweetIds` / `repliedTweetIds`, spam, giveaways, generic listicles, and stale posts (`> 48h`).

Score candidates using the **Golden Sniper Formula (Freshness × Room to Contribute × Audience Fit)**:
- **Tier S (Golden Sniper — Reply NOW):** Posted `< 12h`, **un-crowded (`replies < 35`)**, `views >= 500` (or `5K–150K` active builder/founder), directly touching agent runtimes, durable state, HITL, sandboxes, MCP, or TypeScript backends.
- **Tier A (Strong Engagement):** Posted `< 36h`, `replies < 60`, `views >= 1,000` with real technical debate.
- **Penalize / Drop:** Crowded mega-threads (`replies > 100`) where a new reply gets buried, or dead posts (`< 250 views` unless a direct question about FastAgent/Duang).

For the **top 3 reply targets**, batch in ONE `codemode` turn:
- `x_get_thread` on each target so your reply adds a missing technical angle instead of repeating existing comments;
- `x_growth_ledger({ action: "mark_seen", tweetIds })` with all newly surfaced candidate tweet IDs;
- `x_compose_link` for each reply draft AND 1 standalone Build-in-Public post (framed as a **Bug Story** or **Before/After**, never a dry release note!).

## Step 4 — Crisp 1-Click Operator Sheet (NO `queue 1` Step)

1. **Snapshot (2 bullets):** `@handle` followers / latest post reach + batch covered (e.g. `24/100 watchlist accounts + buckets: <labels>`) + exact Duang `chargedUsd`.
2. **Top Reply Targets (`1`–`3`):**
   - `1. **[Tier S] @author** · <views> views · <likes> likes · <replies> replies · <age>`
   - 1-line context + chosen reply archetype (`[Add Evidence]` / `[Counterexample]` / `[Mechanism Question]` / `[Mini-Framework]`)
   - `> <ready-to-post reply draft, 110–220 chars, zero hashtags, zero gratuitous links>`
   - `[View thread](<parentUrl>) · [Reply on X](<composeUrl>)`
3. **Build-in-Public Post (`4`):**
   - `4. **[Bug Story / Before-After]** <grounded in real merged PR or HN spike>`
   - `> <ready-to-post standalone draft, 160–265 chars>`
   - `[Post on X](<composeUrl>)`
4. **Footer (1 line):** `Click any Reply/Post on X button to open pre-filled, or reply here to tweak a draft (e.g. "make #2 sharper").`
