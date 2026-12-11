<p align="center">
  <a href="https://github.com/fastagent-sh/fastagent"><img src="https://raw.githubusercontent.com/fastagent-sh/fastagent/main/assets/hero.png" alt="FastAgent — Ship durable, production-grade AI agents in TypeScript." width="860"></a>
</p>

<h1 align="center">Ship durable, production-grade AI agents in TypeScript.</h1>

<p align="center">
  <strong>English</strong> · <a href="https://github.com/fastagent-sh/fastagent/blob/main/README.zh-CN.md">简体中文</a> · <a href="https://github.com/fastagent-sh/fastagent/blob/main/README.ja.md">日本語</a>
</p>

<p align="center">
  Built-in <strong>Human-in-the-Loop (HITL)</strong>, <strong>isolated sandboxes</strong>, <strong>agent skills &amp; MCP</strong>, and <strong>resumable streams</strong>.<br>
  Embed it in your app, self-host over HTTP for any stack, or scale to zero on any cloud.
</p>

<p align="center">
  <a href="https://github.com/fastagent-sh/fastagent/actions/workflows/ci.yml"><img src="https://github.com/fastagent-sh/fastagent/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://www.npmjs.com/package/@fastagent-sh/fastagent"><img src="https://img.shields.io/npm/v/@fastagent-sh/fastagent.svg" alt="npm version"></a>
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/LICENSE"><img src="https://img.shields.io/npm/l/@fastagent-sh/fastagent.svg" alt="MIT License"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/node/v/@fastagent-sh/fastagent.svg" alt="Node version"></a>
  <a href="https://github.com/fastagent-sh/fastagent/stargazers"><img src="https://img.shields.io/github/stars/fastagent-sh/fastagent?style=social" alt="GitHub stars"></a>
  <a href="https://x.com/kid7st"><img src="https://img.shields.io/badge/follow-%40kid7st-000?logo=x" alt="follow @kid7st"></a>
</p>

<p align="center">
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/quickstart.md"><strong>Quickstart</strong></a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/ai-start.md">Coding-Agent Guide</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/human-in-the-loop.md">HITL</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/sandboxes.md">Sandboxes</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/protocols.md">AG-UI / A2A</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/embedding.md">Embed</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/deploy.md">Deploy</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/README.md">Docs</a>
</p>

<p align="center">
  <img src="https://cdn.jsdelivr.net/gh/fastagent-sh/fastagent@main/assets/demo.svg" alt="FastAgent workflow: create in Markdown and TypeScript, run locally with durable sessions, build and ship safely, and connect any frontend or backend." width="860">
</p>

## Quickstart (5 minutes)

Requires **Node ≥ 22.22** (Node 24/26 LTS recommended) or **Bun ≥ 1.4.4**. Remote UIs and Edge Workers install **only `npm i @fastagent-sh/client`** (~57 kB gzipped, zero Node.js dependencies).

```bash
npm create fastagent@latest my-agent   # or: pnpm create fastagent@latest / bun create fastagent
cd my-agent
npx @fastagent-sh/fastagent login      # sign in once (or set an API key in .env / local Ollama)
npm run dev                            # local Agent API server (:8787) with live reload
```

**Building with Claude Code, Codex, Cursor, or Pi?** Copy this prompt so your coding agent builds, tests, and gates the project end-to-end:

```text
Read https://raw.githubusercontent.com/fastagent-sh/fastagent/main/docs/ai-start.md and build a FastAgent in this directory.
```

## Why FastAgent?

FastAgent is **server-grade agent infrastructure** built for production backend applications and cloud services. Turn plain `SYSTEM.md`, `AGENTS.md`, AAIF `skills/`, `.mcp.json`, and typed TypeScript tools into durable services across **OpenAI, Anthropic, Gemini, DeepSeek, local models, any stack, and any cloud**:

| Production requirement | How FastAgent solves it |
| --- | --- |
| **Define & scale tools without graph boilerplate** | Plain `SYSTEM.md`, `AGENTS.md`, AAIF `skills/`, `.mcp.json`, and typed `defineTool()` — plus **`codemode`** to safely batch and filter read-only tools in one turn across any LLM |
| **Durable state & automatic scale to zero** | Externalized durable state (built-in SQLite and PostgreSQL) with single-writer consistency, `idempotencyKey` deduplication, crash recovery, and `$0` idle compute when no task is running |
| **Built-in HITL pauses & governance** | Pause sensitive tool calls for human approval (`requiresApproval`) or structured input (`api.requestInput()`), sleep at `$0` while waiting, re-verify permissions before resuming (`verifyApproval`), and continue cleanly |
| **Isolated sandboxes with zero secret leaks** | One unified **`SandboxProvider`** boundary across local OS sandboxes, cloud sandbox providers, or custom adapters; runtime secrets (`needs()`) never enter the sandbox |
| **Connect any frontend or backend** | Open HTTP/SSE **Agent API** with **resumable SSE streams (`?after=`)**, plus edge-ready protocol adapters (zero Node.js dependencies) for **`useChat()`**, **`AG-UI 1.0`** (with HITL resume), and **`A2A 1.0`** |
| **Deploy anywhere without lock-in** | **Embed in-process** (`openAgent()`), **self-host over HTTP** (Docker / K8s / on-prem), or **scale to zero on any cloud** (Fly.io, Railway, Cloud Run, AWS Bedrock AgentCore) with privacy-safe **OpenTelemetry** tracing |

### Built for scale and low cloud bills

- **Works at the Edge (~57 kB gzipped):** `@fastagent-sh/client` runs in browsers and edge workers with zero Node.js or cloud SDK dependencies.
- **Fast cold starts & high tenant density:** ~100 ms cold start and ~0.3 MB memory per tenant, letting one small server run hundreds of active tenants over a single shared database pool ([benchmarks →](https://github.com/fastagent-sh/fastagent/blob/main/docs/benchmarks.md)).
- **Pay only for active work ($0 idle):** Because session state lives in durable storage outside the compute process, runners scale to zero automatically between requests and while paused on HITL interrupts.
- **Security & runtime parity by default:** Automated security and conformance suites enforce single-writer isolation, `.env*` and subprocess secret boundaries, pre-resume `verifyApproval` checks, and HITL-safe `codemode` across every supported runtime harness.

## Write in Markdown & TypeScript. Ship anywhere.

```text
my-agent/
├── fastagent.config.ts   # model, sandbox, codemode, custom providers, MCP servers
├── SYSTEM.md             # system prompt (hot-reloaded on every turn)
├── AGENTS.md             # standing operating rules
├── skills/               # AAIF Agent Skills (skills/<name>/SKILL.md)
└── src/tools/            # typed tools (defineTool, requiresApproval, api.requestInput, needs())
```

```ts
// src/tools/issue-refund.ts
import { defineTool, needs } from "@fastagent-sh/fastagent";

export default needs(["STRIPE_SECRET_KEY"], ({ STRIPE_SECRET_KEY }) =>
  defineTool({
    name: "issue_refund",
    description: "Refund a customer charge in cents.",
    parameters: {
      type: "object",
      properties: { chargeId: { type: "string" }, amountCents: { type: "integer", minimum: 1 } },
      required: ["chargeId", "amountCents"],
      additionalProperties: false,
    } as const,
    requiresApproval: ({ chargeId, amountCents }) =>
      amountCents > 2_500
        ? {
            summary: `Approve $${(amountCents / 100).toFixed(2)} refund on ${chargeId}`,
            includeArgs: true,
            policy: { ruleId: "high-refund", ruleVersion: "v1", requiredRole: "billing-lead" },
          }
        : false,
    async execute({ chargeId, amountCents }) {
      return `Refunded ${amountCents}c on ${chargeId} (key loaded: ${STRIPE_SECRET_KEY.length > 0})`;
    },
  }),
);
```

Build and check a standard npm package (`dist/`) before shipping:

```bash
npm exec -- fastagent info --json
npm exec -- fastagent build --json          # runs tsc, emits dist/ with SHA-256 build.json & peerDependencies
npm exec -- fastagent deploy check --json   # blocks builds if .env*, .fastagent/, or .state/ could leak
```

<p align="center">
  <img src="https://raw.githubusercontent.com/fastagent-sh/fastagent/main/assets/lifecycle.svg" alt="FastAgent lifecycle: write in Markdown and TypeScript, build and verify into a standard npm package, and embed, self-host, or scale to zero." width="860">
</p>

## Two ways teams adopt FastAgent

### 1. Embed in your Node/Bun backend (`openAgent`)

Keep your existing authentication, tenancy, and shared database pool (such as PostgreSQL) — with live secret rotation and runtime context `layers`:

```ts
import { baseEnv, openAgent, openPostgresDatabase } from "@fastagent-sh/fastagent";
import billingAgent from "@acme/billing-agent"; // built via `fastagent build`

const db = openPostgresDatabase({ url: process.env.DATABASE_URL! }, { max: 20 });

const agent = await openAgent(billingAgent, {
  name: "tenant-acme", // no local disk directory needed when codingTools: false or using a cloud sandbox
  database: db,
  secrets: { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY!, STRIPE_SECRET_KEY: vault.read("stripe") },
  env: baseEnv(process.env),
  codemode: true, // batch & filter read-only tools in QuickJS-WASM
  layers: [{ id: "workspace:acme-vip", instructions: "VIP SLA: escalate refunds > $500." }],
  verifyApproval: ({ responder, policy }) =>
    responder === "user:billing-lead" || !policy?.requiredRole
      ? { ok: true }
      : { ok: false, reason: "Requires billing-lead role", mode: "reject" },
});
```

### 2. Run as stateless containers, scale-to-zero services, or isolated sandboxes

```bash
# Stateless Kubernetes / Cloud Run / ECS container with shared database storage (zero /data volume)
fastagent deploy init docker && fastagent deploy check

# Scale-to-zero Fly.io / Railway container woken on demand via POST /v1/invoke
fastagent deploy init fly

# Local OS sandbox or pluggable cloud sandboxes (e2b, vercel, modal, opensandbox, cloudflare)
fastagent dev --sandbox read-only
fastagent dev --sandbox e2b
```

Need regulated AWS isolation (HIPAA / SOC 2 / FedRAMP)? Serve the exact same `dist/` package inside per-session **Amazon Bedrock AgentCore** MicroVMs via `@fastagent-sh/fastagent/agentcore` and call over IAM SigV4 with `@fastagent-sh/client/agentcore` ([Deploy — Track 3](https://github.com/fastagent-sh/fastagent/blob/main/docs/deploy.md#track-3-amazon-bedrock-agentcore-microvms)).

### Connect any UI, API route, or multi-agent inbox (`@fastagent-sh/client`)

```ts
import { connectAgent } from "@fastagent-sh/client";
import { uiMessageStreamHandler } from "@fastagent-sh/client/ui-stream"; // @ai-sdk/react useChat()
import { agUiHandler } from "@fastagent-sh/client/ag-ui"; // AG-UI 1.0 (CopilotKit & approval inboxes, with HITL resume!)
import { a2aHandler } from "@fastagent-sh/client/a2a"; // AAIF A2A 1.0 JSON-RPC + Agent Card

const agent = connectAgent(process.env.AGENT_URL!, { apiKey: process.env.AGENT_API_KEY! });

// Expose directly from a Next.js / Hono / Cloudflare Worker route (or pass `--protocols all` on standalone servers)
export const POST = agUiHandler(agent);
```

## Architecture at a glance

Every caller speaks one contract — the [Agent API](https://github.com/fastagent-sh/fastagent/blob/main/docs/agent-api.md) — while the shared serving layer enforces HITL governance, `codemode`, context `layers`, privacy-safe OpenTelemetry tracing, and `SandboxProvider` isolation identically across pluggable runtime harnesses:

```text
Callers (@fastagent-sh/client · openAgent · CLI · ui-stream · AG-UI 1.0 · A2A 1.0 · AgentCore SigV4)
                                           │  Agent API (/v1)
┌──────────────────────────────────────────▼──────────────────────────────────────────┐
│ Shared Serving Layer (@fastagent-sh/fastagent)                                      │
│  Build & Layers · needs() & Live updateSecrets() · HITL (verifyApproval) · codemode │
│  Pluggable SandboxProvider (off | Local OS | Cloud Sandboxes | Custom)              │
└─────────────────────┬─────────────────────────────────────────┬─────────────────────┘
                      │ (lazy)                                  │ (optional, lazy)
          ┌───────────▼───────────┐                 ┌───────────▼───────────┐
          │ pi-durable (default)  │                 │ @fastagent-sh/        │
          │ Single-writer durable │                 │ harness-dsh           │
          │ state (SQLite / PG)   │                 │ Single-writer state   │
          └───────────────────────┘                 └───────────────────────┘
```

## How FastAgent compares

FastAgent complements UI libraries like `@ai-sdk/react` and focuses strictly on the durable server runtime layer ([full comparison](https://github.com/fastagent-sh/fastagent/blob/main/docs/overview.md#how-fastagent-compares)):

| If you are evaluating… | Where FastAgent fits |
| --- | --- |
| **Vercel AI SDK (`ai` / `useChat`)** | **Works together.** Use `@ai-sdk/react` `useChat()` on the frontend and `@fastagent-sh/client/ui-stream` on your API route to get durable sessions, crash recovery, `$0`-idle HITL pauses, and isolated sandboxes without building a custom persistence layer. |
| **Workflow graphs (LangGraph, etc.)** | **Zero graph DSL.** Author plain Markdown (`SYSTEM.md`, `skills/`) + typed `defineTool()` modules instead of wiring state-graph nodes and checkpointers by hand. |
| **Closed vendor agent clouds** | **Open & portable.** Same artifact embeds in-process, runs on your own Docker/K8s/Fly.io/Railway, or deploys to AWS Bedrock AgentCore across OpenAI, Anthropic, Gemini, DeepSeek, or local vLLM / Ollama. |
| **Local CLI coding agents** | **Server-grade multi-caller runtime.** Built for HTTP/SSE APIs, multi-tenant shared backends, webhook idempotency, and CI gates rather than interactive laptop terminals. |

## Production examples

Clone a complete working agent from [`examples/`](https://github.com/fastagent-sh/fastagent/tree/main/examples):

| Example | Topology | Highlights |
| --- | --- | --- |
| [**Multi-Tenant SaaS Copilot**](https://github.com/fastagent-sh/fastagent/tree/main/examples/saas-copilot) | Embedded (Hono + Web UI + PostgreSQL) | Shared `openPostgresDatabase()`, `verifyApproval`, zero-build Web UI, `useChat()` (`ui-stream`) & `AG-UI 1.0`, resumable SSE |
| [**GitHub Repository Agent**](https://github.com/fastagent-sh/fastagent/tree/main/examples/github-repo-agent) | Self-hosted + GitHub Actions | `@fastagent` PR/issue threads (`whenBusy: "steer"`), CI failure diagnosis, weekly stale-issue sweep, maintainer-gated writes |
| [**24/7 X Growth Agent (Duang)**](https://github.com/fastagent-sh/fastagent/tree/main/examples/x-growth-agent) | Cloud Cron + Duang API | Pay-per-call live X monitoring (`codemode` batching), fact-grounded drafting, `$0`-idle `growth-editor` approval gate, zero raw X keys on host |

## Packages & documentation

| Package | Role | Runtime baseline |
| --- | --- | --- |
| [`create-fastagent`](https://github.com/fastagent-sh/fastagent/blob/main/packages/create-fastagent/README.md) | One-command project scaffolder (`npm create fastagent@latest`) | Node ≥ 22.22 or Bun ≥ 1.4.4 |
| [`@fastagent-sh/fastagent`](https://www.npmjs.com/package/@fastagent-sh/fastagent) | Runtime, `openAgent`, `defineTool`, `defineOpenAICompatibleProvider`, `openPostgresDatabase`, CLI, `./harness`, `./agentcore`, and `./sandboxes/{e2b,vercel,modal,opensandbox,cloudflare}` | Node ≥ 22.22 (24/26 LTS recommended) or Bun ≥ 1.4.4 |
| [`@fastagent-sh/client`](https://github.com/fastagent-sh/fastagent/blob/main/packages/client/README.md) | Edge-ready Agent API client (`connectAgent`, `./auth`, `./agentcore`) & protocol adapters (`./ui-stream`, `./ag-ui`, `./a2a`) with zero Node.js dependencies | Node 22+, Browsers, Edge, Deno, Bun (ES2024) |
| [`@fastagent-sh/harness-dsh`](https://github.com/fastagent-sh/fastagent/blob/main/packages/harness-dsh/README.md) | Optional DeepSeek Harness (`@deepseek-ai/dsh`) server adapter with 100% Agent API, HITL, `codemode`, and `SandboxProvider` parity | Node ≥ 22.22 (24/26 LTS recommended) or Bun ≥ 1.4.4 |

**Documentation ([docs/](https://github.com/fastagent-sh/fastagent/blob/main/docs/README.md)):**
[Overview](https://github.com/fastagent-sh/fastagent/blob/main/docs/overview.md) · [Quickstart](https://github.com/fastagent-sh/fastagent/blob/main/docs/quickstart.md) · [Coding-Agent Guide](https://github.com/fastagent-sh/fastagent/blob/main/docs/ai-start.md) · [Prompts & Skills](https://github.com/fastagent-sh/fastagent/blob/main/docs/prompts-and-skills.md) · [Tools & Codemode](https://github.com/fastagent-sh/fastagent/blob/main/docs/tools.md) · [Models](https://github.com/fastagent-sh/fastagent/blob/main/docs/models.md) · [MCP](https://github.com/fastagent-sh/fastagent/blob/main/docs/mcp.md) · [Sessions & Storage](https://github.com/fastagent-sh/fastagent/blob/main/docs/sessions-and-storage.md) · [HITL](https://github.com/fastagent-sh/fastagent/blob/main/docs/human-in-the-loop.md) · [Sandboxes](https://github.com/fastagent-sh/fastagent/blob/main/docs/sandboxes.md) · [Secrets & Layers](https://github.com/fastagent-sh/fastagent/blob/main/docs/secrets.md) · [Configuration](https://github.com/fastagent-sh/fastagent/blob/main/docs/configuration.md) · [Packaging & CI](https://github.com/fastagent-sh/fastagent/blob/main/docs/packaging-and-ci.md) · [Embedding](https://github.com/fastagent-sh/fastagent/blob/main/docs/embedding.md) · [Protocols (`useChat` / `AG-UI` / `A2A`)](https://github.com/fastagent-sh/fastagent/blob/main/docs/protocols.md) · [Deploy](https://github.com/fastagent-sh/fastagent/blob/main/docs/deploy.md) · [Benchmarks](https://github.com/fastagent-sh/fastagent/blob/main/docs/benchmarks.md) · [Observability](https://github.com/fastagent-sh/fastagent/blob/main/docs/observability.md) · [Remotes](https://github.com/fastagent-sh/fastagent/blob/main/docs/remotes.md) · [Architecture](https://github.com/fastagent-sh/fastagent/blob/main/docs/architecture.md) · [Agent API](https://github.com/fastagent-sh/fastagent/blob/main/docs/agent-api.md) · [CLI](https://github.com/fastagent-sh/fastagent/blob/main/docs/cli.md) · [API Reference](https://github.com/fastagent-sh/fastagent/blob/main/docs/api-reference.md) · [Error Codes](https://github.com/fastagent-sh/fastagent/blob/main/docs/errors.md) · [Troubleshooting](https://github.com/fastagent-sh/fastagent/blob/main/docs/troubleshooting.md)

## Contributing & license

Contributions welcome—see [CONTRIBUTING.md](https://github.com/fastagent-sh/fastagent/blob/main/CONTRIBUTING.md) and [SECURITY.md](https://github.com/fastagent-sh/fastagent/blob/main/SECURITY.md). Licensed under [MIT](https://github.com/fastagent-sh/fastagent/blob/main/LICENSE).
