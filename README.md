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
  <a href="#quickstart">Quickstart</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/README.md">Documentation</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/agent-api.md">Agent API</a> ·
  <a href="#examples">Examples</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/README.zh-CN.md">简体中文</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/README.ja.md">日本語</a>
</p>

FastAgent is a TypeScript runtime for AI agents that work across sessions, restarts, and deployments. Define agents with Markdown, Agent Skills, MCP servers, and TypeScript tools.

- **Durable by design.** Continue a conversation, resume an interrupted task, or start a new session with the same saved files.
- **Runs on your stack.** Embed agents in your app or self-host them over HTTP. Use the same Agent API either way.
- **Under your control.** See what agents are doing, understand what went wrong, and intervene when needed.

You choose where agents run and where they store their state and files. No FastAgent account required.

## Install

| Runtime | Install the CLI |
| --- | --- |
| Node.js 22.22+ | `npm install -g @fastagent-sh/fastagent` |
| Bun 1.4.4+ | `bun add -g @fastagent-sh/fastagent` |

If you use Bun without Node.js, replace `fastagent` with `bun run --bun fastagent` in the commands below.

Prefer a local installation? [Create a project without installing the CLI globally](https://github.com/fastagent-sh/fastagent/blob/main/docs/quickstart.md).

## Quickstart

Create an agent and generate a release checklist. When prompted, choose a model that supports tool calling and sign in to your provider.

```bash
fastagent init my-agent
cd my-agent
fastagent invoke "Create a release checklist and save it to release.md."
```

After the first `invoke` exits, continue the task in a new process:

```bash
fastagent invoke --last "Add a rollback plan to the same file."
```

Open `.fastagent/dev/release.md`. The checklist should now include a rollback plan. `--last` reopens the most recent session, so the agent knows which file to edit.

To set a [default model](https://github.com/fastagent-sh/fastagent/blob/main/docs/models.md), choose a `provider/modelId` from `fastagent models` and set `FASTAGENT_MODEL` to that value in `.env`.

## What makes an agent durable?

Durable execution lets an interrupted task resume. **Agent-level durability** lets the same agent build on finished work across tasks, sessions, and deployments.

An **agent instance** keeps its identity when a new process reopens it with the same storage. Each **session** has its own conversation history, but sessions in the same instance share a **workspace**. In the Quickstart, `--last` continues the original conversation. A new session could instead read `release.md` without inheriting that conversation.

![One agent instance across two processes. Session A creates and updates release.md. Session B reads the saved file with its own history.](https://raw.githubusercontent.com/fastagent-sh/fastagent/main/assets/agent-level-durability.svg)

To keep files across deployments, persist the [workspace](#declare-requirements) as well as the agent's state.

| Capability | What is preserved | What you can do |
| --- | --- | --- |
| **Durable Conversation** | Messages and tool results saved in the session history | Continue a conversation after reconnecting or restarting. |
| **Durable Execution** | Saved progress, pending approvals, and input requests | Resume an interrupted task without resubmitting it. |
| **Durable Workspace** | Files and intermediate results saved to persistent storage | Continue working on the same files across sessions and deployments. |
| **Durable Environment** | Configuration for the execution environment | Provide a compatible image or sandbox template so a new worker can run the same tools. |

A video editing agent needs its source files in the **workspace** and `ffmpeg` in the **environment**. Both must be available to resume editing.

## Define. Build. Run. Serve.

Use `fastagent dev` for local development with live reload. When you're ready to ship, build one package for both embedded and HTTP deployments.

### Define an agent

Write your agent's instructions in `SYSTEM.md`. Extend its capabilities with [Agent Skills](https://github.com/fastagent-sh/fastagent/blob/main/docs/prompts-and-skills.md), [MCP servers](https://github.com/fastagent-sh/fastagent/blob/main/docs/mcp.md), and [TypeScript tools](https://github.com/fastagent-sh/fastagent/blob/main/docs/tools.md).

An agent directory might look like this:

```text
my-agent/
├── SYSTEM.md             System instructions
├── AGENTS.md             Project instructions
├── skills/               Reusable Agent Skills
├── .mcp.json             MCP server configuration
├── src/tools/            TypeScript tools and approval policies
└── fastagent.config.ts   Runtime configuration
```

Already have an agent directory? Run `fastagent init` inside it to add missing project files.

### Declare requirements

The agent declares what it needs. FastAgent checks required credentials and configures tool access. Your deployment provides storage and software.

- **Credentials.** Declare secrets with [`needs()`](https://github.com/fastagent-sh/fastagent/blob/main/docs/secrets.md) and supply them at runtime. FastAgent refuses to start if a required secret is missing.
- **Workspace.** Use a persistent directory or [workspace hooks](https://github.com/fastagent-sh/fastagent/blob/main/docs/sandboxes.md) to save and restore files. Hooks save the host directory when the instance becomes idle and during a clean shutdown. Completing a message doesn't guarantee a file checkpoint. Remote sandbox edits aren't automatically copied back to the host.
- **Environment.** Use `codingTools` to select file and shell tools and `sandbox` to choose where they run. Install the required software on the host or include it in your image or sandbox template.

### Build a package

```bash
fastagent build
```

FastAgent builds your agent into a [standard npm package](https://github.com/fastagent-sh/fastagent/blob/main/docs/packaging-and-ci.md) in `dist/`. You can version, test, publish, and deploy it like any other TypeScript package. Credentials, sessions, and workspace files stay separate.

### Run inside your application

Install `@fastagent-sh/fastagent` in your Node.js or Bun backend, then import your agent package and open an instance. This example uses a [local workspace package](https://github.com/fastagent-sh/fastagent/blob/main/docs/packaging-and-ci.md#option-b-consume-directly-in-a-monorepo-workspace) configured for OpenAI.

```ts
import { resolve } from "node:path";
import { openAgent } from "@fastagent-sh/fastagent";
import releaseAssistant from "@acme/release-assistant";

const agent = await openAgent(releaseAssistant, {
  root: resolve("./data/assistant"),
  secrets: { OPENAI_API_KEY: process.env.OPENAI_API_KEY! },
});
```

[Open the instance](https://github.com/fastagent-sh/fastagent/blob/main/docs/embedding.md) once at startup, reuse it across requests, and call `await agent.close()` on shutdown.

### Serve over HTTP

Generate a service API key once with `openssl rand -hex 32`. Set `FASTAGENT_API_KEY` to that value in both terminals. This key authenticates callers to your service. Keep it separate from your model provider credentials.

In the first terminal, start the built agent from the project directory:

```bash
fastagent start --bind 127.0.0.1
```

In the second terminal, send a request:

```bash
curl http://127.0.0.1:8787/v1/invoke \
  -H "Authorization: Bearer $FASTAGENT_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"conversation":"release","content":"Draft a release checklist.","wait":120}'
```

## One Agent API

`openAgent()` and `connectAgent()` expose the same Agent API for sessions, messages, approvals, and streaming.

To connect to a running service, install `@fastagent-sh/client` in your backend. Keep the service API key out of browser code.

```ts
import { connectAgent } from "@fastagent-sh/client";

const agent = connectAgent("http://127.0.0.1:8787", {
  apiKey: process.env.FASTAGENT_API_KEY!,
});
```

Use the same code with either agent to send a message and inspect the session:

```ts
const reply = await agent.invoke(
  { conversation: "release", content: "What should we check before deployment?" },
  { wait: 120 },
);

if (reply.status === "completed" && reply.answer) {
  console.log(reply.answer.text);
} else if (reply.error) {
  console.error(reply.error.message);
} else {
  console.log(reply.status);
}

const { status, activeTools, usage } = await agent.sessions.get(reply.sessionId);
console.log({ status, tools: activeTools?.map((tool) => tool.name) ?? [], usage });
```

The remote call continues the `release` conversation started by `curl`. A separate embedded instance has its own conversation history.

**Check progress.** `reply.status` describes this message. The session shows current activity and cumulative usage. `{ wait: 120 }` limits the client wait to 120 seconds. Reaching that limit doesn't cancel the task.

**Intervene.** New messages queue by default. To change direction during a run, send a message with `whenBusy: "steer"`. To stop both active and queued work in this session, call `await agent.sessions.cancel(reply.sessionId)`.

You can also use [HTTP/SSE](https://github.com/fastagent-sh/fastagent/blob/main/docs/agent-api.md) from other languages or connect through the [`useChat`, AG-UI, and A2A adapters](https://github.com/fastagent-sh/fastagent/blob/main/docs/protocols.md).

## Runtime capabilities

| Capability | Support |
| --- | --- |
| [Agent definition](https://github.com/fastagent-sh/fastagent/blob/main/docs/overview.md) | Markdown instructions, Agent Skills, MCP servers, and TypeScript tools |
| [Models and harnesses](https://github.com/fastagent-sh/fastagent/blob/main/docs/models.md) | Multiple model providers, `pi-durable` (default), and the optional [DeepSeek Harness](https://github.com/fastagent-sh/fastagent/blob/main/packages/harness-dsh/README.md) |
| [Sessions and storage](https://github.com/fastagent-sh/fastagent/blob/main/docs/sessions-and-storage.md) | SQLite, PostgreSQL, session branching, event replay, and crash recovery |
| [Execution](https://github.com/fastagent-sh/fastagent/blob/main/docs/agent-api.md) | Asynchronous tasks, resumable streams, session cancellation, and request deduplication with `idempotencyKey` |
| [Human-in-the-loop](https://github.com/fastagent-sh/fastagent/blob/main/docs/human-in-the-loop.md) | Tool approvals, structured input, and permission checks on resume |
| [Workspace and sandboxing](https://github.com/fastagent-sh/fastagent/blob/main/docs/sandboxes.md) | Persistent workspaces, local execution, E2B, Vercel, Modal, OpenSandbox, Cloudflare, and custom sandbox providers |
| [Security](https://github.com/fastagent-sh/fastagent/blob/main/docs/secrets.md) | Per-tool credentials, tool access controls, and live secret rotation |
| [Embedding](https://github.com/fastagent-sh/fastagent/blob/main/docs/embedding.md) | Shared PostgreSQL pools and per-instance configuration |
| [Observability](https://github.com/fastagent-sh/fastagent/blob/main/docs/observability.md) | OpenTelemetry traces, token usage, and cost reporting |

A [harness](https://github.com/fastagent-sh/fastagent/blob/main/docs/architecture.md) runs the model and tool loop. For [batching tool calls](https://github.com/fastagent-sh/fastagent/blob/main/docs/tools.md), Pi Durable offers QuickJS Code Mode and DSH offers TypeScript program calls. Each uses its own execution and recovery rules.

Reuse the same `idempotencyKey` when retrying a request. Tools that write to external systems need their own safeguards against duplicate writes.

## Deployment

Deploy FastAgent as part of your application or as a standalone HTTP service. You can run either in a container.

To generate Docker configuration files and check the build context for local state and secrets:

```bash
fastagent deploy init docker
fastagent deploy check --json
```

**Storage.** Store instance state in SQLite on a persistent volume or in PostgreSQL. With PostgreSQL, keep the instance name stable across deployments and persist workspace files separately.

**Isolation.** Sessions within an instance share a workspace. Use separate instances and isolated workspaces for mutually untrusted users. By default, FastAgent relies on host or container isolation (`sandbox: "off"`). Configure a [sandbox](https://github.com/fastagent-sh/fastagent/blob/main/docs/sandboxes.md) for additional isolation, or set `codingTools: false` to disable built-in file and shell tools.

**Scale to zero.** On supported platforms, workers can scale to zero while idle or waiting for human input. A new worker can reopen the instance and resume work. Storage and other infrastructure costs depend on your deployment.

[Deployment guides](https://github.com/fastagent-sh/fastagent/blob/main/docs/deploy.md): Docker, Kubernetes, Cloud Run, Fly.io, Railway, and Amazon Bedrock AgentCore.

## Reliability and performance

[Existing benchmarks](https://github.com/fastagent-sh/fastagent/blob/main/docs/benchmarks.md) measure startup, standby memory, and concurrent load with a simulated model. They also test resuming a pending approval after a clean shutdown. That test doesn't cover a forced crash or the recovery of files and software on a replacement worker.

### Recovery verification

| Scenario | What to verify | Result |
| --- | --- | --- |
| Crash recovery | After a forced crash, is any committed work lost or any external action repeated? | Fault-injection tests pending |
| Agent continuity | Can a replacement worker continue with the expected session history, files, and software? | Worker-replacement tests pending |

### Performance benchmarks

| Benchmark | What to measure | Result |
| --- | --- | --- |
| Recovery latency | P95 time from worker restart to the first resumed execution step | Not yet measured |
| Durability overhead | P95 additional latency per execution step compared with the same harness running without FastAgent | Not yet measured |
| Session restore latency | P95 time to reopen a session as its history grows from 100 to 100,000 entries | Not yet measured |

## Examples

- **[Release checklist](#quickstart)**: Continue a task in a new process and inspect the updated file.
- **[SaaS copilot](https://github.com/fastagent-sh/fastagent/tree/main/examples/saas-copilot)**: Embed a multi-tenant copilot in Hono with resumable streaming and role-based approvals.
- **[GitHub repository agent](https://github.com/fastagent-sh/fastagent/tree/main/examples/github-repo-agent)**: Maintain a conversation for each issue or pull request and require maintainer approval before posting.
- **[X growth agent](https://github.com/fastagent-sh/fastagent/tree/main/examples/x-growth-agent)**: Use an external schedule to research topics, track past posts, and request editorial approval before publishing.

## Packages

| Package | Purpose |
| --- | --- |
| [`@fastagent-sh/fastagent`](https://www.npmjs.com/package/@fastagent-sh/fastagent) | Core TypeScript runtime and CLI for building, running, and deploying agents |
| [`@fastagent-sh/client`](https://github.com/fastagent-sh/fastagent/blob/main/packages/client/README.md) | Standalone TypeScript client for the Agent API |
| [`create-fastagent`](https://github.com/fastagent-sh/fastagent/blob/main/packages/create-fastagent/README.md) | Project scaffolding for new and existing agent directories |
| [`@fastagent-sh/harness-dsh`](https://github.com/fastagent-sh/fastagent/blob/main/packages/harness-dsh/README.md) | DeepSeek Harness integration for FastAgent |

## Resources

[Documentation](https://github.com/fastagent-sh/fastagent/blob/main/docs/README.md) · [Agent API](https://github.com/fastagent-sh/fastagent/blob/main/docs/agent-api.md) · [CLI reference](https://github.com/fastagent-sh/fastagent/blob/main/docs/cli.md) · [Examples](https://github.com/fastagent-sh/fastagent/tree/main/examples) · [Roadmap](https://github.com/fastagent-sh/fastagent/issues/1312)

[Guide for coding agents](https://github.com/fastagent-sh/fastagent/blob/main/docs/ai-start.md) · [Contributing](https://github.com/fastagent-sh/fastagent/blob/main/CONTRIBUTING.md) · [GitHub Issues](https://github.com/fastagent-sh/fastagent/issues) · [Security](https://github.com/fastagent-sh/fastagent/blob/main/SECURITY.md) · [MIT license](https://github.com/fastagent-sh/fastagent/blob/main/LICENSE)
