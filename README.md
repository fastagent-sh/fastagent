<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/fastagent-sh/fastagent/main/assets/logo.png">
    <img src="https://raw.githubusercontent.com/fastagent-sh/fastagent/main/assets/logo-light.png" alt="FastAgent" width="300">
  </picture>
</p>

<h1 align="center">The open-source runtime for durable agents.</h1>

<p align="center">
  <a href="https://github.com/fastagent-sh/fastagent/actions/workflows/ci.yml"><img src="https://github.com/fastagent-sh/fastagent/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://www.npmjs.com/package/@fastagent-sh/fastagent"><img src="https://img.shields.io/npm/v/@fastagent-sh/fastagent.svg" alt="npm version"></a>
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
</p>

<p align="center">
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/quickstart.md">Quickstart</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/README.md">Documentation</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/agent-api.md">Agent API</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/tree/main/examples">Examples</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/README.zh-CN.md">简体中文</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/README.ja.md">日本語</a>
</p>

FastAgent is a TypeScript runtime for building and serving stateful AI agents. It provides durable execution, persistent sessions, human-in-the-loop approvals, optional sandboxing, and resumable streams.

Define agents with Markdown, Agent Skills, MCP servers, and TypeScript tools. Embed them in your application or serve them over HTTP on your own infrastructure through the same Agent API.

## Install

| Runtime | Install the CLI | Check the version |
| --- | --- | --- |
| Node.js 22.22+ (npm) | `npm install -g @fastagent-sh/fastagent` | `fastagent --version` |
| Bun 1.4.4+ | `bun add -g @fastagent-sh/fastagent` | `bun run --bun fastagent --version` |

For Bun, replace `fastagent` in the examples below with `bun run --bun fastagent` to run the CLI without Node.js.

[Create a project without a global install](https://github.com/fastagent-sh/fastagent/blob/main/docs/quickstart.md).

## Quickstart

Create an agent and send your first message. In an interactive terminal, FastAgent prompts you to choose a model and sign in if needed.

```bash
fastagent init my-agent
cd my-agent
fastagent invoke "Draft a release checklist for my first app."
```

To set a default [model](https://github.com/fastagent-sh/fastagent/blob/main/docs/models.md), save its ID in `.env`. For example, if `fastagent models` lists `openai/gpt-6.3-astra`:

```bash
echo 'FASTAGENT_MODEL=openai/gpt-6.3-astra' >> .env
```

Run `fastagent dev` to start the local API with live reload at `http://127.0.0.1:8787`.

## Define. Build. Run. Serve.

```text
Agent directory  ── build ──►  npm package
                                   ├── openAgent() ─────► instance in your backend
                                   └── fastagent start ─► instance serving HTTP/SSE
```

### Define an agent in a directory

Edit `SYSTEM.md` to set the agent's instructions. If you already have an agent directory, run `fastagent init` inside it to add missing project files.

```text
my-agent/
├── SYSTEM.md             System instructions
├── AGENTS.md             Standing rules
├── skills/               Reusable skills, each with a SKILL.md
├── .mcp.json             MCP server connections
├── src/tools/            TypeScript tools and approval rules
└── fastagent.config.ts   Model, harness, and sandbox settings
```

Start with [instructions and Agent Skills](https://github.com/fastagent-sh/fastagent/blob/main/docs/prompts-and-skills.md). Add [TypeScript tools](https://github.com/fastagent-sh/fastagent/blob/main/docs/tools.md) or [MCP servers](https://github.com/fastagent-sh/fastagent/blob/main/docs/mcp.md) as needed. No workflow graph is required.

### Build a package

```bash
fastagent build
```

`dist/` is a [standard npm package](https://github.com/fastagent-sh/fastagent/blob/main/docs/packaging-and-ci.md). Version, test, and publish it separately from the credentials, sessions, and working files of each instance. Use `fastagent deploy check --json` to check the deployment context in CI.

### Run inside your application

Import the built agent by package name and run it in your Node.js or Bun application. In this example, `@acme/release-assistant` is a [local workspace package](https://github.com/fastagent-sh/fastagent/blob/main/docs/packaging-and-ci.md#option-b-consume-directly-in-a-monorepo-workspace) configured to use OpenAI. You don't need to publish it or start a separate server.

```ts
import { resolve } from "node:path";
import { openAgent } from "@fastagent-sh/fastagent";
import assistant from "@acme/release-assistant";

const agent = await openAgent(assistant, {
  root: resolve("./data/assistant"),
  secrets: { OPENAI_API_KEY: process.env.OPENAI_API_KEY! },
});

try {
  const reply = await agent.invoke(
    { content: "Draft a release checklist for my first app." },
    { wait: 120 },
  );
  console.log(reply.status, reply.answer?.text);
} finally {
  await agent.close();
}
```

In a backend, open the instance once, reuse it across requests, and close it on shutdown. One package can power many instances. For example, give each tenant a distinct `name` on a shared [PostgreSQL pool](https://github.com/fastagent-sh/fastagent/blob/main/docs/embedding.md), separate credentials, and an isolated workspace. Your application authenticates users and authorizes access to sessions.

### Serve over HTTP

Generate a key with `openssl rand -hex 32` and set `FASTAGENT_API_KEY` to that value in both terminals. This key authenticates callers to your service. Keep it separate from your model provider key.

Start the compiled agent from the project directory:

```bash
fastagent start --bind 127.0.0.1
```

In the second terminal, start a conversation named `release`:

```bash
curl http://127.0.0.1:8787/v1/invoke \
  -H "Authorization: Bearer $FASTAGENT_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"conversation":"release","content":"Draft a release checklist for my first app.","wait":120}'
```

### Connect from another application

Install the client in the calling application with `npm install @fastagent-sh/client` or `bun add @fastagent-sh/client`. The client has no Node.js dependencies and runs in browsers and edge workers. Keep instance API keys on a trusted backend, as in this server-side example:

```ts
import { connectAgent } from "@fastagent-sh/client";

const agent = connectAgent("http://127.0.0.1:8787", {
  apiKey: process.env.FASTAGENT_API_KEY!,
});
const reply = await agent.invoke(
  { conversation: "release", content: "Which checklist item should we tackle first?" },
  { wait: 120 },
);
console.log(reply.status, reply.answer?.text);
```

Using the same conversation name on the same agent instance continues the session started with `curl`. Use the [HTTP/SSE API](https://github.com/fastagent-sh/fastagent/blob/main/docs/agent-api.md) from any language, inspect `/v1/openapi.json`, or connect through the [`useChat`, AG-UI, and A2A adapters](https://github.com/fastagent-sh/fastagent/blob/main/docs/protocols.md).

## What makes an agent durable?

A durable agent can pick up work after the process that started it has stopped. In FastAgent, an **agent instance** gives that work a stable identity across tasks and sessions.

Try restarting the server between the `curl` and `connectAgent()` calls above. Reopen the same instance with the same storage, and the follow-up question still has the original checklist in context.

| Capability | What FastAgent does | What you provide |
| --- | --- | --- |
| **Durable Conversation** | Reopens sessions with their saved messages and tool results. | A persistent [SQLite directory or PostgreSQL database](https://github.com/fastagent-sh/fastagent/blob/main/docs/sessions-and-storage.md). |
| **Durable Execution** | Records requests before acknowledging them, recovers interrupted work, and resumes after [approval or user input](https://github.com/fastagent-sh/fastagent/blob/main/docs/human-in-the-loop.md). | The same instance storage and a process to resume the work. |
| **Durable Workspace** | Reuses a working directory or runs [workspace hooks](https://github.com/fastagent-sh/fastagent/blob/main/docs/sandboxes.md) to restore files before work resumes. | A persistent directory, mounted volume, or storage backend connected through hooks. |
| **Durable Environment** | Configures file and shell access and starts the selected sandbox. | A host, image, or sandbox template with the required software. |

For example, a video agent needs both the **footage** in its workspace and **`ffmpeg`** in its environment. Restoring the files alone won't make the command available.

### Declaring requirements

**The agent declares what it needs. FastAgent coordinates how those needs are met. The deployment supplies the resources.**

A tool can declare a required credential with [`needs()`](https://github.com/fastagent-sh/fastagent/blob/main/docs/secrets.md). The host supplies it at runtime. If it's missing, FastAgent refuses to start.

Use `codingTools` to declare file and shell access and [`sandbox`](https://github.com/fastagent-sh/fastagent/blob/main/docs/sandboxes.md) to choose where commands run. Provide required software in that environment. FastAgent doesn't reinstall tools from a previous machine.

Workspace hooks save files from the host directory on idle and clean shutdown. A completed message doesn't guarantee a file checkpoint, and remote sandbox edits aren't automatically copied back.

## Why FastAgent?

**Durability beyond a single run.** One agent instance can handle many tasks across separate sessions. Start a new session with a clean conversation and reuse files from earlier tasks in the same persistent workspace. After a restart, you can still return to the original session and approve a pending tool call.

**Embed or serve the same package.** Start inside your backend and move the agent to a separate service when you need to scale it independently. `openAgent()` and `connectAgent()` share the same [Agent API](https://github.com/fastagent-sh/fastagent/blob/main/docs/agent-api.md) for sessions, messages, approvals, and streaming.

**Control what runs on your infrastructure.** Choose the harness that runs the model and tool loop, restrict file and shell access, and [recheck permissions](https://github.com/fastagent-sh/fastagent/blob/main/docs/human-in-the-loop.md) before a paused tool call resumes. You can self-host the [runtime](https://github.com/fastagent-sh/fastagent/blob/main/docs/architecture.md) without a FastAgent account.

```text
        Applications · Workers · Webhooks
                       │
                   Agent API
                       │
               FastAgent Runtime
               /       │       \
          Harness   Sandbox   Storage
         Pi / DSH   Local     SQLite
                    Remote    PostgreSQL
```

## Runtime capabilities

| Area | Built-in support |
| --- | --- |
| Execution | Multiple [model providers](https://github.com/fastagent-sh/fastagent/blob/main/docs/models.md) and two harnesses: `pi-durable` (default) and DeepSeek (optional). |
| [Sandboxing](https://github.com/fastagent-sh/fastagent/blob/main/docs/sandboxes.md) | Local execution, E2B, Vercel, Modal, OpenSandbox, Cloudflare, or a custom sandbox. |
| Recovery | Crash recovery, session branching, and single-writer PostgreSQL leases with idle handoff during rolling deployments. |
| Serving | Resumable SSE streams, asynchronous messages, and request deduplication by `idempotencyKey`. External writes still need their own idempotency protection. |
| [Human-in-the-loop](https://github.com/fastagent-sh/fastagent/blob/main/docs/human-in-the-loop.md) | Gate tool calls with `requiresApproval`, recheck authority with `verifyApproval`, or pause for structured input with `api.requestInput()`. |
| [Tools](https://github.com/fastagent-sh/fastagent/blob/main/docs/tools.md) | Typed tool definitions and optional `codemode` for batching reads and filtering results in a sandboxed JavaScript context. |
| [Embedding](https://github.com/fastagent-sh/fastagent/blob/main/docs/embedding.md) | Shared database pools, per-instance context `layers`, and live secret rotation via `updateSecrets()`. |
| [Operations](https://github.com/fastagent-sh/fastagent/blob/main/docs/observability.md) | OpenTelemetry tracing, usage reporting, and non-interactive [CLI commands](https://github.com/fastagent-sh/fastagent/blob/main/docs/cli.md) for automation. |

**Isolation boundary:** sessions in one instance share its workspace. Use separate instances and isolated directories or sandboxes for mutually untrusted users. Disable built-in file and shell tools with `codingTools: false` or [configure a sandbox](https://github.com/fastagent-sh/fastagent/blob/main/docs/sandboxes.md). The default `sandbox: "off"` relies on host or container isolation.

## Deployment and scale-to-zero

Keep the SQLite directory or reconnect to the same PostgreSQL database with the same instance name. A new process can reopen the instance without keeping a worker alive through an approval wait.

[Deploy](https://github.com/fastagent-sh/fastagent/blob/main/docs/deploy.md) with Docker, Kubernetes, Fly.io, Railway, Cloud Run, or AWS Bedrock AgentCore. On platforms that support scaling to zero, the host can release compute between tasks and wake the agent on demand. Storage and billing depend on the host. See the [wake-up, tenant density, and approval benchmarks](https://github.com/fastagent-sh/fastagent/blob/main/docs/benchmarks.md) for measurements and reproducible commands.

## Packages and examples

| Package | Purpose |
| --- | --- |
| [`create-fastagent`](https://github.com/fastagent-sh/fastagent/blob/main/packages/create-fastagent/README.md) | Run `npm create fastagent@latest` without installing the CLI globally. |
| [`@fastagent-sh/fastagent`](https://www.npmjs.com/package/@fastagent-sh/fastagent) | Build, run, embed, and serve agents. |
| [`@fastagent-sh/client`](https://github.com/fastagent-sh/fastagent/blob/main/packages/client/README.md) | Connect to remote agents and adapt streaming protocols. |
| [`@fastagent-sh/harness-dsh`](https://github.com/fastagent-sh/fastagent/blob/main/packages/harness-dsh/README.md) | Run the DeepSeek harness behind the Agent API. |

| Runnable example | What it demonstrates |
| --- | --- |
| [SaaS copilot](https://github.com/fastagent-sh/fastagent/tree/main/examples/saas-copilot) | Embed in Hono, share a PostgreSQL pool, and check approval roles. |
| [GitHub repository agent](https://github.com/fastagent-sh/fastagent/tree/main/examples/github-repo-agent) | Map issue threads to conversations and require maintainer approval before posting. |
| [X growth agent](https://github.com/fastagent-sh/fastagent/tree/main/examples/x-growth-agent) | Trigger research on a schedule and wait for editorial approval. |

[Coding agent guide](https://github.com/fastagent-sh/fastagent/blob/main/docs/ai-start.md) · [Contributing](https://github.com/fastagent-sh/fastagent/blob/main/CONTRIBUTING.md) · [Security](https://github.com/fastagent-sh/fastagent/blob/main/SECURITY.md) · [MIT license](https://github.com/fastagent-sh/fastagent/blob/main/LICENSE)
