---
title: Develop an Agent with FastAgent
description: "Concise coding-agent playbook for Claude Code, Codex, Cursor, and Pi to scope, build, test, and verify a production FastAgent project."
status: current
---

# Develop an Agent with FastAgent

Operational guideline for **coding agents** (Claude Code, Codex, Cursor, Pi) building or updating a FastAgent project. Keep edits minimal, follow the boundaries below, and read the linked reference docs on demand rather than guessing APIs.

```text
scope → scaffold / adopt → author files → unit test → CLI gates → deploy check
```

## Boundaries & rules

- **Reuse before scaffolding:** If `fastagent.config.ts`, `AGENTS.md`, or `SYSTEM.md` already exists, adopt and edit in place. Never invent custom framework glue.
- **CLI invocation:** Always run `npx @fastagent-sh/fastagent <cmd>` or `pnpm exec fastagent <cmd>` (never `npx fastagent`, an unrelated npm package).
- **Secrets hygiene:** Never ask the user to paste API keys into chat, and never hardcode secrets in `SYSTEM.md`, `AGENTS.md`, `.mcp.json`, or `src/`. Use `needs([...], fn)` in TypeScript and `${VAR}` placeholders in MCP configs.
- **Tool layout & TS rules:** Put shared helpers in `lib/`, never directly in `src/tools/` (every file in `src/tools/` is auto-loaded as a tool). Use `.ts` extensions on relative imports, `import type` for type-only imports, and erasable TypeScript syntax only (no `enum`, `namespace`, or parameter properties).
- **Caller package boundary:** Remote UIs, BFFs, and edge workers install **only `@fastagent-sh/client`** (never `@fastagent-sh/fastagent`).
- **Non-blocking verification:** Never block on interactive terminal input. CLI exit codes are deterministic: `0` pass, `1` failure or missing credentials, `2` missing flag or HITL pause (`awaiting_approval` / `input_required`).
- **Progressive disclosure:** Read the specific doc below before implementing that capability.

## Reference docs (read only when needed)

When reading this file remotely, resolve relative links against `https://raw.githubusercontent.com/fastagent-sh/fastagent/main/docs/<file>`:

- **Models, gateways, `codemode`, `needs()`, `layers`, shared storage, OpenTelemetry:** [Configuration](configuration.md)
- **HITL (`requiresApproval`, `api.requestInput`, `verifyApproval`, `interrupt`):** [HITL governance](human-in-the-loop.md)
- **Sandboxes (`SandboxProvider`, `codingTools`, local OS, cloud adapters, custom providers):** [Sandboxes & isolation](sandboxes.md)
- **MCP servers (`.mcp.json`, `stdio` / Streamable HTTP, `${VAR}` secrets, `requiresApproval`):** [MCP servers](mcp.md)
- **In-process embedding (`openAgent`, web framework mounts):** [Embedding](embedding.md)
- **Frontend & multi-agent protocols (`@fastagent-sh/client`, `useChat`, `AG-UI 1.0`, `A2A 1.0`, `--protocols all`):** [Frontend & multi-agent protocols](protocols.md)
- **Containers, scale-to-zero, AWS Bedrock AgentCore & CI gates:** [Deploy](deploy.md) · [Packaging, Distribution & CI/CD](packaging-and-ci.md)
- **Flags, exit codes & error recovery:** [CLI reference](cli.md) · [Troubleshooting](troubleshooting.md)

## 1. Scope & map responsibilities

Confirm only what is not already clear from the user's request before editing:
1. **Goal & playbooks** — system prompt (`SYSTEM.md` / `AGENTS.md`), reusable skills (`skills/<name>/SKILL.md`), slash templates (`prompts/<name>.md`).
2. **Model** — any supported provider (`OpenAI`, `Anthropic`, `Gemini`, `DeepSeek`) or a local OpenAI-compatible gateway (`Ollama`, `vLLM`) via `defineOpenAICompatibleProvider`.
3. **Tools & isolation** — typed tools in `src/tools/<name>.ts` (`defineTool` with JSON Schema `as const` or Standard JSON Schema v1 such as Zod v4), external MCP in `.mcp.json`; set `codingTools: false` for tool-only agents or pick `sandbox: "read-only" | "workspace" | "<cloud>"` when shell/file tools are needed.
4. **HITL & batching** — gate risky or irreversible actions with `requiresApproval` or `api.requestInput()`; set `codemode: true` for multi-hop read/filter workflows (HITL tools remain top-level automatically).
5. **Integration target** — standalone HTTP (`dev` / `start`; pass `--protocols all` when exposing `useChat`, `AG-UI 1.0`, or `A2A 1.0`), embedded `openAgent()`, or container / scale-to-zero deploy.

| Concern | Path | Convention |
| --- | --- | --- |
| Role & boundaries | `SYSTEM.md`, `AGENTS.md` | Re-read on every turn; zero hardcoded secrets |
| Reusable playbooks | `skills/<name>/SKILL.md` | AAIF frontmatter (`name` matches folder, `description` ≤ 1024 chars) |
| Slash templates | `prompts/<name>.md` | Triggered when a message starts with `/<name>` |
| Typed tools | `src/tools/<name>.ts` | Default-export `defineTool(...)` (wrap with `needs([...], fn)` for secrets); helpers go in `lib/` |
| External MCP | `.mcp.json` or `fastagent.config.ts` | `${VAR}` placeholders for secrets; `requiresApproval` for mutating tools |
| Runtime config | `fastagent.config.ts` | Default-export `defineAgent({ model, harness, sandbox, codingTools, codemode, providers, mcpServers, starters })` |

## 2. Scaffold or adopt

```bash
npm create fastagent@latest my-agent -- --no-input
cd my-agent
# Or adopt an existing folder in place (preserves existing files):
# npx @fastagent-sh/fastagent init . --no-input

npm install --save-dev typescript @types/node
npm pkg set 'scripts.typecheck=tsc --noEmit' 'scripts.test=node --test test/*.test.ts'
```

**`tsconfig.json`**

```json
{
  "compilerOptions": {
    "target": "ES2025",
    "module": "NodeNext",
    "strict": true,
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "verbatimModuleSyntax": true,
    "erasableSyntaxOnly": true,
    "skipLibCheck": true,
    "types": ["node"]
  },
  "include": ["src/**/*.ts", "lib/**/*.ts", "test/**/*.ts", "fastagent.config.ts"]
}
```

## 3. Minimal offline baseline & unit test

Use this minimal structure as a verified starting pattern (compiles and runs completely offline; for `needs([...], fn)` tools, call `factory.build({ SECRET: "test" })` in unit tests; see [Configuration](configuration.md) and [HITL governance](human-in-the-loop.md) for `providers`, `codemode`, `requiresApproval`, and `api.requestInput`):

**`SYSTEM.md`**

```markdown
# Review assistant

Help the owner review project proposals in manageable batches. Separate evidence from assumptions, use `review-batches` when planning a review, and call `plan-batches` for exact batch counts.
```

**`skills/review-batches/SKILL.md`**

```markdown
---
name: review-batches
description: Plan manageable batches when the owner asks to review a set of proposals.
---

Confirm which proposals are in scope and the preferred batch size. Call `plan-batches` for the count, group related proposals, and present a draft plan before any external action.
```

**`lib/batches.ts`**

```ts
export function batchCount(items: number, size: number): number {
  return Math.ceil(items / size);
}
```

**`src/tools/plan-batches.ts`**

```ts
import { defineTool } from "@fastagent-sh/fastagent";
import { batchCount } from "../../lib/batches.ts";

export default defineTool({
  name: "plan-batches",
  description: "Count review batches for a non-negative item count and a positive batch size.",
  parameters: {
    type: "object",
    properties: {
      items: { type: "integer", minimum: 0 },
      size: { type: "integer", minimum: 1 },
    },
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

const stubApi: ToolInvocationApi = {
  output: () => {},
  executeTool: async () => ({}),
};

test("batch planning calculates counts, and the tool answers with them", async () => {
  assert.equal(batchCount(5, 2), 3);
  const result = await planBatches.execute({ items: 5, size: 2 }, stubApi, { sessionId: "ses_test" });
  assert.deepEqual(result.output, [{ type: "text", text: '{"batches":3}' }]);
});
```

## 4. Verification gates (run in order)

Run every gate before reporting completion:

```bash
npm run typecheck
npm test
npx @fastagent-sh/fastagent info --json
npx @fastagent-sh/fastagent build --json
npx @fastagent-sh/fastagent login <provider/modelId> --check --json
```

- If `info --json` reports `unsetSecrets` or `login --check --json` exits `1` (`not_ready`), tell the user to set secrets in `.env` or run `npx @fastagent-sh/fastagent login` in their own terminal, then re-run `--check`.
- Once credentials are ready, run a non-interactive smoke test (a HITL pause exits `2` with `{ "type": "unfinished", ... }`; resume via `fastagent interrupt list|approve|deny|submit --json`):
  ```bash
  npx @fastagent-sh/fastagent invoke --no-input --json "Smoke-test prompt"
  ```
- Before shipping containers or images, scaffold if needed (`deploy init docker|fly|railway|compose`) and gate secret leaks:
  ```bash
  npx @fastagent-sh/fastagent deploy check --json
  ```
