---
name: trend-radar
description: "Batch-scan curated watchlist accounts, X keywords, Hacker News ($0), and GitHub ships via codemode, score opportunities (Tier S/A), and output ready-to-queue drafts."
---

# Sniper Trend, Watchlist & Ship Radar

## Step 1 — Single-Turn Parallel Fan-Out (`codemode`)

Always read `x_growth_ledger({ action: "read" })` AND batch read-only calls in ONE `codemode` turn via `Promise.allSettled`:
1. Own account (`x_get_user_posts`, `limit: 5`)
2. Brand mentions (`x_search_posts` with plain terms `"fastagent_sh" OR "fastagent.sh"`, never bare `@`)
3. 2–3 high-intent X keyword queries (`x_search_posts` with `sort: "latest"` and `sort: "top"`, e.g. `"durable agents" OR "agent runtime"`, `"TypeScript agent" -filter:replies`)
4. Watchlist accounts (`x_get_user_posts`, `limit: 5` each, up to 4–6 accounts)
5. Hacker News (`hn_search`, `$0` free) for matching developer discussions
6. Recent merged PRs (`github_recent_ships`) for grounded Build-in-Public ideas

## Step 2 — Strict Deduplication & Opportunity Scoring

Exclude any tweet ID already in `seenTweetIds` or `repliedTweetIds`, and discard spam, giveaways, generic listicles, and stale posts (`> 48h` unless unusually high momentum).

Score remaining X threads:
- **Tier S (Sniper Reply NOW):** Posted `< 12h`, `>= 2,000 views` (or high-signal known builder), directly touching durable execution, HITL approvals, agent state, sandboxes, MCP, or TypeScript agent backends.
- **Tier A (Strong Engagement):** Posted `< 36h`, `>= 1,000 views` or strong technical discussion (`>= 5 replies`).
- **Drop:** Low-reach noise (`< 300 views`, unless it is a direct user question mentioning FastAgent/Duang).

Call `x_growth_ledger({ action: "mark_seen", tweetIds })` with the newly surfaced candidate tweet IDs.

## Step 3 — Actionable Operator Output Format

Keep the entire response tight, scannable, and immediately actionable:

1. **Snapshot (2 bullets max):** `@handle` followers / latest post reach + exact Duang `chargedUsd` total for this sweep.
2. **Top Reply Opportunities (up to 3, numbered `1`–`3`):**
   - For each: `1. [Tier S/A] @author · <views> views · <likes> likes · <replies> replies` + exact tweet URL
   - **Context (1 line):** What the thread is actually debating
   - **Ready-to-send reply draft (< 220 chars, zero gratuitous links):** Concrete copy following `brand-voice`
3. **Build-in-Public Post Idea (numbered `4`):**
   - Grounded in a real merged PR from `github_recent_ships` or a live HN spike, with exact URL + **ready-to-send post draft (< 260 chars)**.
4. **Next Action (1 line):** Tell the operator: `Reply "queue 1", "queue 2", "queue 3", or "queue 4" to inspect the thread (for replies) and open the approval card + 1-click X link.`
