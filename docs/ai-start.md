---
title: Develop an Agent with FastAgent
description: "Concise coding-agent guideline for Claude Code, Codex, Cursor, and Pi to scope, build, test, and verify a production FastAgent project."
status: current
---

# Develop an Agent with FastAgent

[← Docs](README.md) · **English** · [简体中文](zh-CN/ai-start.md) · [日本語](ja/ai-start.md)

Guideline for coding agents (Claude Code, Codex, Cursor, Pi) building or editing a FastAgent project.

## Rules & boundaries

- **Trust bundled docs over training data:** FastAgent APIs evolve quickly; read the relevant doc below before implementing optional capabilities instead of guessing flags or signatures.
- **Keep `AGENTS.md` / `SYSTEM.md` strictly for the deployed agent:** FastAgent loads `SYSTEM.md` and `AGENTS.md` as the *agent's own* runtime prompt on every turn — never put coding-agent or repo build instructions inside them.
- If `SYSTEM.md`, `AGENTS.md`, or `fastagent.config.ts` already exists, edit in place instead of scaffolding a nested folder.
- Always run the CLI as `npx @fastagent-sh/fastagent <cmd>` or `pnpm exec fastagent <cmd>` (`npx fastagent` is an unrelated npm package).
- Every file directly inside `src/tools/` is auto-loaded and must default-export `defineTool(...)`; put shared helpers in `lib/`.
- Node native TS and `fastagent build` enforce `--verbatimModuleSyntax --erasableSyntaxOnly --allowImportingTsExtensions`: use `.ts` relative extensions, `import type`, and no `enum`, `namespace`, or parameter properties.
- Declare runtime secrets via `needs([...], fn)` (TypeScript) and `${VAR}` (`.mcp.json`). Remote UIs, BFFs, and edge workers install **only `@fastagent-sh/client`** (never `@fastagent-sh/fastagent`).
- CLI commands never block on a terminal; exit codes are `0` pass, `1` error or `not_ready`, `2` missing flag or HITL pause (`awaiting_approval` / `input_required`).

## Reference docs (read on demand)

Read locally from `node_modules/@fastagent-sh/fastagent/docs/<file>` when present (otherwise fetch `https://raw.githubusercontent.com/fastagent-sh/fastagent/main/docs/<file>`):

- **Models (`OpenAI`, `Anthropic`, `Gemini`, `DeepSeek`, local Ollama/vLLM via `defineOpenAICompatibleProvider`), `codemode`, `needs()`, `layers`, shared storage, OpenTelemetry:** [Configuration](configuration.md)
- **HITL (`requiresApproval`, `api.requestInput`, `verifyApproval`, `interrupt`):** [HITL governance](human-in-the-loop.md)
- **Sandboxes (`SandboxProvider`, `codingTools`, local OS, cloud adapters, custom providers):** [Sandboxes & isolation](sandboxes.md)
- **MCP servers (`.mcp.json`, `stdio` / Streamable HTTP, `${VAR}`, `requiresApproval`):** [MCP servers](mcp.md)
- **In-process embedding (`openAgent`, web framework mounts):** [Embedding](embedding.md)
- **Frontend & multi-agent protocols (`@fastagent-sh/client`, `useChat`, `AG-UI 1.0`, `A2A 1.0`, `--protocols all`):** [Frontend & multi-agent protocols](protocols.md)
- **Deploy & CI (containers, scale-to-zero, AWS Bedrock AgentCore):** [Deploy](deploy.md) · [Packaging, Distribution & CI/CD](packaging-and-ci.md)
- **CLI flags, exit codes & errors:** [CLI reference](cli.md) · [Troubleshooting](troubleshooting.md)

## 1. Scope & layout

Before editing, clarify only what is unspecified: model provider, `codingTools: false` vs `sandbox` mode, which actions require HITL (`requiresApproval` / `api.requestInput`), whether native program batching helps read fan-out, and how callers connect (standalone HTTP with optional `--protocols all`, embedded `openAgent()`, or container deploy).

| Path | Role |
| --- | --- |
| `SYSTEM.md`, `AGENTS.md` | Deployed agent's system prompt & standing rules (re-read every turn) |
| `skills/<name>/SKILL.md` | AAIF reusable playbooks (`name` matches folder, `description` ≤ 1024 chars) |
| `prompts/<name>.md` | Slash templates (`/name`) |
| `src/tools/<name>.ts` | Default-export `defineTool(...)` (JSON Schema `as const` or Standard JSON Schema v1 like Zod v4); helpers in `lib/` |
| `.mcp.json` | External MCP servers (`${VAR}` secrets, `requiresApproval`) |
| `fastagent.config.ts` | Default-export `defineAgent({ model, harness, sandbox, codingTools, piCodemode, dshPtc, providers, mcpServers, starters })` |

## 2. Scaffold & minimal offline baseline

```bash
npm create fastagent@latest my-agent -- --no-input && cd my-agent
# Or adopt in place: npx @fastagent-sh/fastagent init . --no-input
```

Scaffolding generates `tsconfig.json`, `typescript`, `@types/node`, and `typecheck` / `test` scripts ready for offline `tsc --noEmit` and `node:test`.

Minimal tool + offline unit-test pattern (for `needs([...], fn)` tools, call `factory.build({ SECRET: "test" })` first):

**`lib/batches.ts`**

```ts
export const batchCount = (items: number, size: number) => Math.ceil(items / size);
```

**`src/tools/plan-batches.ts`**

```ts
import { defineTool } from "@fastagent-sh/fastagent";
import { batchCount } from "../../lib/batches.ts";

export default defineTool({
  name: "plan-batches",
  description: "Count batches for a non-negative item count and positive batch size.",
  parameters: {
    type: "object",
    properties: { items: { type: "integer", minimum: 0 }, size: { type: "integer", minimum: 1 } },
    required: ["items", "size"],
    additionalProperties: false,
  } as const,
  execute: async ({ items, size }) => JSON.stringify({ batches: batchCount(items, size) }),
});
```

**`test/batches.test.ts`**

```ts
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolInvocationApi } from "@fastagent-sh/fastagent";
import { batchCount } from "../lib/batches.ts";
import planBatches from "../src/tools/plan-batches.ts";

const stubApi: ToolInvocationApi = { output: () => {}, executeTool: async () => ({}) };

test("plan-batches computes batch counts", async () => {
  assert.equal(batchCount(5, 2), 3);
  const res = await planBatches.execute({ items: 5, size: 2 }, stubApi, { sessionId: "ses_test" });
  assert.deepEqual(res.output, [{ type: "text", text: '{"batches":3}' }]);
});
```

## 3. Verification gates

Run in order before finishing:

```bash
npm run typecheck
npm test
npx @fastagent-sh/fastagent info --json
npx @fastagent-sh/fastagent build --json
npx @fastagent-sh/fastagent login <provider/modelId> --check --json
```

- If `info --json` lists `unsetSecrets` or `login --check --json` exits `1`, ask the user to configure `.env` or run `npx @fastagent-sh/fastagent login` in their terminal, then re-check.
- When credentials are ready, smoke-test live execution (`exit 2` with `{ "type": "unfinished", ... }` means a HITL pause — resolve via `fastagent interrupt approve|submit --json`):
  ```bash
  npx @fastagent-sh/fastagent invoke --no-input --json "Smoke-test prompt"
  ```
- Before shipping containers, run `npx @fastagent-sh/fastagent deploy check --json` (after `deploy init docker|fly|railway|compose` if needed).
