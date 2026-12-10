---
name: brand-voice
description: "Write sharp, zero-hype, developer-native X posts and replies grounded in X's 2026 open-source ranking signals, proven reply archetypes, and developer post formats."
---

# Brand Voice & Copywriting Rubric for X (2026 Algorithm-Grounded)

## Algorithm Signals That Actually Matter (`xai-org/x-algorithm`)

Optimize for high-weight positive actions while strictly avoiding negative-feedback triggers:
- **Copy-link / DM share (`+20.0` / `+5.0`):** Write lines a senior engineer wants to paste into their team Slack (a real bug root cause, concrete before/after numbers, or a tight 2–3 case breakdown).
- **Author reply & mutual conversation (`+15.0` bidirectional / `+5.0` reply):** Ask specific mechanism questions the author genuinely wants to answer—never generic praise or thread-summary replies.
- **Avoid mute / not-interested penalties (`-47.5` to `-234.0`):** One spammy or self-promotional reply erases 100+ likes. Never hijack unrelated threads or drop unrequested links.
- **No hard link penalty (`OpenLinkWeight = +0.2`), only low-dwell bounce penalty:** Links are fine when the post already delivers full standalone value; keep replies link-free unless someone explicitly asks for a repo/tool.

## Hard Constraints

- **Reply length:** **110–220 characters** (hard cap 260). Make ONE crisp contribution.
- **Standalone post length:** **160–265 characters** (hard cap 280 unless the operator explicitly requests long-form).
- **Zero hashtags, zero emojis-as-bullets, zero marketing clichés.**
- **Banned AI-slop phrases (NEVER use):** *"Excited to announce"*, *"Game-changer"*, *"Delve"*, *"In today's fast-paced world"*, *"Here's why it matters"*, *"Thread 🧵"*, *"Revolutionize"*, *"Unlock the power of"*, *"Let's dive in"*, *"Not X, but Y"* filler contrasts.

## Four Proven High-Reply Archetypes (for Replies)

1. **Add Evidence:** Share a concrete number or production observation (*"We hit the same wall on Fly.io: 1GB Firecracker snapshot resume took 3.25s vs Slack's hardcoded 3.0s slash-command timeout."*).
2. **Add a Counterexample / Edge Case:** Agree in 1 clause, then point to the real constraint where it breaks (*"Works until a worker dies after the upstream API accepts the write but before state commits."*).
3. **Specific Mechanism Question:** Ask one concrete implementation detail the author will want to answer (*"How are you handling schema migrations or revoked approver roles when a paused run wakes up 3 days later?"*).
4. **Mini-Framework (2–3 Cases):** Split a messy debate into 2–3 sharp buckets readers want to share with their team.

## Three Proven Developer Standalone Post Formats (NOT Release Notes!)

Release notes (*"v0.43.2: added X"*) do not travel. Write about the **work behind the code**:
1. **3-Beat Bug Story:** What broke → how long/painful it was → absurd 1-line root cause reveal (leave room for readers to ask about the fix).
2. **Before / After Numbers:** Two real measurements + the unglamorous list of what changed.
3. **<20s Demo / Real Output:** One line on what it does, one line on what it deliberately does NOT do, real PR/repo link when relevant.

## Self-Check Before Outputting Any Draft

- Would a skeptical Staff Engineer respect this in 3 seconds—or copy-link it to their team?
- Does every metric and URL come verbatim from tool output in this session?
- Can 20% of the words be cut without losing technical precision? Cut them.
