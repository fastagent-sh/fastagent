# @fastagent-sh/harness-dsh

Run any [FastAgent](https://github.com/fastagent-sh/fastagent) on [DeepSeek Harness (`@deepseek-ai/dsh`)](https://github.com/deepseek-ai/deepseek-harness) with full Agent API parity and shared `SandboxProvider` confinement (local OS `sandbox-exec` / `bwrap` or any pluggable remote `SandboxProvider`)—with zero changes to your prompt, skills, portable tools, or callers.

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
  sandbox: "workspace", // "off" (default) | "workspace" | "read-only"
  codingTools: true,
});
```

Or override per CLI command:

```bash
fastagent dev --harness dsh
fastagent dev --harness dsh --sandbox read-only
fastagent invoke "summarize this repo" --harness dsh
fastagent start --harness dsh
```

Or programmatically via `openAgent()`:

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

## What stays the same (and what differs)

- **Same Agent API:** Streaming, `steer` / `queue` / `reject`, idempotency, cancellation, forking, compaction, attachments, usage, context layers, approval wake re-verification, OTLP traces, and crash recovery pass 100% of `agent-api-conformance.ts`.
- **Same storage:** Shares your SQLite file or PostgreSQL database in its own table namespace (`dsh_*`) without touching `pi-durable` sessions, while sharing durable credentials and conversation mappings.
- **100% portable assets:** `SYSTEM.md`, `AGENTS.md`, `skills/`, `prompts/`, `.mcp.json`, `src/tools/` (`defineTool` or Standard JSON Schema v1 tool objects), and `mcpServers` run identically without single-harness shims.

## Upstream version note

Pins `@deepseek-ai/dsh@0.2.2-rc.5` while upstream matures toward a 1.0 release.

See [Configuration](https://github.com/fastagent-sh/fastagent/blob/main/docs/configuration.md#harness-and-sandbox-selection) and [Technical architecture](https://github.com/fastagent-sh/fastagent/blob/main/docs/architecture.md).
