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
  codemode: true,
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

## Compatibility and storage

Test the agent on a fresh instance before adopting DSH. You can reuse the FastAgent package format, skills, prompt templates and TypeScript tool interface. Check tools, model behavior, step limits and recovery with your actual workload.

Selecting DSH does not convert Pi Durable history or pending work. Use a separate SQLite root and a distinct PostgreSQL instance name. The two harnesses keep different native histories but can share auxiliary state if pointed at the same location.

If you pass custom storage to `openDshAgent`, implement `putMessages(rows)` as an atomic write: commit every row or none. A store with only `putMessage` can stop one message, but a multi-message stop fails with `unavailable` before signaling the tools. The built-in stores support both operations.

If a stop returns `unconfirmed`, call `messages.get` with an affected ID after storage recovers. Reads and same-key retries check the whole stop set without sending another stop. A positive `wait` includes receipt verification. If verification exceeds that budget, the call rejects with `unconfirmed`. An `AbortSignal` detaches the reader without interrupting the stop. Missing or inconsistent receipts return `unconfirmed`. A stop also waits for earlier turns to finish recording their results. If an earlier result remains unconfirmed, check that message separately.

The session refuses new input with `conflict` while a stop or an earlier result is unresolved. Issue a new session-wide stop only if you still intend to stop all outstanding work. Never automatically resend a stop. Await `close()` before handing storage to another worker. Closing refuses new mutations and waits for pending writes, including session deletion. Reopening can resume work that was never durably stopped.

This adapter pins DSH packages at `0.2.2-rc.5`. See [Configuration](https://github.com/fastagent-sh/fastagent/blob/main/docs/configuration.md) and [Moving an agent between hosts](https://github.com/fastagent-sh/fastagent/blob/main/docs/packaging-and-ci.md#moving-an-agent-between-hosts).
