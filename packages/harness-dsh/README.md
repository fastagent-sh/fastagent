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

If storage cannot open a writer, the new message is not accepted. Retry with the same key once storage is available. If an event append fails or the writer is lost, the affected session refuses new input with `unavailable` until reopened. Other sessions can continue.

If the final flush or message write fails, a waiting caller can receive `unconfirmed`. Restore storage and check the original message ID or key before submitting more work. The adapter checks uncertain writes before saving a result again. On reopen it can recover a missing result from a durable turn ending tied to that message. An in-memory result alone cannot survive worker loss.

A recorded tool call without a recorded result means the tool may have run. Check the destination before repeating an action with side effects. The checkpoint cannot undo an action or guarantee exactly-once execution.

### Upgrading with unfinished work

Drain unfinished work before upgrading where possible. A previous worker could run a tool before saving its call. When the original request survives but dispatch cannot be ruled out, both the model and session history report an unknown outcome. FastAgent preserves the native log.

A saved `queued` status alone does not prove the tool never ran. Recovery checks the last worker's dispatch guarantees and the inputs still pending at a confirmed shutdown. If another worker reopened the session without recording enough evidence, earlier guarantees no longer authorize continuation.

Recovery restores claimed but undelivered inputs ahead of later queued messages. Steering stays on the next-step lane. Inputs processed together keep their shared outcome across restarts. A saved failure after the worker took an input is not a reason to submit it again.

If the interrupted work cannot be identified safely, automatic recovery stops for that session's outstanding messages. Check `messages.get()` for `status: "failed"` and `error.code: "unconfirmed"`. Verify external state before submitting new work. Other sessions remain available. A newer worker cannot enforce these checks on a worker running older code.

This adapter pins DSH packages at `0.2.2-rc.5`. See [Configuration](https://github.com/fastagent-sh/fastagent/blob/main/docs/configuration.md) and [Moving an agent between hosts](https://github.com/fastagent-sh/fastagent/blob/main/docs/packaging-and-ci.md#moving-an-agent-between-hosts).
