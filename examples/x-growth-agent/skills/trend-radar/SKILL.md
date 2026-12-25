---
name: trend-radar
description: "Rotate across 100 AI/dev accounts and 6 broad community topic buckets via x_growth_ledger(plan_radar), pick 3 fresh un-crowded conversations, read their replies, and return natural human drafts with 1-click X links."
---

# 100-Account Community Radar (Natural Voice + 1-Click Links)

## Step 1 — Get Next Rotating Batch (`x_growth_ledger`)

Call `x_growth_ledger({ action: "plan_radar", focus })` first (pass `focus` if the operator asked for a topic like `models`, `coding`, `evals`, `ts`, `oss`, `mcp`, `founders`, or `builders`).

## Step 2 — Single-Turn Parallel Fan-Out (`codemode`)

In ONE `codemode` turn (`Promise.allSettled`), run:
1. Own account snapshot (`x_get_user_posts`, `limit: 5`)
2. Brand mentions (`x_search_posts` with `"fastagent_sh" OR "fastagent.sh"`, never bare `@`)
3. All `watchlistBatchQueries` (`x_search_posts`, `sort: "latest"`, `limit: 15`)
4. 2–3 community `xQueries` from `buckets` (`x_search_posts`, `sort: "top"`, `limit: 12`)
5. 1–2 `$0` Hacker News queries from `buckets` (`hn_search`, `limit: 6`)
6. Recent merged PRs (`github_recent_ships`, `limit: 5`) as optional inspiration

## Step 3 — Pick Fresh Un-Crowded Threads & Draft Naturally (`codemode`)

Exclude tweet IDs already in `seenTweetIds` / `repliedTweetIds`, spam, giveaways, engagement-bait listicles, and stale posts (`> 48h`).

Prioritize fresh, un-crowded conversations (`< 12–24h`, `replies < 35`, `views >= 500`, especially active 5K–150K builders) across the whole AI & dev community—NOT just FastAgent keywords. Target at least 2 pure community replies (zero FastAgent mention) out of 3.

Call `x_growth_ledger({ action: "mark_seen", tweetIds })` directly for surfaced candidates. Keep ledger updates outside `codemode`.

- Batch `x_get_thread` on the top 3 reply targets so you read existing comments and add something fresh;
- Write **varied, genuinely human replies** following `skills/brand-voice/SKILL.md` (vary tone across the 3: e.g. one short punchy observation, one quick lived-experience note, one casual curious question—NEVER make all 3 end with `"How are you handling...?"`!);
- Write 1 casual, conversation-starting standalone post (real bug story, surprising number, or honest dev observation);
- Call `x_compose_link` for all 4 items.

## Step 4 — Clean Output Format

1. **Snapshot (1–2 lines):** `@handle` stats + batch covered (`24/100 accounts` + topic buckets) + Duang `chargedUsd`.
2. **Conversations to Join (`1`–`3`):**
   - `1. **@author** · <views> views · <likes> likes · <replies> replies · <age>`
   - 1 short line on what they're talking about
   - `> <natural human reply draft, 40–180 chars>`
   - `[View thread](<parentUrl>) · [Reply on X](<composeUrl>)`
3. **Post Idea (`4`):**
   - `4. **Standalone post** (<short label>)`
   - `> <natural human post draft, 100–240 chars>`
   - `[Post on X](<composeUrl>)`
4. **Footer:** `Click any button to open X pre-filled, or reply here to tweak any draft (e.g. "make #2 funnier" or "shorter").`
