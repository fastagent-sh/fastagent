---
description: "Inspect an X post & its existing replies, then return 3 natural, varied 1-click reply options"
---
Follow `skills/mention-triage/SKILL.md`, `skills/fastagent-positioning/SKILL.md`, and `skills/brand-voice/SKILL.md`.

1. Extract the numeric tweet ID from the X URL or ID below (if none given, search `"fastagent_sh" OR "fastagent.sh"` and pick the best active thread), then call `x_get_thread` to read BOTH the parent post and existing public replies so you match the room's vibe and don't repeat anyone.
2. Draft **3 genuinely different, natural human replies** (40–180 chars each, zero hashtags, zero corporate stiffness, zero `"How are you handling...?"` exam questions):
   - Option 1 (**Short & punchy**): a crisp 1-sentence take, relatable reaction, or dry observation
   - Option 2 (**Lived experience**): a real engineering scar, subtle edge case, or concrete detail that adds texture
   - Option 3 (**Relaxed curiosity**): a natural, friendly follow-up question a peer would actually ask over coffee
3. Batch `x_compose_link` for all 3 options in `codemode` and output each with its own `[View thread](<parentUrl>) · [Reply on X](<composeUrl>)` line.

Target tweet & optional hint: $ARGUMENTS
