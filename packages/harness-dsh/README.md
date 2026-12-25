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

The adapter loads DSH's `session-checkpoint-policy` to flush session events before model requests and top-level tool execution. A failed checkpoint blocks that dispatch. Custom storage must make every accepted append durable when the session handle's `flush()` resolves. In-memory storage does not survive process loss.

While a tool waits for its checkpoint, `sessions.get()` shows it as `pending`. Only dispatch changes it to `running` and emits `tool_started`. A queued message whose step fails before the model sees it ends as `failed` once that outcome is saved. Unclaimed steering can still reach the next turn, even without another submission.

If preparing a writer fails, including cleanup of canceled inputs, no new message is accepted. Retry with the same key after storage recovers and the writer is released. If a live event append fails or the writer is lost, the affected session refuses new input with `unavailable` until reopened. Other sessions can continue.

If the first message write fails, the adapter checks the original ID and, when supported, the request key before dispatch. If it cannot confirm acceptance, it returns `unconfirmed` and blocks new work in that session. Reopen the agent and check the original ID or key before retrying.

If the final flush or message write fails, a waiting caller can receive `unconfirmed`. The adapter makes one more attempt to save the result without calling the model again. It checks an uncertain write before repeating it. If storage remains unavailable, restore it, reopen the agent and check the original message ID or key. Recovery can reuse a saved turn ending, but cannot recover a result that existed only in memory.

`sessions.cancel()` records the active and queued messages together before acknowledging the stop. The stop receipt only links to a user entry covered by a successful checkpoint. An active tool can keep running until it cooperates, but a replacement worker will not resume the stopped messages. Custom stores need atomic `putMessages()` for multi-message stops. If a stop returns `unconfirmed`, check the original messages after reopening rather than repeating a session-wide stop.

A recorded tool call without a recorded result means the tool may have run. Check the destination before repeating an action with side effects. The checkpoint cannot undo an action or guarantee exactly-once execution.

On restart, FastAgent uses the recorded user entries to distinguish inputs already delivered to DSH from those still waiting. It reuses recorded answers, skips canceled inputs, and restores undelivered inputs in order. Steering stays ahead of later follow-ups.

This adapter pins DSH packages at `0.2.2-rc.5`. See [Configuration](https://github.com/fastagent-sh/fastagent/blob/main/docs/configuration.md) and [Moving an agent between hosts](https://github.com/fastagent-sh/fastagent/blob/main/docs/packaging-and-ci.md#moving-an-agent-between-hosts).
