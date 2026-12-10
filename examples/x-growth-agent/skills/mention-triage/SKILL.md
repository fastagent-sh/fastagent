---
name: mention-triage
description: "Inspect incoming @mentions and high-signal conversations, filter spam/bots, and draft context-aware replies gated by growth-editor approval."
---

# Mention & Reply Triage

1. Search recent mentions (`x_search_posts` with `@<handle>`) and inspect your own recent posts (`x_get_user_posts`) to find active threads.
2. Filter out obvious bot replies, giveaway spam, and single-emoji noise.
3. Before drafting a reply to any specific post, call `x_get_thread` to read the parent post and existing replies so you do not repeat an already-answered point.
4. If the question asks about product behavior, pricing, or docs, verify facts with `web_search` first.
5. Rank mentions into:
   - **Reply now** (genuine technical question, bug report, or buying-intent evaluation)
   - **Monitor / engage lightly**
   - **Ignore (noise/spam)**
6. When asked to reply to a specific tweet ID, draft a concise answer following `brand-voice` and call `x_publish_post` with `replyToTweetId` so FastAgent pauses for `growth-editor` approval before anything is posted.
