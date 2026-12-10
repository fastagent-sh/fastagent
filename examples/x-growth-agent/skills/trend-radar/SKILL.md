---
name: trend-radar
description: "Rotate across 100 AI/dev accounts and 6 broad community topic buckets via x_growth_ledger(plan_radar), pick fresh un-crowded conversations (80% pure community insight, 20% natural domain fit), and output direct 1-click X links."
---

# 100-Account Broad AI Community Radar (1-Click Output)

## Step 1 — Get Next Rotating Batch (`x_growth_ledger`)

Call `x_growth_ledger({ action: "plan_radar", focus })` first (pass `focus` if the operator asked for a topic such as `models`, `coding`, `evals`, `ts`, `oss`, `mcp`, `founders`, or `builders`).

It returns:
- `watchlistBatchQueries`: **3 grouped `from:` X search queries covering 24 fresh accounts** from the 100-account community pool, pre-stamped with `since:<48h YYYY-MM-DD> -filter:replies`
- `buckets`: **2 rotating broad AI/dev community topic buckets** with pre-stamped `since:<48h>` `xQueries` and a `$0` `hnQuery`
- `seenTweetIds` and `repliedTweetIds` to exclude

## Step 2 — Single-Turn Parallel Fan-Out (`codemode`)

In ONE `codemode` turn (`Promise.allSettled`), run:
1. Own account snapshot (`x_get_user_posts`, `limit: 5`)
2. Brand mentions (`x_search_posts` with `"fastagent_sh" OR "fastagent.sh"`, never bare `@`)
3. All `watchlistBatchQueries` (`x_search_posts`, `sort: "latest"`, `limit: 15`)
4. 2–3 community `xQueries` from `buckets` (`x_search_posts`, `sort: "top"`, `limit: 12`)
5. 1–2 `$0` Hacker News queries from `buckets` (`hn_search`, `limit: 6`)
6. Recent merged PRs (`github_recent_ships`, `limit: 5`) as optional inspiration (never forced into every post!)

## Step 3 — Golden Sniper Selection, Thread Inspection & 1-Click Links (`codemode`)

Exclude any tweet ID already in `seenTweetIds` / `repliedTweetIds`, spam, giveaways, engagement-bait listicles, and stale posts (`> 48h`).

Score candidates on **Freshness × Room to Contribute × Conversation Quality** (do NOT filter only for FastAgent product keywords—pick the best AI & developer discussions happening RIGHT NOW!):
- **Tier S (Join NOW):** Posted `< 12h`, **un-crowded (`replies < 35`)**, `views >= 500` (or active `5K–150K` builder/founder), debating something genuinely interesting in AI models, coding agents, AI engineering, TypeScript/backend, or OSS.
- **Tier A (Active Discussion):** Posted `< 36h`, `replies < 60`, `views >= 1,000` where a crisp technical insight or question still stands out.
- **Drop:** Crowded mega-threads (`replies > 100`), pure hype/clickbait, or dead posts (`< 250 views` unless a direct question to `@fastagent_sh`).

Target mix across the **3 reply picks**: at least **2 pure community replies** (zero mention of FastAgent!) + at most **1 natural domain crossover** only if a genuinely fitting thread appeared.

For the **top 3 reply targets**, batch in ONE `codemode` turn:
- `x_get_thread` on each target so your reply adds a distinct missing angle instead of repeating existing comments;
- `x_growth_ledger({ action: "mark_seen", tweetIds })` for newly surfaced candidate tweet IDs;
- `x_compose_link` for each of the 3 reply drafts AND 1 **standalone conversation-starter post** (a sharp AI/engineering observation, provocative builder question, 3-beat bug story, or before/after takeaway—not a dry release note!).

## Step 4 — Crisp 1-Click Operator Sheet

1. **Snapshot (2 bullets):** `@handle` followers / latest post reach + batch covered (`24/100 accounts` + topic buckets) + exact Duang `chargedUsd`.
2. **Conversations to Join (`1`–`3`):**
   - `1. **[Tier S · Community]** or **[Tier S · Domain Fit]** **@author** · <views> views · <likes> likes · <replies> replies · <age>`
   - 1-line context + chosen reply archetype (`[Add Evidence]` / `[Counterexample]` / `[Mechanism Question]` / `[Mini-Framework]`)
   - `> <ready-to-post reply draft, 110–220 chars, zero hashtags, zero self-promo>`
   - `[View thread](<parentUrl>) · [Reply on X](<composeUrl>)`
3. **Original Conversation Starter (`4`):**
   - `4. **[Discussion Starter / Bug Story / Before-After]** <angle inspired by today's live X/HN pulse or a real PR>`
   - `> <ready-to-post standalone draft, 160–265 chars>`
   - `[Post on X](<composeUrl>)`
4. **Footer (1 line):** `Click any Reply/Post on X button to open pre-filled, or reply here to tweak a draft (e.g. "make #2 punchier").`
