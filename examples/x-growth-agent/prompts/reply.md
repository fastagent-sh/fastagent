---
description: "Inspect an X post & its existing replies, then return 3 distinct 1-click reply options"
---
Follow `skills/mention-triage/SKILL.md`, `skills/fastagent-positioning/SKILL.md`, and `skills/brand-voice/SKILL.md`.

1. Extract the numeric tweet ID from the X URL or ID below (if none given, search `"fastagent_sh" OR "fastagent.sh"` and pick the highest-signal thread), then call `x_get_thread` to read BOTH the parent post and existing public replies so you never repeat an existing comment.
2. Draft **3 genuinely distinct reply options** (110–220 chars each, zero hashtags, zero unrequested links unless explicitly asked):
   - Option 1 (`[Mechanism Question]`): a sharp implementation question the author genuinely wants to answer
   - Option 2 (`[Add Evidence]`): a concrete observation, number, or real-world engineering lesson
   - Option 3 (`[Counterexample]` or `[Mini-Framework]`): an edge case or crisp 2–3 case breakdown
3. Batch `x_compose_link` for all 3 options in one `codemode` turn and output each option with its own `[View thread](<parentUrl>) · [Reply on X](<composeUrl>)` line. Do NOT call `x_publish_post` unless explicitly asked to auto-publish.

Target tweet & optional angle: $ARGUMENTS
