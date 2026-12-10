---
description: "Inspect an X thread, check existing replies, and queue an approval-gated technical reply"
---
Follow `skills/mention-triage/SKILL.md`, `skills/fastagent-positioning/SKILL.md`, and `skills/brand-voice/SKILL.md`.

1. If a specific tweet ID or X status URL is given below, call `x_get_thread` first to read both the parent post and existing replies (so you never repeat an existing comment). If no specific tweet is given, scan recent mentions (`"fastagent_sh" OR "fastagent.sh"`) and select the #1 highest-signal thread, then call `x_get_thread`.
2. Draft one sharp technical reply (110–220 chars, zero hashtags, zero unrequested links) that adds a concrete missing angle or edge-case question.
3. Call `x_publish_post` with `replyToTweetId` and the exact draft text so FastAgent pauses at `$0` idle for approval.

Target / instructions: $ARGUMENTS
