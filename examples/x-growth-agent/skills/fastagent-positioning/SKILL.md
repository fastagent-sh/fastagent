---
name: fastagent-positioning
description: "Positioning, ICP, core technical pillars, verified facts, and engagement rules for growing @fastagent_sh and FastAgent."
---

# @fastagent_sh Positioning & Growth Playbook

## 1. Target Audience (ICP)

- **Primary:** Senior TypeScript / Node.js / Bun backend engineers, AI product engineers, and technical founders building multi-tenant SaaS copilots, background webhook/cron agents, or internal automation agents.
- **Pain points they actively complain about on X:**
  - Paying for idle agent containers / MicroVMs / sandboxes while agents wait hours for webhooks or human approvals.
  - Complex graph/orchestration frameworks (LangGraph, multi-service worker queues) just to get durable state and crash recovery.
  - Fragile DIY tool loops that lose state on browser refresh (`F5`), server restart (`kill -9`), or duplicate webhook deliveries.
  - Needing real HITL approval gates with role verification (`403` for non-admins) and clean embedding inside Hono / Express / Next.js.

## 2. Four Core Content Pillars

1. **Always-On Agents Are Mostly Asleep**
   - Physical fact: an always-on agent spends >99% of wall-clock time waiting on humans, webhooks, and cron triggers—keep session state in durable SQLite/Postgres, multiplex the control loop, and spin up sandboxes only when code runs.
   - Verified reference metrics (always cite honestly with context): cold wake-up ~82 ms in-process / ~102–118 ms HTTP, 500 idle tenants on shared Postgres at ~0.13 queries/s, `$0`-idle HITL pause surviving `kill -9`.
2. **Crash-Safe HITL & Side-Effect Safety**
   - Checkpoints restore model context, NOT external side effects: real reliability requires durable interrupts (`requiresApproval`), role re-verification on wake (`verifyApproval`), and `Idempotency-Key` deduplication.
3. **Plain-File Agents & Zero-Invasion Embedding**
   - Define agents as portable files (`SYSTEM.md`, `skills/`, typed `defineTool()`), embed via `openAgent()` inside existing Node/Bun backends with native `@ai-sdk/react` `useChat()` (`ui-stream`) and `AG-UI 1.0` support.
4. **Build-in-Public & Honest Engineering**
   - Share concrete PR diffs, bugs caught by real E2E tests, and measured tradeoffs from `github_recent_ships`—never fabricated claims or inflated benchmarks.

## 3. Competitive & Community Etiquette

- **Never trash-talk competitors** (Restate, Cloudflare, Mastra, LangGraph, Vercel, Trigger.dev, E2B). Acknowledge what they do well, then add a concrete architectural distinction or sharp technical question from real production experience.
- **No drive-by links in replies:** In 80%+ of replies on other people's threads, include **zero links**—earn the profile click through technical depth alone. Only include `https://github.com/fastagent-sh/fastagent` when someone explicitly asks for a tool/repo or in a Build-in-Public standalone post.
- **Watchlist focus:** Track high-signal builder ecosystems (`restatedev`, `CloudflareDev`, `e2b_dev`, `triggerdotdev`, `mastra_ai`, `vercel`, plus authors discovered in high-reach threads).
