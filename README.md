<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/fastagent-sh/fastagent/main/assets/logo.png">
    <img src="https://raw.githubusercontent.com/fastagent-sh/fastagent/main/assets/logo-light.png" alt="FastAgent" width="300">
  </picture>
</p>

<h1 align="center">The open-source runtime for durable agents.</h1>

<p align="center">
  Build agents that keep working across requests, restarts, and deployments.<br>
  Embed them in your application or serve them over HTTP through the same Agent API.
</p>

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

FastAgent is a TypeScript runtime for building, running, and serving AI agents in backend applications, background workers, and standalone services. Define an agent with Markdown, skills, MCP servers, and typed tools. Build it as an npm package and run it on your own infrastructure.

**An agent instance can outlive the process that runs it.** A client can submit work, disconnect, and reconnect to the same session. If a tool needs human approval, you can stop the server, reopen the instance with the same stored state, and continue after approval.

## Quickstart

Use Node.js 22.22+ or Bun 1.4.4+. You need a model provider or a local model, but no FastAgent account or separate database server.

```bash
npm create fastagent@latest my-agent
cd my-agent
npm exec -- fastagent login
```

Set `model` in `fastagent.config.ts` to a [model you can access](https://github.com/fastagent-sh/fastagent/blob/main/docs/models.md). For a text-only agent, set `codingTools: false`.

Try two separate processes against the same conversation:

```bash
npm exec -- fastagent invoke --conversation launch "Our release is called Cedar."
npm exec -- fastagent invoke --conversation launch "What is our release called?"
```

The first process exits. The second reopens the session from local SQLite. Change `launch` to start another conversation in the same instance.

Conversation names are local to an instance. By default, `invoke` and `dev` use `.fastagent/dev/`, while `start` uses `.fastagent/start/`. The embedded example below uses its own directory. Reusing `launch` across those directories does not share history.

Run `npm run dev` for a live-reloading API at `http://127.0.0.1:8787`. To try a pause that survives a restart, [add a tool that requires approval](https://github.com/fastagent-sh/fastagent/blob/main/docs/quickstart.md#3-add-a-typed-tool-with-hitl-approval).

## What makes an agent durable?

An **instance** gives an agent a stable identity across tasks and sessions. When a new process opens the instance, it needs to recover the conversation and pending work. Agents that use files and commands also need their workspace and execution environment.

| Capability | What the agent needs | How FastAgent handles it | Underlying resources |
| --- | --- | --- | --- |
| **Durable Conversation** | Recover what was said and what tools returned. | Stores committed messages and tool results. Reopens sessions and replays entries after a cursor. | [SQLite or PostgreSQL](https://github.com/fastagent-sh/fastagent/blob/main/docs/sessions-and-storage.md) |
| **Durable Execution** | Continue interrupted work or wait for a decision. | Records requests before acknowledging them, recovers unfinished work, and resumes [pending approvals and input requests](https://github.com/fastagent-sh/fastagent/blob/main/docs/human-in-the-loop.md). | Durable instance state and a process to resume execution |
| **Durable Workspace** | Reopen files created by earlier work. | Binds tools to a working directory and coordinates [workspace hooks](https://github.com/fastagent-sh/fastagent/blob/main/docs/sandboxes.md) with instance ownership and recovery. | Persistent directory, mounted volume, or storage connected through hooks |
| **Durable Environment** | Run the same commands on a fresh machine. | Opens the configured sandbox with the requested access mode and shell requirements. Provider options select an image or template where supported. | Host software, container image, or sandbox template |

### Declaring requirements

**The agent declares what it needs. FastAgent coordinates how those needs are met. The deployment supplies the resources.** For example, a tool declares a credential with [`needs()`](https://github.com/fastagent-sh/fastagent/blob/main/docs/secrets.md). The host supplies the value at runtime, and FastAgent refuses to start if it is missing.

For a video agent, the source footage belongs to the **workspace**. The `ffmpeg` executable belongs to the **environment**. Moving to a fresh machine requires both the original footage and a compatible executable.

- **Files:** pass `workspace` hooks to `openAgent(definition, options)`. FastAgent calls `hydrate` before resuming work and `flush` on idle and clean shutdown while it owns the instance. These hooks operate on the host directory. Remote staging does not automatically copy edits back. A completed message is not a file checkpoint.
- **Software:** declare file and shell access with `codingTools` and configure the `sandbox` where commands run. Supply `ffmpeg` in that environment. FastAgent does not validate a general CLI dependency manifest or reinstall software added to a temporary machine.

## Define. Build. Run. Serve.

```text
Agent directory  ── build ──►  npm package
                                   ├── openAgent() ─────► instance in your backend
                                   └── fastagent start ─► instance serving HTTP/SSE
```

### Define an agent in a directory

Start with the files you already have. Run `npm create fastagent@latest` inside an existing agent directory to add missing project files without overwriting your work.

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
npm exec -- fastagent build
```

`dist/` is a [standard npm package](https://github.com/fastagent-sh/fastagent/blob/main/docs/packaging-and-ci.md). Version, test, and publish it separately from the credentials, sessions, and working files of each instance. Use `npm exec -- fastagent deploy check --json` to check the deployment context in CI.

### Run inside your application

[Embed the runtime](https://github.com/fastagent-sh/fastagent/blob/main/docs/embedding.md) in Node.js or Bun without starting an HTTP server. This example imports the local build and passes an OpenAI key explicitly for an agent configured with an OpenAI model.

```ts
import { resolve } from "node:path";
import { openAgent } from "@fastagent-sh/fastagent";
import definition from "./dist/index.js";

const agent = await openAgent(definition, {
  root: resolve("./data/assistant"),
  secrets: { OPENAI_API_KEY: process.env.OPENAI_API_KEY! },
});

try {
  const reply = await agent.invoke(
    { conversation: "launch", content: "Draft a release checklist for Cedar." },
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
npm exec -- fastagent start --bind 127.0.0.1
```

In the second terminal, invoke it from any HTTP client:

```bash
curl http://127.0.0.1:8787/v1/invoke \
  -H "Authorization: Bearer $FASTAGENT_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"conversation":"launch","content":"Draft a release checklist for Cedar.","wait":120}'
```

### Connect from another application

Run `npm install @fastagent-sh/client` in the calling application. The client has no Node.js dependencies and runs in browsers and edge workers. Keep instance API keys on a trusted backend, as in this server-side example:

```ts
import { connectAgent } from "@fastagent-sh/client";

const agent = connectAgent("http://127.0.0.1:8787", {
  apiKey: process.env.FASTAGENT_API_KEY!,
});
const reply = await agent.invoke(
  { conversation: "launch", content: "Which checklist item should we tackle first?" },
  { wait: 120 },
);
console.log(reply.status, reply.answer?.text);
```

This call continues the conversation from `curl`. Use the [HTTP/SSE API](https://github.com/fastagent-sh/fastagent/blob/main/docs/agent-api.md) from any language, inspect `/v1/openapi.json`, or connect through the [`useChat`, AG-UI, and A2A adapters](https://github.com/fastagent-sh/fastagent/blob/main/docs/protocols.md).

## Why FastAgent?

**One Agent API.** `openAgent()` and `connectAgent()` share the same session, message, approval, and streaming operations. A webhook can submit a request, a worker can check its status, and a dashboard can resume it after approval.

**Pluggable execution.** The [runtime](https://github.com/fastagent-sh/fastagent/blob/main/docs/architecture.md) manages the instance lifecycle and serves the API. A harness runs the model and tool loop. A sandbox provides filesystem and shell access.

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

**Your infrastructure.** Choose a [model provider](https://github.com/fastagent-sh/fastagent/blob/main/docs/models.md), use `pi-durable` or the optional DeepSeek harness, and run file and shell tools locally or in E2B, Vercel, Modal, OpenSandbox, Cloudflare, or a custom sandbox.

## Runtime capabilities

| Area | Built-in support |
| --- | --- |
| Recovery | Crash recovery, session branching, and single-writer PostgreSQL leases with idle handoff during rolling deployments. |
| Serving | Resumable SSE streams, asynchronous messages, and request deduplication by `idempotencyKey`. External writes still need their own idempotency protection. |
| [Human-in-the-loop](https://github.com/fastagent-sh/fastagent/blob/main/docs/human-in-the-loop.md) | Gate tool calls with `requiresApproval`, recheck authority with `verifyApproval`, or pause for structured input with `api.requestInput()`. |
| [Tools](https://github.com/fastagent-sh/fastagent/blob/main/docs/tools.md) | Typed tool definitions and optional `codemode` for batching reads and filtering results in a sandboxed JavaScript context. |
| [Embedding](https://github.com/fastagent-sh/fastagent/blob/main/docs/embedding.md) | Shared database pools, per-instance context `layers`, and live secret rotation via `updateSecrets()`. |
| [Operations](https://github.com/fastagent-sh/fastagent/blob/main/docs/observability.md) | OpenTelemetry tracing, usage reporting, and non-interactive [CLI commands](https://github.com/fastagent-sh/fastagent/blob/main/docs/cli.md) for automation. |

**Isolation boundary:** sessions in one instance share its workspace. Use separate instances and isolated directories or sandboxes for mutually untrusted users. Disable built-in file and shell tools with `codingTools: false` or [configure a sandbox](https://github.com/fastagent-sh/fastagent/blob/main/docs/sandboxes.md). The default `sandbox: "off"` relies on host or container isolation.

## Long-lived agents. Short-lived compute.

Keep the SQLite directory or reconnect to the same PostgreSQL database with the same instance name. A new process can reopen the instance without keeping a worker alive through an approval wait.

[Deploy](https://github.com/fastagent-sh/fastagent/blob/main/docs/deploy.md) with Docker, Kubernetes, Fly.io, Railway, Cloud Run, or AWS Bedrock AgentCore. On platforms that support scaling to zero, the host can release compute between tasks and wake the agent on demand. Storage and billing depend on the host. See the [wake-up, tenant density, and approval benchmarks](https://github.com/fastagent-sh/fastagent/blob/main/docs/benchmarks.md) for measurements and reproducible commands.

## Packages and examples

| Package | Purpose |
| --- | --- |
| [`create-fastagent`](https://github.com/fastagent-sh/fastagent/blob/main/packages/create-fastagent/README.md) | Create a project or adopt an existing agent directory. |
| [`@fastagent-sh/fastagent`](https://www.npmjs.com/package/@fastagent-sh/fastagent) | Build, run, embed, and serve agents. |
| [`@fastagent-sh/client`](https://github.com/fastagent-sh/fastagent/blob/main/packages/client/README.md) | Connect to remote agents and adapt streaming protocols. |
| [`@fastagent-sh/harness-dsh`](https://github.com/fastagent-sh/fastagent/blob/main/packages/harness-dsh/README.md) | Run the DeepSeek harness behind the Agent API. |

| Runnable example | What it demonstrates |
| --- | --- |
| [SaaS copilot](https://github.com/fastagent-sh/fastagent/tree/main/examples/saas-copilot) | Embed in Hono, share a PostgreSQL pool, and check approval roles. |
| [GitHub repository agent](https://github.com/fastagent-sh/fastagent/tree/main/examples/github-repo-agent) | Map issue threads to conversations and require maintainer approval before posting. |
| [X growth agent](https://github.com/fastagent-sh/fastagent/tree/main/examples/x-growth-agent) | Trigger research on a schedule and wait for editorial approval. |

[Coding agent guide](https://github.com/fastagent-sh/fastagent/blob/main/docs/ai-start.md) · [Contributing](https://github.com/fastagent-sh/fastagent/blob/main/CONTRIBUTING.md) · [Security](https://github.com/fastagent-sh/fastagent/blob/main/SECURITY.md) · [MIT license](https://github.com/fastagent-sh/fastagent/blob/main/LICENSE)
