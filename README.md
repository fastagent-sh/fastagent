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

FastAgent is a TypeScript runtime for building and running AI agents that can pick up work across sessions, restarts, and deployments. Define agents with Markdown, Agent Skills, MCP servers, and TypeScript tools.

- **Durable.** Resume interrupted work, return to a conversation, or start a new one with files from earlier tasks.
- **Portable.** Embed an agent in your application or serve the same package over HTTP through one Agent API.
- **Controlled.** Choose where tools run, which credentials they receive, and which actions need approval.

Run on your own infrastructure without a FastAgent account or managed service.

[Try it locally](#quickstart): write a release checklist, let the process exit, then update the same file in a new process.

## Install

| Runtime | Install the CLI |
| --- | --- |
| Node.js 22.22+ | `npm install -g @fastagent-sh/fastagent` |
| Bun 1.4.4+ | `bun add -g @fastagent-sh/fastagent` |

For Bun without Node.js, use `bun run --bun fastagent` in place of `fastagent`. You can also [create a project without a global install](https://github.com/fastagent-sh/fastagent/blob/main/docs/quickstart.md).

## Quickstart

Create an agent and ask it to write a file. In an interactive terminal, choose a model that supports tool calls and sign in if prompted.

```bash
fastagent init my-agent
cd my-agent
fastagent invoke "Write a release checklist for my app and save it as release.md."
```

When the command exits, continue the work in a **new process**:

```bash
fastagent invoke --last "Add a rollback plan to the same file."
```

Open `.fastagent/dev/release.md` to check the result. The second process reopened the last session, so the agent could identify the file from the conversation and edit it in the same workspace.

To reuse your [model](https://github.com/fastagent-sh/fastagent/blob/main/docs/models.md) across runs, set `FASTAGENT_MODEL` in `.env` to an ID from `fastagent models`.

## What makes an agent durable?

An **agent instance** has a stable identity across tasks and sessions. Each session has its own conversation history. Sessions in the same instance can work on the same files.

```text
One agent instance
├── Session A   Draft a release checklist → wait for approval → resume
├── Session B   Review the checklist in a separate conversation
└── Workspace   release.md
```

| Capability | What carries over | What you can do |
| --- | --- | --- |
| **Durable Conversation** | Committed messages and tool results | Reopen a session or reconnect to its event stream. |
| **Durable Execution** | Saved progress, pending approvals, and input requests | Resume interrupted work without resubmitting the task. |
| **Durable Workspace** | Files and intermediate results saved to persistent storage | Continue editing them in another session or on a replacement worker. |
| **Durable Environment** | Sandbox settings and image or template selection, where supported | Run the same commands on a fresh worker provisioned with compatible software. |

For example, a video agent needs its footage in the **workspace** and `ffmpeg` in the **environment**. A replacement worker needs both. Keep the files on persistent storage and provide the executable in the worker image or sandbox.

## Define. Build. Run. Serve.

Run `fastagent dev` to start the local API from source with live reload. For distribution, build one package that you can embed in a backend or serve independently.

### Define an agent

Start with `SYSTEM.md`. Add [Agent Skills](https://github.com/fastagent-sh/fastagent/blob/main/docs/prompts-and-skills.md), [MCP servers](https://github.com/fastagent-sh/fastagent/blob/main/docs/mcp.md), and [TypeScript tools](https://github.com/fastagent-sh/fastagent/blob/main/docs/tools.md) as needed.

```text
my-agent/
├── SYSTEM.md             Instructions
├── AGENTS.md             Standing rules
├── skills/               Reusable skills, each with a SKILL.md
├── .mcp.json             MCP server connections
├── src/tools/            Tools and approval rules
└── fastagent.config.ts   Model, harness, and sandbox settings
```

Already have an agent directory? Run `fastagent init` inside it to add missing project files.

### Declare requirements

**The agent declares what it needs. FastAgent coordinates how those needs are met. The deployment supplies the resources.**

- **Credentials:** Declare required secrets with [`needs()`](https://github.com/fastagent-sh/fastagent/blob/main/docs/secrets.md). FastAgent refuses to start if the host omits a required value.
- **Files:** Use a persistent directory or [workspace hooks](https://github.com/fastagent-sh/fastagent/blob/main/docs/sandboxes.md) to restore files before work resumes. Hooks save the host directory on idle and clean shutdown. Message completion alone doesn't guarantee a file checkpoint, and remote sandbox edits aren't automatically copied back.
- **Software:** Set `codingTools` to choose file and shell tools and `sandbox` to select where they run. Supply required programs there. FastAgent doesn't reinstall software from an earlier machine.

### Build a package

```bash
fastagent build
```

The result in `dist/` is a [standard npm package](https://github.com/fastagent-sh/fastagent/blob/main/docs/packaging-and-ci.md). Version and deploy it separately from each instance's credentials, sessions, and working files.

### Embed in your application

Install `@fastagent-sh/fastagent` in your Node.js or Bun backend. Import the agent by package name. Here, `@acme/release-assistant` is a [local workspace package](https://github.com/fastagent-sh/fastagent/blob/main/docs/packaging-and-ci.md#option-b-consume-directly-in-a-monorepo-workspace) configured for OpenAI. No registry or separate HTTP server is required.

```ts
import { resolve } from "node:path";
import { openAgent } from "@fastagent-sh/fastagent";
import assistant from "@acme/release-assistant";

const agent = await openAgent(assistant, {
  root: resolve("./data/assistant"),
  secrets: { OPENAI_API_KEY: process.env.OPENAI_API_KEY! },
});
```

[Open the instance](https://github.com/fastagent-sh/fastagent/blob/main/docs/embedding.md) once at startup, reuse it across requests, and call `await agent.close()` on shutdown.

### Serve over HTTP

To run the built agent as a service instead, generate a key with `openssl rand -hex 32`. Set `FASTAGENT_API_KEY` to the same value in the server and trusted client terminals. Keep it separate from the model provider key.

```bash
fastagent start --bind 127.0.0.1
```

In the client terminal, start a conversation:

```bash
curl http://127.0.0.1:8787/v1/invoke \
  -H "Authorization: Bearer $FASTAGENT_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"conversation":"release","content":"Draft a release checklist.","wait":120}'
```

## One Agent API

Use the embedded `agent` above, or install `@fastagent-sh/client` and connect to the service from a trusted backend. Keep instance API keys out of browser code:

```ts
import { connectAgent } from "@fastagent-sh/client";

const agent = connectAgent("http://127.0.0.1:8787", {
  apiKey: process.env.FASTAGENT_API_KEY!,
});
```

**The same application code works with either agent:**

```ts
const reply = await agent.invoke(
  { conversation: "release", content: "What should we check before deployment?" },
  { wait: 120 },
);
console.log(reply.status, reply.answer?.text);
```

The remote call continues the conversation started by `curl`. Conversation names belong to an instance, so a separate embedded instance starts its own history. `wait` limits the client wait in seconds. Check the status before using the answer.

Both clients support sessions, messages, approvals, and streaming. Use [HTTP/SSE](https://github.com/fastagent-sh/fastagent/blob/main/docs/agent-api.md) from other languages or connect through the [`useChat`, AG-UI, and A2A adapters](https://github.com/fastagent-sh/fastagent/blob/main/docs/protocols.md).

## Runtime capabilities

| Area | Support |
| --- | --- |
| [Agent definition](https://github.com/fastagent-sh/fastagent/blob/main/docs/overview.md) | Markdown, Agent Skills, MCP servers, and typed TypeScript tools. |
| [Models and harnesses](https://github.com/fastagent-sh/fastagent/blob/main/docs/models.md) | Choose your model provider and the harness that runs the tool loop: `pi-durable` (default) or the [DeepSeek harness](https://github.com/fastagent-sh/fastagent/blob/main/packages/harness-dsh/README.md). |
| [Sessions and storage](https://github.com/fastagent-sh/fastagent/blob/main/docs/sessions-and-storage.md) | SQLite, PostgreSQL, session branching, event replay, and crash recovery. |
| [Execution](https://github.com/fastagent-sh/fastagent/blob/main/docs/agent-api.md) | Asynchronous messages, resumable streams, and request deduplication with `idempotencyKey`. External writes need their own idempotency protection. |
| [Tools and approvals](https://github.com/fastagent-sh/fastagent/blob/main/docs/human-in-the-loop.md) | Structured input, approval checks, and permission checks on resume. Use [`codemode`](https://github.com/fastagent-sh/fastagent/blob/main/docs/tools.md) to batch reads and filter results. |
| [Workspaces and sandboxes](https://github.com/fastagent-sh/fastagent/blob/main/docs/sandboxes.md) | Local execution, E2B, Vercel, Modal, OpenSandbox, Cloudflare, and custom sandbox providers. |
| [Embedding](https://github.com/fastagent-sh/fastagent/blob/main/docs/embedding.md) | Shared PostgreSQL pools, per-instance context, and live secret rotation. |
| [Observability](https://github.com/fastagent-sh/fastagent/blob/main/docs/observability.md) | OpenTelemetry traces, token usage, and cost reporting. |

## Deployment

Run FastAgent in your application, as a standalone service, or in a container. To prepare a Docker deployment and check the build context for local state and secrets:

```bash
fastagent deploy init docker
fastagent deploy check --json
```

**Storage.** Keep the SQLite instance directory on a persistent volume, or reconnect to PostgreSQL with the same instance name. With PostgreSQL, persist workspace files separately.

**Isolation.** Sessions share an instance's workspace. Use separate instances and isolated directories or sandboxes for mutually untrusted users. The default `sandbox: "off"` relies on host or container isolation. Set `codingTools: false` to disable built-in file and shell tools.

**Scale to zero.** A worker can shut down while an approval is pending. On supported platforms, the host wakes a worker on demand. Storage charges may still apply.

[Deployment guides](https://github.com/fastagent-sh/fastagent/blob/main/docs/deploy.md): Docker, Kubernetes, Cloud Run, Fly.io, Railway, and Amazon Bedrock AgentCore.

## Reliability and performance

### Recovery verification

| Scenario | What to verify | Result |
| --- | --- | --- |
| Crash recovery | Fault scenarios passed / tested, checking for lost work and duplicate actions after a forced shutdown. | Not yet measured |
| Agent continuity | Tasks completed on a replacement worker with the expected session history, files, and software. | Not yet measured |

### Performance benchmarks

| Benchmark | What to measure | Result |
| --- | --- | --- |
| Recovery latency | P95 time from worker restart to the first resumed step. | Not yet measured |
| Durability overhead | P95 added latency per step compared with running the same harness directly. | Not yet measured |
| Long session history | P95 time to reopen a session as its history grows from 100 to 100,000 entries. | Not yet measured |

[Existing benchmarks](https://github.com/fastagent-sh/fastagent/blob/main/docs/benchmarks.md) cover startup time, memory per tenant, concurrent requests, and approval resumption after a clean shutdown. They use a simulated model to isolate runtime and storage costs.

## Examples

- **[Release checklist](#quickstart)**: Run two processes against the same local workspace and inspect the updated file.
- **[SaaS copilot](https://github.com/fastagent-sh/fastagent/tree/main/examples/saas-copilot)**: Refresh a Hono-backed chat mid-response, reconnect to the stream, and test role-based approvals.
- **[GitHub repository agent](https://github.com/fastagent-sh/fastagent/tree/main/examples/github-repo-agent)**: Keep a conversation per issue or pull request and require maintainer approval before posting.
- **[X growth agent](https://github.com/fastagent-sh/fastagent/tree/main/examples/x-growth-agent)**: Wake an agent on a schedule, research posts, and send drafts for editorial approval.

## Packages

| Package | Purpose |
| --- | --- |
| [`@fastagent-sh/fastagent`](https://www.npmjs.com/package/@fastagent-sh/fastagent) | TypeScript runtime and CLI for building, embedding, and serving agents. |
| [`@fastagent-sh/client`](https://github.com/fastagent-sh/fastagent/blob/main/packages/client/README.md) | Standalone HTTP/SSE client and streaming protocol adapters. |
| [`create-fastagent`](https://github.com/fastagent-sh/fastagent/blob/main/packages/create-fastagent/README.md) | Create a project with `npm create fastagent@latest` without a global install. |
| [`@fastagent-sh/harness-dsh`](https://github.com/fastagent-sh/fastagent/blob/main/packages/harness-dsh/README.md) | Optional DeepSeek harness for the same Agent API. |

## Resources

[Documentation](https://github.com/fastagent-sh/fastagent/blob/main/docs/README.md) · [Agent API](https://github.com/fastagent-sh/fastagent/blob/main/docs/agent-api.md) · [CLI](https://github.com/fastagent-sh/fastagent/blob/main/docs/cli.md) · [Roadmap](https://github.com/fastagent-sh/fastagent/issues/1312) · [GitHub Issues](https://github.com/fastagent-sh/fastagent/issues)

[Coding agent guide](https://github.com/fastagent-sh/fastagent/blob/main/docs/ai-start.md) · [Contributing](https://github.com/fastagent-sh/fastagent/blob/main/CONTRIBUTING.md) · [Security](https://github.com/fastagent-sh/fastagent/blob/main/SECURITY.md) · [MIT license](https://github.com/fastagent-sh/fastagent/blob/main/LICENSE)
