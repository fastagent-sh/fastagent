# @fastagent-sh/harness-dsh

Run any [FastAgent](https://github.com/fastagent-sh/fastagent) on [DeepSeek Harness (`@deepseek-ai/dsh`)](https://github.com/deepseek-ai/deepseek-harness) with 100% Agent API conformance parity, shared `SandboxProvider` isolation (local OS, cloud sandboxes, or custom providers), durable HITL interrupts, and `codemode` — with zero changes to your prompts, skills, tools, or callers.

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

## Full contract & storage parity

- **Same Agent API:** Streaming, `steer` / `queue` / `reject`, idempotency, cancellation, historical rewind `forkFrom`, compaction, attachments, usage, runtime `layers`, durable HITL interrupts & `verifyApproval`, `codemode` (including durable `store()` / `load()`), OpenTelemetry traces, and crash recovery pass the full Agent API conformance suite.
- **Same durable storage:** Shares your SQLite or PostgreSQL storage in an isolated namespace without touching `pi-durable` sessions, while sharing durable credentials, interrupt records, and conversation mappings.
- **100% portable assets:** `SYSTEM.md`, `AGENTS.md`, `skills/`, `prompts/`, `.mcp.json`, `src/tools/`, and `mcpServers` run identically across `pi-durable` and `dsh`.

Pins `@deepseek-ai/dsh@0.2.2-rc.5` while upstream matures toward 1.0. See [Configuration](https://github.com/fastagent-sh/fastagent/blob/main/docs/configuration.md) and [Sandboxes & Isolation](https://github.com/fastagent-sh/fastagent/blob/main/docs/sandboxes.md).
