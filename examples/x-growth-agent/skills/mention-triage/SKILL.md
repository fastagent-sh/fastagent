---
name: mention-triage
description: "Inspect a specific X thread or brand mentions, avoid repeating existing comments, and draft a crisp approval-gated technical reply."
---

# Thread Inspection & Mention Triage

1. **Always read the full thread first:** When given a tweet ID or X URL (extract the numeric ID from `/status/<id>`), call `x_get_thread` to inspect BOTH the parent post AND existing public replies.
2. **Check what is already said:** Scan existing replies so you NEVER repeat a point already made by someone else. Find the concrete missing angle (an edge case, failure mode, operational tradeoff, or sharp follow-up question).
3. **Verify technical claims:** If referencing FastAgent capabilities, docs, or benchmarks, verify via `github_recent_ships` or `web_search` first.
4. **Draft per `brand-voice` + `fastagent-positioning`:**
   - 110–220 characters, plain technical prose, zero hashtags, zero unrequested links.
5. **Queue cleanly for approval:** Call `x_publish_post` with `replyToTweetId` and the exact draft text so FastAgent pauses at `$0` idle and hands the operator the 1-click X intent card.
