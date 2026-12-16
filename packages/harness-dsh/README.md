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

Or override per CLI command or `openAgent()` call:

```bash
fastagent dev --harness dsh --sandbox read-only
fastagent invoke "summarize this repo" --harness dsh
```

```ts
import { baseEnv, openAgent } from "@fastagent-sh/fastagent";
import myAgent from "./dist/index.js";

const agent = await openAgent(myAgent, {
  root: "/var/lib/myapp/agent",
  secrets: { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY },
  env: baseEnv(process.env),
  harness: "dsh",
  sandbox: "workspace",
});
```

## Compatibility and storage

Test the agent on a fresh instance before adopting DSH. You can reuse the FastAgent package format, skills, prompt templates and TypeScript tool interface. Check tools, model behavior, step limits and recovery with your actual workload.

Selecting DSH does not convert Pi Durable history or pending work. Use a separate SQLite root and a distinct PostgreSQL instance name. The two harnesses keep different native histories but can share auxiliary state if pointed at the same location.

This adapter pins DSH packages at `0.2.2-rc.5`. See [Configuration](https://github.com/fastagent-sh/fastagent/blob/main/docs/configuration.md) and [Moving an agent between hosts](https://github.com/fastagent-sh/fastagent/blob/main/docs/packaging-and-ci.md#moving-an-agent-between-hosts).
