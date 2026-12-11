---
title: Embedding
description: "Embed compiled FastAgents in Node or Bun backends (Next.js, Hono, Express, Fastify) sharing your auth, tenancy, and shared PostgreSQL pool."
status: current
---

# Embedding

[← Docs](README.md) · **English** · [简体中文](zh-CN/embedding.md) · [日本語](ja/embedding.md)

Embed a compiled FastAgent directly inside your Node (`≥ 22.22`) or Bun (`≥ 1.4.4`) backend to keep your existing authentication, VPC, and shared database — while getting durable sessions, crash recovery, `$0`-idle HITL pauses, `codemode`, and resumable streaming out of the box.

```bash
npm i @fastagent-sh/fastagent
```

Compile your agent into a SemVer ESM package with `fastagent build` ([Packaging, Distribution & CI/CD](packaging-and-ci.md)), then import it in your host backend.

## Choose your embedding pattern

| Scenario | Recommended pattern |
| --- | --- |
| **Custom app routes or React UI behind your own auth** | Call `openAgent()` and stream via [`uiMessageStreamHandler` / `agUiHandler`](protocols.md) or `agent.messages.stream`. |
| **Multi-tenant BYOK / isolated SaaS in one process** | Share one `openPostgresDatabase()` pool across per-tenant `openAgent({ name, database })` handles. |
| **Mounting the full `/v1` Agent API inside an existing web server** | Call `const service = await agent.serve({ apiKeys, protocols: "all" })` and mount `service.fetch` in Next.js, Hono, Express, or Fastify. |

## 1. Open the agent

```ts
import { baseEnv, openAgent } from "@fastagent-sh/fastagent";
import copilot from "@acme/saas-copilot"; // compiled by `fastagent build`

const agent = await openAgent(copilot, {
  root: "/var/lib/myapp/copilot",
  secrets: {
    ANTHROPIC_API_KEY: vault.read("anthropic"),
    LINEAR_API_KEY: vault.read("linear"),
  },
  env: baseEnv(process.env),
  codemode: true,
});

// On shutdown: drains any served HTTP endpoints and releases storage locks/leases
await agent.close();
```

Key `openAgent(definition, options)` options:

- **`root` *(absolute; optional when using shared database storage without local disk tools)*:** Working directory and local SQLite root (`<root>/.state/`). Omit `root` completely when backed by shared PostgreSQL (`database` or `secrets.FASTAGENT_DATABASE_URL`) **and** either `codingTools: false` or a remote [cloud `sandbox`](sandboxes.md) is configured (without local `workspace` hooks).
- **`name`:** Instance name (required when using shared PostgreSQL).
- **`secrets`:** Sole secret source for `needs()`, MCP `${VAR}`, env-based model keys, cloud sandbox provider keys, and `OTEL_*` variables. `openAgent` **never** reads host `process.env`, `.env`, `.fastagent/`, or `~/.fastagent` implicitly.
- **`env`:** Sanitized base environment for spawned subprocesses (`bash`, skill scripts, `stdio` MCP). Defaults to `{}`; pass `baseEnv(process.env)` for `PATH`, `HOME`, locale, and proxy vars.
- **`model` / `harness` / `sandbox` / `codemode`:** Runtime overrides over `fastagent.config.ts`.
- **`database`:** `{ url }` or shared `openPostgresDatabase(...)` handle.
- **`layers`:** Ordered read-only [runtime context layers](secrets.md#runtime-context-layers-layers) (`instructions`, `skills`, `hideSkills`, `defaults`, `mcpServers`) overlaid broadest-to-narrowest over the artifact.
- **`verifyApproval`:** Host responder-authority callback invoked before resuming paused `awaiting_approval` calls ([HITL governance](human-in-the-loop.md#5-enforce-responder-authority-wake-re-verification-verifyapproval)).
- **`workspace`:** `{ hydrate?(ctx), flush?(ctx) }` object-storage sync hooks protected by single-writer ownership ([Sandboxes & isolation](sandboxes.md#5-durable-workspace-persistence-hooks-hydrate-flush)).

### Hosting multiple instances on one PostgreSQL pool

| Multi-tenant pattern | When to pick it | Wiring |
| --- | --- | --- |
| **Shared-key SaaS copilot (1 `openAgent()`)** | Tenants share model keys, MCP servers, and tools (`codingTools: false`) | Open **one** `openAgent()` per process, authorize `sessionId` ownership in your routes, and read `await sessionIdOf(api, context)` inside tools. |
| **BYOK / tenant-isolated SaaS (1 `openAgent()` per active tenant)** | Tenants bring own model/MCP keys, custom `layers`, or strict DB row isolation | Share one `openPostgresDatabase()` pool across per-tenant `openAgent({ name, database, layers, secrets })` handles. |

```ts
import { baseEnv, openAgent, openPostgresDatabase } from "@fastagent-sh/fastagent";
import copilot from "@acme/saas-copilot";

const db = openPostgresDatabase({ url: process.env.DATABASE_URL! }, { max: 20 });

const tenantA = await openAgent(copilot, {
  name: "tenant-acme", // no local `root` needed when codingTools: false or using a remote sandbox
  database: db,
  secrets: { ANTHROPIC_API_KEY: tenantSecrets.anthropic },
  env: baseEnv(process.env),
  layers: [{ id: "workspace:acme-sales", instructions: "Use ACME Sales terminology." }],
});

await tenantA.close(); // releases only tenant-acme's lease; keeps shared `db` pool open
await db.close(); // close once on process shutdown
```

Multi-tenant pool guarantees (reference host cache in [`examples/saas-copilot/server.ts`](../examples/saas-copilot/server.ts)):
- **Batched lease heartbeats:** Hundreds of active tenant leases (up to 500 per tick) renew in a single batched database query.
- **Zero-downtime rolling handoff:** During rolling deploys or replica shifts, an idle holder (`!agent.busy()`) yields ownership on the next tick instead of waiting out the full lease timeout, while active turns are never interrupted.
- **Host cache checklist:** Deduplicate concurrent `openAgent()` calls per tenant, check `agent.ready()` synchronously on cache hits, evict when `agent.closed` settles, and evict long-idle (`!agent.busy()`) handles via TTL/LRU.

## 2. Call the Agent API & live lifecycle hooks

`LocalAgent` implements the full [Agent API](agent-api.md) (`sessions`, `messages`, `invoke`, `invokeStream`) plus operational methods:

- **`agent.ready()` / `service.ready()`:** Synchronous readiness flag (`false` as soon as shutdown starts).
- **`agent.busy()`:** `true` only while a turn or remote login flow is actively running (`false` when idle or paused on `awaiting_approval` / `input_required`).
- **`await agent.updateSecrets(nextSecrets)`:** Atomically rotates `needs()` tools/providers, model env keys, HTTP MCP headers, and changed `stdio` MCP processes in place—without dropping storage leases or active SSE streams.
- **`agent.closed` / `await agent.close()`:** Clean shutdown and lease-loss notification.

To stream directly to `@ai-sdk/react` `useChat()`, `AG-UI 1.0`, or `A2A 1.0` clients, wrap `agent` with [`uiMessageStreamHandler`, `agUiHandler`, or `a2aHandler`](protocols.md). To offload `read`/`write`/`edit`/`bash` to cloud sandboxes (`E2B`, `Vercel`, `Modal`, `OpenSandbox`, `Cloudflare`, or custom `SandboxProvider`), pass `sandbox` to `openAgent` ([Sandboxes & isolation](sandboxes.md)).

## 3. Mount `service.fetch` in web frameworks

```ts
const service = await agent.serve({
  apiKeys: [process.env.AGENT_API_KEY!],
  remoteAuth: true, // optional: expose /v1/auth/*
  protocols: "all", // optional: expose /v1/{ui-stream,ag-ui,a2a} + /.well-known/agent-card.json
});
const { fetch: handler } = service;
```

Mount **before** any JSON body parser so `service.fetch` receives the unread request stream:

```ts
// Hono
app.mount("/agent", handler);

// Next.js App Router (app/agent/[...path]/route.ts)
const toAgent = (req: Request) => {
  const url = new URL(req.url);
  url.pathname = url.pathname.slice("/agent".length);
  return handler(new Request(url, req));
};
export { toAgent as GET, toAgent as POST, toAgent as PATCH, toAgent as DELETE };

// Express (register BEFORE express.json())
import { getRequestListener } from "@hono/node-server";
const listener = getRequestListener(handler, { overrideGlobalObjects: false });
app.use("/agent", listener);

// Fastify (keep request stream unread inside an encapsulated plugin)
await fastify.register(async (scope) => {
  scope.removeAllContentTypeParsers();
  scope.addContentTypeParser("*", (_req, payload, done) => done(null, payload));
  scope.all("/agent/*", (req, reply) => {
    reply.hijack();
    req.raw.url = req.raw.url!.slice("/agent".length);
    listener(req.raw, reply.raw);
  });
});
```

## Next steps

- Connect `useChat()`, `AG-UI 1.0`, or `A2A 1.0` over your embedded handle in [Frontend & Multi-Agent Protocols](protocols.md).
- Enforce responder RBAC on paused HITL tool calls in [Human-in-the-Loop (HITL) Governance](human-in-the-loop.md).
- Review multi-tenant PostgreSQL pooling and 500-tenant benchmarks in [Sessions, Memory & Storage](sessions-and-storage.md) and [Benchmarks & Cost Model](benchmarks.md).
