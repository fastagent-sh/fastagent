---
title: Overview
description: "Ship durable, production-grade AI agents in TypeScript. Built-in human-in-the-loop approvals, isolated sandboxes, agent skills & MCP, and resumable streams — embed it in your app, self-host over HTTP for any stack, or scale to zero on any cloud."
status: current
---

# Overview

**Ship durable, production-grade AI agents in TypeScript.**

Built-in human-in-the-loop approvals, isolated sandboxes, agent skills & MCP, and resumable streams. Embed it in your app, self-host over HTTP for any stack, or scale to zero on any cloud.

FastAgent is **server-grade agent infrastructure** — built for real backend applications and cloud services, **not** weekend toy loops, laptop CLI coding agents, or desktop chat clients. Unlike closed vendor clouds that lock you into one model and host, or heavy state-machine graph DSLs (`StateGraph` boilerplate + external queues), FastAgent turns an open-standard directory (`SYSTEM.md`, `AGENTS.md`, `skills/`, `.mcp.json`, typed TypeScript tools) into a deterministic production service behind one contract, the [Agent API](agent-api.md).

## Two immediate paths to production

1. **Coding-agent folder to durable production service in 5 minutes (Zero DSL).** Plain Markdown instructions, AAIF `Agent Skills`, `.mcp.json`, and typed TypeScript tools (`defineTool`) compile via `fastagent build` into a versioned ESM package with deterministic `--json` CI gates (`fastagent deploy check`), crash-recoverable sessions, idempotent `POST /v1/invoke` webhooks, `$0`-idle [human-in-the-loop approvals](human-in-the-loop.md), optional QuickJS-WASM [`codemode`](configuration.md#codemode-tool-aggregation) batching, and isolated [local OS or cloud microVM sandboxes](sandboxes.md).
2. **Zero-invasion embedding in existing Node/Bun & PostgreSQL backends (`openAgent()`).** Drop a compiled agent directly into Next.js, Hono, Express, or Fastify. Keep your existing authentication, VPC, and `pg` connection pool (`openPostgresDatabase()` coalesces up to 500 tenant leases per query with cooperative idle handoff)—no Python sidecar, no second session database, and no single-cloud lock-in.

## How an agent is structured

Any directory with AAIF open-standard `AGENTS.md`, `skills/<name>/SKILL.md`, or `.mcp.json` runs and builds out of the box. Add `fastagent.config.ts` and `src/tools/` as needed:

```text
my-agent/
├── AGENTS.md             # AAIF open-standard standing rules (re-read on every message)
├── SYSTEM.md             # optional system prompt (re-read on every message)
├── .mcp.json             # optional AAIF MCP servers (stdio or Streamable HTTP with ${VAR} secrets)
├── fastagent.config.ts   # optional defineAgent({ model, harness, sandbox, codingTools, codemode, providers, mcpServers, starters })
├── package.json          # required when compiling TypeScript in fastagent.config.ts or src/tools/
├── skills/               # optional AAIF Agent Skills (skills/<name>/SKILL.md), loaded progressively or via /skill:<name>
├── prompts/              # optional prompt templates (prompts/<name>.md), callable via /<name>
├── src/tools/            # optional typed TypeScript tools (defineTool, requiresApproval, api.requestInput, needs())
├── .env                  # git-ignored local secrets (excluded from dist/ and container images)
└── .fastagent/           # git-ignored local runtime instances (dev/, start/)
```

## Four orthogonal axes (`Contract × Harness × Sandbox × Host`)

Swap any axis without rewriting your agent or caller code:

| Axis | Built-in options | Guarantees |
| --- | --- | --- |
| **1. Wire Contract** | [Agent API](agent-api.md) (`@fastagent-sh/client`) + stateless [`ui-stream`, `AG-UI 1.0`, `A2A 1.0`](protocols.md) | Zero-Node-dep client; idempotent sends, resumable SSE cursors (`after`), durable HITL interrupts & resume |
| **2. Runtime Harness** | `pi-durable` *(default)* or `@fastagent-sh/harness-dsh` (`--harness dsh`) | 100% conformance parity across harnesses; disjoint table namespaces (`durable_*` vs `dsh_*`) sharing credentials & conversations |
| **3. Execution Sandbox** | `"off"` *(container default)*, `codingTools: false`, local OS (`workspace` / `read-only`), or [5 cloud MicroVMs](sandboxes.md) (`e2b`, `vercel`, `modal`, `opensandbox`, `cloudflare`) | Fail-closed confinement; sanitized subprocess `env`; zero `.env*` or control-plane credential leakage into sandboxes |
| **4. State & Host** | Local SQLite or shared PostgreSQL; embedded `openAgent()`, stateless PG containers, scale-to-zero Fly.io / Railway, or [AWS Bedrock AgentCore](deploy.md#track-3-amazon-bedrock-agentcore-microvms) | Single-writer fencing, live `agent.updateSecrets()` rotation, runtime [`layers`](configuration.md#runtime-context-layers) overlays, and zero-content OTLP tracing |

## Pick your production topology

| Scenario | Recommended topology | Why it fits |
| --- | --- | --- |
| **B2B SaaS copilot** (embedded in your app) | `openAgent()` + shared `openPostgresDatabase()` + `codingTools: false` + [`ui-stream` / `AG-UI 1.0`](protocols.md) | Reuses your auth and Postgres pool (up to 500 tenant leases/query); zero extra services |
| **Background ops / GTM / research agent** (webhooks, cron, human approvals) | Scale-to-zero container (Fly.io / Railway) or stateless PG container + `POST /v1/invoke` + `codemode: true` + `requiresApproval` | Sleeps at `$0` compute between triggers and while awaiting human approval; batches multi-hop reads in QuickJS-WASM |
| **Multi-tenant cloud coding / shell agent** | Rootless `openAgent()` + PostgreSQL + cloud `sandbox` (`"e2b"` / `"vercel"` / `"modal"`) | Offloads `read`/`write`/`edit`/`bash` to isolated per-tenant MicroVMs with zero local disk or host secret exposure |
| **Regulated enterprise workload** (HIPAA / SOC 2 / FedRAMP) | `@fastagent-sh/fastagent/agentcore` + `@fastagent-sh/client/agentcore` (SigV4) + Aurora/RDS PostgreSQL | Per-session AWS MicroVM isolation behind IAM SigV4 with zero agent or caller rewrites |

## Clean ecosystem boundaries

FastAgent stays focused as a minimal, rock-solid runtime narrow waist:

| Concern | How it connects |
| --- | --- |
| **Chat channels & custom UIs** | Slack, Feishu/Lark, Telegram, React `useChat()`, and multi-agent approval inboxes connect externally over `@fastagent-sh/client` or [`AG-UI 1.0`](protocols.md)—never inside the runtime. |
| **External SaaS & data catalogs** | Connect progressive remote HTTP [MCP gateways](mcp.md) (such as 4-meta-tool capability catalogs with scoped credentials) via `.mcp.json` or runtime `layers`—keeping third-party OAuth vaults out of the runtime. |
| **Team & Workspace inheritance** | Control planes flatten `Team -> Workspace` instructions, skills, defaults, and MCP servers into ordered read-only [`layers`](configuration.md#runtime-context-layers) passed to `openAgent({ layers })`—keeping Org/RBAC tables out of the kernel. |
| **End-user auth, tenancy & billing** | One FastAgent instance is one trust domain. Your backend or cloud control plane owns user authentication, session ownership checks, and billing. |

## How FastAgent compares

FastAgent is a focused runtime layer rather than a frontend SDK or closed cloud:

| Category | Typical strength | When FastAgent is the better fit (or pairs with it) |
| --- | --- | --- |
| **Vercel AI SDK (`ai` / `useChat`)** | First-class React chat hooks and streaming primitives | **Pair them:** keep `@ai-sdk/react` `useChat()` on the frontend and expose FastAgent via `@fastagent-sh/client/ui-stream` to add durable Postgres sessions, single-writer fencing, `$0`-idle HITL approvals, `codemode`, and sandboxes. |
| **Graph / workflow frameworks (LangGraph, etc.)** | Explicit custom DAG control flow and step-level routing | Choose FastAgent when you want plain Markdown (`SYSTEM.md`, `skills/`) + typed `defineTool()` modules compiled as SemVer npm packages without maintaining state-graph DSLs or external checkpointer glue. |
| **Hosted vendor agent clouds** | Managed quick demos tied to one model or cloud | Choose FastAgent when you need self-hosting, existing VPC/PostgreSQL integration, multi-model / local vLLM flexibility, or zero-rewrite portability from Fly.io to AWS Bedrock AgentCore. |
| **Local CLI coding agents** | Interactive developer terminal sessions | Choose FastAgent for headless production services: multi-caller HTTP/SSE APIs, webhook `Idempotency-Key` deduplication, RBAC `verifyApproval`, and multi-tenant lease pools. |

## Next steps

- Build and approve your first agent in 5 minutes: [Quickstart](quickstart.md)
- Hand your coding agent the full build workflow: [Agent development guide](ai-start.md)
- Add `$0`-idle approvals and `verifyApproval` rules: [Human-in-the-loop governance](human-in-the-loop.md)
- Embed in Node/Bun & PostgreSQL or deploy to containers / AgentCore: [Embedding](embedding.md) · [Deploy](deploy.md)
