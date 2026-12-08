---
title: Overview
description: "Ship durable, production-grade AI agents in TypeScript. Built-in Human-in-the-Loop (HITL), isolated sandboxes, agent skills & MCP, and resumable streams — embed it in your app, self-host over HTTP for any stack, or scale to zero on any cloud."
status: current
---

# Overview

**Ship durable, production-grade AI agents in TypeScript.**

Built-in Human-in-the-Loop (HITL), isolated sandboxes, agent skills & MCP, and resumable streams. Embed it in your app, self-host over HTTP for any stack, or scale to zero on any cloud.

FastAgent is **server-grade agent infrastructure** built for production backend applications and cloud services. Instead of locking you into one model and host or requiring hand-wired state-graph DSLs (`StateGraph` boilerplate + external queues), FastAgent turns an open-standard directory (`SYSTEM.md`, `AGENTS.md`, `skills/`, `.mcp.json`, typed TypeScript tools) into a durable production service behind one contract, the [Agent API](agent-api.md), across **OpenAI, Anthropic, Gemini, DeepSeek, and local models**.

## Two immediate paths to production

1. **Agent directory to durable production service in 5 minutes (Zero DSL).** Plain Markdown instructions, AAIF `Agent Skills`, `.mcp.json`, and typed TypeScript tools (`defineTool`) compile via `fastagent build` into a versioned npm package with deterministic `--json` CI gates (`fastagent deploy check`), crash-recoverable sessions, idempotent `POST /v1/invoke` webhooks, `$0`-idle [HITL pauses](human-in-the-loop.md), safe single-turn [`codemode`](configuration.md#codemode-tool-aggregation) tool batching, and [isolated local or cloud sandboxes](sandboxes.md).
2. **Zero-invasion embedding in existing Node/Bun backends (`openAgent()`).** Drop a compiled agent directly into Next.js, Hono, Express, or Fastify. Keep your existing authentication, VPC, and shared database connection pool (such as PostgreSQL) with rolling-deploy handoff — no Python sidecar, no second session store, and no single-cloud lock-in.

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

## Four decoupled layers (swap any layer independently)

FastAgent separates protocol, execution loop, sandboxing, and state/hosting so you can swap any layer without rewriting your agent or caller code:

| Layer | Design contract | Built-in options today |
| --- | --- | --- |
| **1. Wire Contract** | One schema-backed HTTP/SSE and in-process contract with idempotent sends, resumable SSE streams (`?after=`), and durable HITL interrupts | [Agent API](agent-api.md) (`@fastagent-sh/client`) + zero-Node-dep protocol adapters ([`useChat`, `AG-UI 1.0`, `A2A 1.0`](protocols.md)) |
| **2. Runtime Harness** | Pluggable execution loop with 100% Agent API, HITL, `codemode`, and sandbox parity | `pi-durable` *(default)* or `@fastagent-sh/harness-dsh` (`--harness dsh`) |
| **3. Execution Sandbox** | Unified `SandboxProvider` boundary that confines tool execution and keeps runtime secrets out of sandboxes | `"off"`, `codingTools: false`, local OS (`workspace` / `read-only`), [cloud sandboxes](sandboxes.md) (`e2b`, `vercel`, `modal`, `opensandbox`, `cloudflare`), or custom `SandboxProvider` |
| **4. State & Hosting** | Externalized durable state with single-writer consistency, live secret rotation (`updateSecrets()`), context [`layers`](configuration.md#runtime-context-layers), and privacy-safe OpenTelemetry tracing | Local SQLite or shared PostgreSQL; embedded `openAgent()`, stateless containers, Fly.io / Railway scale-to-zero, or [AWS Bedrock AgentCore](deploy.md#track-3-amazon-bedrock-agentcore-microvms) |

## Pick your deployment pattern

| Scenario | Recommended setup | Why it fits |
| --- | --- | --- |
| **B2B SaaS copilot** (embedded in your app) | `openAgent()` + shared durable state + `codingTools: false` + [`ui-stream` / `AG-UI 1.0`](protocols.md) | Reuses your auth and database pool across many active tenants with zero extra services |
| **Background ops / GTM / research agent** (webhooks, cron, HITL) | Scale-to-zero or stateless container + `POST /v1/invoke` + `codemode: true` + `requiresApproval` | Sleeps at `$0` compute between triggers and while awaiting HITL input; batches multi-hop reads in one turn |
| **Multi-tenant cloud coding / shell agent** | Stateless `openAgent()` + shared durable state + cloud `SandboxProvider` (`e2b` / `vercel` / `modal` / etc.) | Offloads `read`/`write`/`edit`/`bash` to isolated per-tenant sandboxes with zero local disk or host secret exposure |
| **Regulated enterprise workload** (HIPAA / SOC 2 / FedRAMP) | `@fastagent-sh/fastagent/agentcore` + `@fastagent-sh/client/agentcore` (SigV4) + shared durable state | Per-session AWS isolation behind IAM SigV4 with zero agent or caller rewrites |

## Clean ecosystem boundaries

FastAgent stays focused on the durable runtime layer and keeps application concerns outside the kernel:

| Concern | How it connects |
| --- | --- |
| **Chat channels & custom UIs** | Slack, Feishu/Lark, Telegram, React `useChat()`, and multi-agent HITL inboxes connect externally over `@fastagent-sh/client` or [`AG-UI 1.0`](protocols.md) — never inside the runtime. |
| **External SaaS & data catalogs** | Connect progressive remote HTTP [MCP gateways](mcp.md) via `.mcp.json` or runtime `layers` — keeping third-party OAuth vaults out of the runtime. |
| **Team & Workspace inheritance** | Your backend flattens `Team -> Workspace` instructions, skills, defaults, and MCP servers into ordered read-only [`layers`](configuration.md#runtime-context-layers) passed to `openAgent({ layers })` — keeping Org/RBAC tables out of the runtime. |
| **End-user auth, tenancy & billing** | One FastAgent instance is one trust domain. Your backend owns user authentication, session ownership checks, and billing. |

## How FastAgent compares

FastAgent is a focused runtime layer rather than a frontend SDK or closed cloud:

| Category | Typical strength | When FastAgent is the better fit (or pairs with it) |
| --- | --- | --- |
| **Vercel AI SDK (`ai` / `useChat`)** | First-class React chat hooks and streaming primitives | **Pair them:** keep `@ai-sdk/react` `useChat()` on the frontend and expose FastAgent via `@fastagent-sh/client/ui-stream` to add durable sessions, single-writer consistency, `$0`-idle HITL pauses, `codemode`, and isolated sandboxes. |
| **Graph / workflow frameworks (LangGraph, etc.)** | Explicit custom DAG control flow and step-level routing | Choose FastAgent when you want plain Markdown (`SYSTEM.md`, `skills/`) + typed `defineTool()` modules compiled as SemVer npm packages without maintaining state-graph DSLs or external checkpointer glue. |
| **Hosted vendor agent clouds** | Managed quick demos tied to one model or cloud | Choose FastAgent when you need self-hosting, existing VPC/database integration, freedom across OpenAI / Anthropic / Gemini / DeepSeek / local vLLM & Ollama, or zero-rewrite portability across clouds. |
| **Local CLI coding agents** | Interactive developer terminal sessions | Choose FastAgent for headless production services: multi-caller HTTP/SSE APIs, webhook `Idempotency-Key` deduplication, RBAC `verifyApproval`, and multi-tenant shared backends. |

## Next steps

- Build and test your first HITL-gated agent in 5 minutes: [Quickstart](quickstart.md)
- Hand your coding agent the full build workflow: [Agent development guide](ai-start.md)
- Add `$0`-idle HITL pauses and `verifyApproval` rules: [HITL governance](human-in-the-loop.md)
- Embed in Node/Bun backends or deploy to containers / AgentCore: [Embedding](embedding.md) · [Deploy](deploy.md)
