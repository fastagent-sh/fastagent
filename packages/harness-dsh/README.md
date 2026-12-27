# @fastagent-sh/harness-dsh

Use [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) as the execution loop for a [FastAgent](https://github.com/fastagent-sh/fastagent) application. Embedded and HTTP callers use the FastAgent Agent API.

## Install

```bash
npm install @fastagent-sh/harness-dsh
```

## Use with FastAgent

Enable in `fastagent.config.ts`:

```ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-sonnet-4-6",
  harness: "dsh",
  sandbox: "workspace", // "off" (default) | "workspace" | "read-only" | "e2b" | "vercel" | ...
  codingTools: true,
  // dshPtc: ["lookup"], // optional: bind an authored, non-interactive tool
});
```

To try DSH without changing the project default, use a fresh test root and a unique instance name. A local `invoke` can forward to the service already running at the selected root, even with `--harness dsh`. The flag does not change that service's harness.

```bash
fastagent invoke "Say hello." --harness dsh --root .fastagent/dsh-test --name dsh-test
```

```ts
import { baseEnv, openAgent } from "@fastagent-sh/fastagent";
import myAgent from "./dist/index.js";

const agent = await openAgent(myAgent, {
  root: "/var/lib/myapp/dsh-embedded-test",
  name: "dsh-embedded-test",
  secrets: { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY },
  env: baseEnv(process.env),
  harness: "dsh",
  sandbox: "workspace",
});
try {
  console.log((await agent.info()).agent.name);
} finally {
  await agent.close();
}
```

## Native program calls

With `harness: "dsh"` and `dshPtc: ["lookup"]`, the model can call `lookup` directly or call `batch` with TypeScript such as `inspect(await tools.lookup({}))`. The DSH adapter includes a named PTC registry beside ordinary tools. Bind only trusted, non-interactive authored tools. A session allow-list must include both `batch` and the requested binding. Built-ins, MCP tools and approval gates are not program bindings.

PTC requires Node.js, not Bun. The named registry uses ownerless, single-call TypeScript execution. Programs run in a fresh local Node VM process with DSH's read-only file policy and Node APIs disabled. The VM is not an isolation boundary. Use a trusted host with a supported OS sandbox. Remote sandbox providers are not supported for PTC. A program has no durable variable store or automatic script replay. After interruption, check tool evidence before repeating work. Pi's QuickJS scripts and saved values are not interchangeable with PTC.

## Compatibility and storage

Test the agent on a fresh instance before adopting DSH. You can reuse the FastAgent package format, skills, prompt templates and TypeScript tool interface. Check tools, model behavior, step limits and recovery with your actual workload.

Selecting DSH does not convert Pi Durable history or pending work. Use a separate SQLite root and a distinct PostgreSQL instance name. The two harnesses keep different native histories but can share auxiliary state if pointed at the same location.

A DSH input and its receipt are stored together before dispatch. A lost response is checked against the original ID and request key. If acceptance is uncertain, reopen the agent and check that same ID or key before retrying. Custom backends must implement `DshSessionHandle.accept` as one atomic insertion and `updateSessionMeta` against the latest non-deleted session under write ownership. Retired sessions cannot be recreated by a late write.

Manual compaction uses DSH's token meter and basic compaction engine. It calls the model on the answered history and applies optional instructions only to that request. No tools are offered for summarization. A missing range or non-shrinking result is an error, not a successful context replacement. Original entries remain readable. Automatic compaction is off.

Usage is derived from the native attempt stream. Custom backends must preserve the full usage chunk, including the adapter's `modelKey` and optional `cost`. A backend must reject event appends once the session is retired. Usage reads can scan inactive and retired sessions. Retired totals are cached only for the lifetime of the worker.

DSH handles bounded retries for transient rate-limit and server failures. By default it retries once. The adapter option `retry.baseDelayMs` sets the positive initial delay for exponential backoff (1 ms by default). Set `retry.maxRetries` to zero to disable retries.

On restart, the adapter reads the persisted event prefix before activating a session. A completed turn can repair its outstanding receipts without another model call. Otherwise it preserves the original inputs and carries completed model rounds into the remaining step limit. A provider retry of an unfinished round does not spend a second step. Session steering left over at the step limit is queued for the next turn.

Before acknowledging a DSH stop, FastAgent records the affected native message receipts together. A running tool can still finish; cancellation cannot undo an external action. If a stop is unconfirmed, reopen and check the original IDs rather than resending a session-wide stop. Custom backends must implement `settleMessages` as an atomic transition of open receipts only.

The official DSH checkpoint policy waits for durable session events before a model request or top-level tool dispatch. Nested tools share their outer call's checkpoint. A recorded call without a result may have run. Check the destination before repeating a side effect. Custom storage must make all prior appends durable when the session handle's `flush()` resolves. If the writer is lost, reopen the agent before submitting new work.

This adapter targets only DSH `0.4.0-rc.1` with Cordis `4.3.0`. Use a fresh SQLite root (schema 2) or PostgreSQL database (schema 3). Earlier session formats are not supported. See [Configuration](https://github.com/fastagent-sh/fastagent/blob/main/docs/configuration.md) and [Moving an agent between hosts](https://github.com/fastagent-sh/fastagent/blob/main/docs/packaging-and-ci.md#moving-an-agent-between-hosts).
