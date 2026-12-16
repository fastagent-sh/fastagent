---
title: Sessions, Memory & Storage
description: "Zero-config SQLite locally and Bring Your Own PostgreSQL (Neon, Supabase, AWS RDS, Cloud SQL) in production with single-writer consistency and forking."
status: current
---

# Sessions, Memory & Storage

[← Docs](README.md) · **English** · [简体中文](zh-CN/sessions-and-storage.md) · [日本語](ja/sessions-and-storage.md)

**Zero-config SQLite locally. Bring Your Own PostgreSQL in production.**

Local SQLite storage can span several databases under `<root>/.state/`. For example, `codemode` saves session values in `codemode.sqlite`. Copying only `agent.sqlite` can lose those values, pending approvals or request mappings. Close all writers cleanly before copying the complete state directory. Committed changes can still be in the write-ahead log (`-wal`); an integrity check on the main file alone cannot show whether it includes them. Protect the directory as sensitive data, back up workspace files separately and do not mix snapshots.

> [!WARNING]
> Restoring an older backup is different from restarting with current state. Keep clients disconnected until you reconcile later work and external effects. With `pi-durable`, session and message IDs issued after the backup can be reused for different work. Do not replay saved requests or controls against the restored copy based on those IDs alone.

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
> Multi-tenant hosts can multiplex hundreds of active tenant instances (~0.3 MB memory per tenant) over a single `openPostgresDatabase()` pool. Active instances batch lease renewals in one query and hand off ownership cleanly during rolling deploys without dropping in-flight turns.

## Bring Your Own PostgreSQL (Neon, Supabase, AWS RDS)

FastAgent connects over a standard `pg` pool (`FASTAGENT_DATABASE_URL`), so it works out of the box with **Neon**, **Supabase**, **AWS RDS / Aurora**, **Google Cloud SQL**, **Railway Postgres**, or self-hosted PostgreSQL—sharing your existing application database with zero extra state service to operate:

```bash
# Works with any standard PostgreSQL connection string (Neon, Supabase, RDS, Railway, self-hosted)
export FASTAGENT_DATABASE_URL="postgres://user:pass@ep-cool-branch.us-east-2.aws.neon.tech/neondb?sslmode=require"
export FASTAGENT_NAME="support-agent"
npx @fastagent-sh/fastagent start ./dist
```

For **AWS RDS / Aurora IAM authentication** (short-lived rotating tokens), pass an async `password` callback to `openPostgresDatabase()`:

```ts
import { openPostgresDatabase } from "@fastagent-sh/fastagent";

const db = openPostgresDatabase({
  url: process.env.DATABASE_URL!,
  password: async () => process.env.RDS_IAM_TOKEN ?? "",
});
```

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

- **Branching (`forkFrom`):** Call `agent.sessions.create({ forkFrom: { sessionId, entryId } })` to branch a conversation from any historical entry. For `codemode`, omitting `entryId` copies current scratchpad values. Specifying it rebuilds values from recorded tool results. A crash between a scratchpad write and its result, or a missing scratchpad database, can make these paths disagree even at the same entry.
- **Compaction (`sessions.compact`):** Compact long conversations with optional `instructions` (`"Preserve all open PR numbers and pending approvals"`) to emit a durable `compaction` entry and reclaim context window space.

## Clean shutdown

Always call `await agent.close()` (and `await db.close()` when embedding) on `SIGTERM` so active turns drain and single-writer locks release immediately for incoming replicas.

## Next steps

- Embed multi-tenant agents inside your backend in [Embedding](embedding.md).
- Understand single-writer leases and crash recovery in [Technical Architecture](architecture.md).
- Configure stateless PostgreSQL containers in [Deploy](deploy.md).
