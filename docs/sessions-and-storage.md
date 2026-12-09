---
title: Sessions, Memory & Storage
description: "Persist durable agent conversations in SQLite WAL or shared PostgreSQL pools with single-writer consistency, session forking, and compaction."
status: current
---

# Sessions, Memory & Storage

FastAgent stores every conversation turn, tool result, approval interrupt, and `codemode` scratchpad entry outside the compute process. Sessions survive crashes, deploys, and `$0`-idle container suspends automatically.

```ts
import { openAgent, openPostgresDatabase } from "@fastagent-sh/fastagent";
import supportAgent from "@acme/support-agent";

const db = openPostgresDatabase({ url: process.env.DATABASE_URL! }, { max: 20 });

const agent = await openAgent(supportAgent, {
  name: "tenant-acme",
  database: db,
  secrets: { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY! },
});
```

## SQLite vs. PostgreSQL

| Storage | When to use | Configuration |
| --- | --- | --- |
| **SQLite WAL** *(default)* | Local development, CI tests, single-replica VPS, or Fly.io with `/data` volume | Automatic under `<root>/.state/` (`EXCLUSIVE` single-writer lock) |
| **Shared PostgreSQL** | Stateless containers (Kubernetes / Cloud Run / ECS), multi-tenant SaaS embedding, zero local disk | Set `FASTAGENT_DATABASE_URL` + `FASTAGENT_NAME`, or pass `openPostgresDatabase()` |

> [!NOTE]
> Multi-tenant hosts can multiplex hundreds of active tenant instances (~0.5 MB memory per tenant) over a single `openPostgresDatabase()` pool. Active instances batch lease renewals in one query and hand off ownership cleanly during rolling deploys without dropping in-flight turns.

## Caller-named conversations

For webhooks, Slack threads, or support tickets, pass a stable `conversation` string to `agent.invoke()` instead of tracking FastAgent session IDs yourself:

```ts
const reply = await agent.invoke(
  {
    conversation: "ticket:SUP-4821",
    content: "Summarize customer refund eligibility.",
    idempotencyKey: "webhook:evt_9912",
  },
  { wait: 120 },
);
```

FastAgent reuses the existing session mapped to `"ticket:SUP-4821"`, or creates one automatically on first contact.

## Forking & context compaction

- **Branching (`forkFrom`):** Call `agent.sessions.create({ forkFrom: { sessionId, entryId } })` to branch a conversation from any historical entry. Entries up to the fork point keep their original IDs, and `codemode` key-value state reconstructs cleanly to that exact point in time.
- **Compaction (`sessions.compact`):** Compact long conversations with optional `instructions` (`"Preserve all open PR numbers and pending approvals"`) to emit a durable `compaction` entry and reclaim context window space.

## Clean shutdown

Always call `await agent.close()` (and `await db.close()` when embedding) on `SIGTERM` so active turns drain and single-writer locks release immediately for incoming replicas.

## Next steps

- Embed multi-tenant agents inside your backend in [Embedding](embedding.md).
- Understand single-writer leases and crash recovery in [Technical Architecture](architecture.md).
- Configure stateless PostgreSQL containers in [Deploy](deploy.md).
