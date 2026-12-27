---
title: Sessions, Memory & Storage
description: "Zero-config SQLite locally and Bring Your Own PostgreSQL (Neon, Supabase, AWS RDS, Cloud SQL) in production with single-writer consistency and forking."
status: current
---

# Sessions, Memory & Storage

[← Docs](README.md) · **English** · [简体中文](zh-CN/sessions-and-storage.md) · [日本語](ja/sessions-and-storage.md)

**Zero-config SQLite locally. Bring Your Own PostgreSQL in production.**

Local SQLite storage can span several databases under `<root>/.state/`. Copying only `agent.sqlite` can lose pending approvals or request mappings.

An instance with a separate Code Mode store (`codemode.sqlite` or PostgreSQL rows in `fastagent_codemode_store`) cannot be opened. Preserve that instance and choose a different root or database instance name. FastAgent does not import or erase separate program state.

DSH requires SQLite schema 2 or PostgreSQL schema 3. Do not open an older database with this adapter. Keep the original database intact and use a fresh SQLite root or a separate PostgreSQL database. A different instance name does not change a shared database's schema.

Before copying state, [review stored logins](#provider-logins-during-a-move) and close all writers cleanly. Keep the work databases together. Committed changes can still be in the write-ahead log (`-wal`); an integrity check on the main file alone cannot show whether it includes them. Protect the directory as sensitive data, back up workspace files separately and do not mix snapshots.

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

## Inspecting existing work

For a running service, use the [Agent API](agent-api.md) or explicitly target the [remote](remotes.md) with `fastagent session list --remote prod` or `fastagent interrupt list --remote prod`. Check whether your host starts a worker on incoming requests. Local `fastagent info` reports project configuration, not saved work.

- **Local commands can run project code.** Without a matching running service, session and interrupt reads can load source and call factories even when required values are missing. Local `session export` also loads source before using a discovered local service.
- **Opening storage can write.** The CLI holds unfinished turns, but opening Pi storage can reset interrupted tasks to pending. PostgreSQL inspection can acquire a writer lease or initialize a new instance name. Check the target and harness first. For forensic work, preserve the complete original state and examine an isolated copy.
- **Check the evidence.** A missing local database can produce an empty list. A stopped DSH session can appear idle with unfinished messages. Missing auxiliary databases can hide approvals or queued work. Do not resubmit based on the list alone.
- **Exports are sensitive.** Export combines agent information, a session and paged entries. It can check provider authentication and is not an atomic backup. Redaction cannot guarantee removal of all sensitive content. Review before sharing.

## Provider logins during a move

The current release can persist [provider logins](remotes.md#remote-model-provider-authentication) in `.state/credentials.sqlite` or PostgreSQL `fastagent_credentials`. A stored login can take precedence over a new provider environment variable. Treat backups as sensitive, especially when no `FASTAGENT_CREDENTIALS_KEY` was configured.

Before transferring data or starting a replacement, verify the intended provider account, stored logins, fallback credentials and encryption key. Startup can resume work immediately. If a login must not move, remove it through the authorized service before taking the snapshot or sharing the database. Verify the remaining credential sources. Logout does not revoke a grant at the provider.

## SQLite vs. PostgreSQL

| Storage | When to use | Configuration |
| --- | --- | --- |
| **SQLite WAL** *(default)* | Local development, CI tests, single-replica VPS, or Fly.io with `/data` volume | Automatic under `<root>/.state/` (`EXCLUSIVE` single-writer lock) |
| **Shared PostgreSQL** | Shared session storage for containers and multi-tenant applications. [Persist workspace files separately](deploy.md#track-1-stateless-postgresql-containers-kubernetes-cloud-run-ecs). | Set `FASTAGENT_DATABASE_URL` + `FASTAGENT_NAME`, or pass `openPostgresDatabase()` |

> [!NOTE]
> Multiple instances can share an `openPostgresDatabase()` pool. Size the pool for your workload and test writer handoff with in-flight work. See [benchmark conditions](benchmarks.md#reference-environment).

## Bring Your Own PostgreSQL (Neon, Supabase, AWS RDS)

For PostgreSQL, conversation bindings and human decisions use the same writer authority as the selected harness. After takeover a previous worker cannot commit these writes. Custom PostgreSQL harnesses must expose `workWriter` on their storage handle. This does not coordinate different harnesses or protect external files.

FastAgent uses a standard `pg` pool. Configure `FASTAGENT_DATABASE_URL` for your PostgreSQL service and verify connectivity, permissions and TLS settings from the deployed worker:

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

- **Branching (`forkFrom`):** Call `agent.sessions.create({ forkFrom: { sessionId, entryId } })` to branch at a historical entry. Pi Durable stores Code Mode values in its native conversation history. The child sees committed values at the selected cut. DSH program variables are not saved or forked.
- **Compaction (`sessions.compact`):** Compact long conversations with optional `instructions` (`"Preserve all open PR numbers and pending approvals"`) to emit a durable `compaction` entry and reclaim context window space. On DSH, `sessions.cancel` also stops active manual compaction, even if there are no message IDs to return. DSH uses a model call and can decline when there is no answered history or the checkpoint would not shrink the context. In that case, the original context stays available. A summary can omit details. Check the original entries when exact wording matters.

## Clean shutdown

When embedding, stop sending new work, call `await agent.close()` on shutdown, then close any database pool you own. Closing just the HTTP service returned by `agent.serve()` leaves the local agent running.

On `SIGTERM`, `fastagent start` allows up to 10 seconds for active work to settle, with a 15-second limit for the whole shutdown. Work can advance during that window, including a queued follow-up. Closing a worker does not cancel the session. Reopening can repeat an interrupted model request. Check the original message before sending new input.

## Next steps

- Embed multi-tenant agents inside your backend in [Embedding](embedding.md).
- Understand single-writer leases and crash recovery in [Technical Architecture](architecture.md).
- Configure stateless PostgreSQL containers in [Deploy](deploy.md).
