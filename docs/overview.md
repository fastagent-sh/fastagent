---
title: Overview
description: "Ship durable, production-grade AI agents in TypeScript with HITL, isolated sandboxes, skills & MCP, and resumable streams — embed or scale to zero."
status: current
---

# Overview

[← Docs](README.md) · **English** · [简体中文](zh-CN/overview.md) · [日本語](ja/overview.md)

**Ship durable, production-grade AI agents in TypeScript.**

Embed a TypeScript agent in your app or serve it over HTTP. Choose where to run tools and store work. Suspension, wake-up and billing depend on the host.

FastAgent is **server-grade agent infrastructure** built for production backend applications and cloud services. Instead of locking you into one model and host or requiring hand-wired state-graph DSLs (`StateGraph` boilerplate + external queues), FastAgent turns an open-standard directory (`SYSTEM.md`, `AGENTS.md`, `skills/`, `.mcp.json`, typed TypeScript tools) into a durable production service behind one contract, the [Agent API](agent-api.md), across **OpenAI, Anthropic, Gemini, DeepSeek, and local models**.

## Two immediate paths to production

1. **Self-host a service.** [Build an agent package](packaging-and-ci.md), configure the model and tools, and serve it over the [Agent API](agent-api.md).
2. **Embed in a backend.** Import the package in a Node.js or Bun app and call [`openAgent()`](embedding.md). Keep your existing application authentication and resource bindings.

## How an agent is structured

Any directory with AAIF open-standard `AGENTS.md`, `skills/<name>/SKILL.md`, or `.mcp.json` runs and builds out of the box. Add `fastagent.config.ts` and `src/tools/` as needed:

```text
my-agent/
├── AGENTS.md             # AAIF open-standard standing rules (re-read on every message)
├── SYSTEM.md             # optional system prompt (re-read on every message)
├── .mcp.json             # optional AAIF MCP servers (stdio or Streamable HTTP with ${VAR} secrets)
├── fastagent.config.ts   # optional defineAgent({ model, harness, sandbox, codingTools, piCodemode, dshPtc, providers, mcpServers, starters })
├── package.json          # required when compiling TypeScript in fastagent.config.ts or src/tools/
├── skills/               # optional AAIF Agent Skills (skills/<name>/SKILL.md), loaded progressively or via /skill:<name>
├── prompts/              # optional prompt templates (prompts/<name>.md), callable via /<name>
├── src/tools/            # optional typed TypeScript tools (defineTool, requiresApproval, api.requestInput, needs())
├── .env                  # git-ignored local secrets (excluded from dist/ and container images)
└── .fastagent/           # git-ignored local runtime instances (dev/, start/)
```

## Four runtime layers

The caller uses a common interface. Before [changing hosts](packaging-and-ci.md#moving-an-agent-between-hosts), check which resources and behavior the program depends on:

| Layer | Design contract | Built-in options today |
| --- | --- | --- |
| **1. Wire Contract** | One schema-backed HTTP/SSE and in-process contract with idempotent sends, [session entry replay](agent-api.md#streaming-and-reconnection) (`?after=`), and durable HITL interrupts | [Agent API](agent-api.md) (`@fastagent-sh/client`) + edge-ready protocol adapters ([`useChat`, `AG-UI 1.0`, `A2A 1.0`](protocols.md)) |
| **2. Runtime Harness** | Model loop, tool execution and native history | `pi-durable` (default) or [DSH](configuration.md#harness-and-sandbox-selection) |
| **3. Execution Sandbox** | Execution location and access controls for built-in coding tools | Host execution, local OS sandbox or a [sandbox provider](sandboxes.md) |
| **4. State & Hosting** | Externalized durable state with single-writer consistency, live secret rotation (`updateSecrets()`), context [`layers`](configuration.md#runtime-context-layers), and optional OpenTelemetry tracing | Local SQLite or shared PostgreSQL; embedded `openAgent()`, stateless containers, Fly.io / Railway scale-to-zero, or [AWS Bedrock AgentCore](deploy.md#track-3-amazon-bedrock-agentcore-microvms) |

## Pick your deployment pattern

| Scenario | Recommended setup | Why it fits |
| --- | --- | --- |
| **B2B SaaS copilot** (embedded in your app) | `openAgent()` + shared durable state + `codingTools: false` + [`ui-stream` / `AG-UI 1.0`](protocols.md) | Reuses your application authentication and database pool |
| **Background work** (webhooks, cron, reviews) | External scheduler + `POST /v1/invoke` + [approvals](human-in-the-loop.md) | The host decides when to run the worker and how to wake it |
| **Multi-tenant coding agent** | Separate instances and isolated tool environments | Retain or synchronize workspace files separately from session storage |
| **Regulated enterprise workload** (HIPAA / SOC 2 / FedRAMP) | `@fastagent-sh/fastagent/agentcore` + `@fastagent-sh/client/agentcore` (SigV4) + shared durable state | Per-session AWS isolation and signed requests through the AgentCore client |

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
| **Vercel AI SDK (`ai` / `useChat`)** | First-class React chat hooks and streaming primitives | **Pair them:** keep `@ai-sdk/react` `useChat()` on the frontend and expose FastAgent via `@fastagent-sh/client/ui-stream` to add durable sessions, single-writer consistency, approval and input requests, `codemode`, and isolated sandboxes. |
| **Graph / workflow frameworks (LangGraph, etc.)** | Explicit custom DAG control flow and step-level routing | Choose FastAgent when you want plain Markdown (`SYSTEM.md`, `skills/`) + typed `defineTool()` modules compiled as SemVer npm packages without maintaining state-graph DSLs or external checkpointer glue. |
| **Hosted vendor agent clouds** | Managed quick demos tied to one model or cloud | Choose FastAgent when you need self-hosting, existing VPC/database integration, freedom across OpenAI / Anthropic / Gemini / DeepSeek / local vLLM & Ollama, or [deployment on compatible hosts](packaging-and-ci.md#moving-an-agent-between-hosts). |
| **Local CLI coding agents** | Interactive developer terminal sessions | Choose FastAgent for headless production services: multi-caller HTTP/SSE APIs, webhook `Idempotency-Key` deduplication, RBAC `verifyApproval`, and multi-tenant shared backends. |

## Next steps

- Build and test your first HITL-gated agent in 5 minutes: [Quickstart](quickstart.md)
- Hand your coding agent the full build workflow: [Agent development guide](ai-start.md)
- Handle approvals and structured input: [HITL governance](human-in-the-loop.md)
- Embed in Node/Bun backends or deploy to containers / AgentCore: [Embedding](embedding.md) · [Deploy](deploy.md)
