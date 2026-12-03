---
title: Develop an Agent with FastAgent
description: "Complete executable playbook for coding agents (Claude Code, Codex, Cursor, Pi) and engineers to design, build, unit-test, gate, and ship a production FastAgent."
status: current
---

# Develop an Agent with FastAgent

Executable end-to-end workflow for **coding agents** (Claude Code, Codex, Cursor, Pi) and human engineers. Every step ends with a deterministic, non-interactive CLI check (`exit 0` pass, `exit 1` runtime/check failure, `exit 2` missing flag or human action required).

```text
scope & boundaries → scaffold / adopt → prompts, skills, tools & config → unit test
  → info & build --json → live invoke & interrupt check → deploy check --json
```

## 1. Map responsibilities to files

Never invent framework glue. Reuse an existing agent directory if `fastagent.config.ts`, `AGENTS.md`, or `SYSTEM.md` is already present.

| Concern | File | Rules |
| --- | --- | --- |
| Identity, goal, approval boundaries | `SYSTEM.md` & `AGENTS.md` | Re-read on every turn; never hardcode secrets |
| Reusable domain playbooks | `skills/<name>/SKILL.md` | AAIF frontmatter (`name` matching folder, `description` ≤ 1024 chars); progressive load |
| Slash prompt templates | `prompts/<name>.md` | Expanded when a message starts with `/<name>` |
| Typed in-process tools | `src/tools/<name>.ts` | Default-export `defineTool(...)` (optionally wrapped in `needs([...], fn)`). Put shared helpers in `lib/`, never directly in `src/tools/` |
| External MCP servers | `.mcp.json` or `fastagent.config.ts` | Use `${SECRET_NAME}` placeholders for headers/env; gate mutating tools with `requiresApproval` |
| Runtime settings | `fastagent.config.ts` | Default-export `defineAgent({ model, harness, sandbox, codingTools, codemode, providers, mcpServers, starters })` |

### Choose isolation & tool batching up front

- **Tool-only / embedded SaaS agent:** Set `codingTools: false`.
- **File/shell agent in local or read-only mode:** Set `codingTools: ["read", "bash"]` and `sandbox: "read-only"` (or `"workspace"`).
- **Multi-tenant untrusted code execution:** Offload coding tools to a cloud MicroVM (`sandbox: "e2b"` / `"vercel"` / `"modal"` / `"opensandbox"` / `"cloudflare"`).
- **Data-heavy multi-hop read/filter workflows:** Set `codemode: true` so the model batches parallel non-interactive calls in QuickJS-WASM while keeping `requiresApproval` mutations as top-level calls.

## 2. Scaffold or adopt the directory

```bash
npm create fastagent@latest my-agent -- --no-input
cd my-agent
```

- Adopting an existing folder in place: `npx @fastagent-sh/fastagent init . --no-input` (preserves existing `AGENTS.md`, `SYSTEM.md`, `skills/`, `.mcp.json`, and `src/`).
- Always run CLI commands via `npx @fastagent-sh/fastagent <cmd>` or `pnpm exec fastagent <cmd>` (never `npx fastagent`).
- Add Vitest and Node types for fast in-process tool tests:
  ```bash
  npm install --save-dev vitest @types/node
  ```
- Use `.ts` extensions on relative imports (`../../lib/pricing.ts`) and `import type` for type-only imports (`verbatimModuleSyntax` + erasable TypeScript syntax only: no `enum`, `namespace`, or parameter properties).

## 3. Author configuration, skills, and tools

### `fastagent.config.ts` (including custom OpenAI-compatible gateways & `codemode`)

```ts
import { defineAgent, defineOpenAICompatibleProvider, needs } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-sonnet-4-6",
  codingTools: false,
  codemode: true, // optional: QuickJS-WASM batching/filtering for non-interactive tools
  starters: ["Audit open enterprise renewals"],
  // Optional: custom vLLM / Ollama / LiteLLM gateway (no @earendil-works/pi-ai dependency needed)
  providers: [
    needs(["INTERNAL_GW_KEY"], ({ INTERNAL_GW_KEY }) =>
      defineOpenAICompatibleProvider({
        id: "internal-gw",
        baseUrl: "https://llm.internal.example.com/v1",
        apiKey: INTERNAL_GW_KEY,
        models: [{ id: "qwen-coder-32b", contextWindow: 131072, maxTokens: 8192 }],
      }),
    ),
  ],
});
```

*(For unauthenticated local gateways such as `http://127.0.0.1:11434/v1`, omit `apiKey` and `needs()`.)*

### `src/tools/` (`defineTool`, `needs()`, `requiresApproval`, and `api.requestInput`)

1. **Read-only tool with `needs()` secret declaration** (callable both directly and inside `codemode` scripts):
   ```ts
   // src/tools/lookup-account.ts
   import { defineTool, needs } from "@fastagent-sh/fastagent";

   export default needs(["CRM_API_KEY"], ({ CRM_API_KEY }) =>
     defineTool({
       name: "lookup_account",
       description: "Fetch account ARR and renewal date by account ID.",
       parameters: {
         type: "object",
         properties: { accountId: { type: "string" } },
         required: ["accountId"],
         additionalProperties: false,
       } as const,
       async execute({ accountId }) {
         // Call external API using CRM_API_KEY
         return JSON.stringify({ accountId, arrUsd: 48_000, keyLoaded: CRM_API_KEY.length > 0 });
       },
     }),
   );
   ```

2. **Mutating / interactive tool with `requiresApproval` or `api.requestInput()`** (`api.requestInput` is required on `ToolExecutionApi`—call it directly without `?.`):
   ```ts
   // src/tools/apply-discount.ts
   import { defineTool } from "@fastagent-sh/fastagent";

   export default defineTool({
     name: "apply_discount",
     description: "Apply a renewal discount percentage to an account.",
     parameters: {
       type: "object",
       properties: {
         accountId: { type: "string" },
         percent: { type: "number", minimum: 1, maximum: 50 },
       },
       required: ["accountId", "percent"],
       additionalProperties: false,
     } as const,
     requiresApproval: ({ accountId, percent }) =>
       percent > 15
         ? {
             summary: `Approve ${percent}% discount for ${accountId}`,
             includeArgs: true,
             policy: { ruleId: "renewal-discount", ruleVersion: "v1", requiredRole: "revops" },
           }
         : false,
     async execute({ accountId, percent }, api) {
       if (percent > 30) {
         const note = await api.requestInput({
           prompt: "Provide executive deal-desk justification",
           schema: {
             type: "object",
             properties: { justification: { type: "string" } },
             required: ["justification"],
             additionalProperties: false,
           } as const,
         });
         return `Applied ${percent}% to ${accountId} (${note.justification})`;
       }
       return `Applied ${percent}% to ${accountId}`;
     },
   });
   ```

## 4. Unit-test tools directly (`ToolInvocationApi`)

Colocate `*.test.ts` beside `src/tools/*.ts` (`fastagent build` ignores `*.test.*` / `*.spec.*` automatically). Type test stubs as `ToolInvocationApi`:

```ts
// src/tools/lookup-account.test.ts
import { expect, it } from "vitest";
import type { ToolInvocationApi } from "@fastagent-sh/fastagent";
import lookupFactory from "./lookup-account.ts";

const stubApi: ToolInvocationApi = {
  output: () => {},
  executeTool: async () => ({}),
};

it("builds with declared secret and validates arguments", async () => {
  const tool = lookupFactory.build({ CRM_API_KEY: "test-key" });
  const res = await tool.execute({ accountId: "acc_1" }, stubApi, { sessionId: "ses_test" });
  expect(res.isError).toBeUndefined();
  expect(JSON.parse(res.output?.[0]?.text ?? "{}")).toMatchObject({ accountId: "acc_1", keyLoaded: true });
});
```

## 5. Run deterministic verification gates

Run these commands in order before reporting completion:

```bash
# 1. Inspect resolved tools, skills, MCP servers, codemode, and required secrets (read-only)
npx @fastagent-sh/fastagent info --json

# 2. Run tool unit tests
npx vitest run

# 3. Type-check and emit immutable SemVer package in dist/
npx @fastagent-sh/fastagent build --json

# 4. Check model-provider auth readiness without blocking on a terminal
npx @fastagent-sh/fastagent login anthropic/claude-sonnet-4-6 --check --json
```

- **Never ask the human to paste API keys into chat.** If `info --json` reports `unsetSecrets` or `login --check --json` exits `1` (`not_ready`), instruct the human to set secrets in `.env` or run `npx @fastagent-sh/fastagent login` in their own terminal, then re-run `--check`.
- When credentials are ready, smoke-test live execution (note: if a tool hits `requiresApproval` or `requestInput`, `invoke` exits `2` immediately and prints `{ "type": "unfinished", ... }` in `--json` mode—resolve it with `fastagent interrupt approve|submit`):
  ```bash
  npx @fastagent-sh/fastagent invoke --no-input --json "Look up acc_1"
  ```

## 6. Prepare deployment & leak checks

```bash
# Optional: scaffold Dockerfile / .dockerignore / fly.toml / compose.yml
npx @fastagent-sh/fastagent deploy init docker

# Verify zero .env*, .fastagent/, or .state/ files can leak into the container build context
npx @fastagent-sh/fastagent deploy check --json
```

See [Deploy](deploy.md) for stateless PostgreSQL containers, Fly.io / Railway scale-to-zero, and AWS Bedrock AgentCore, or [Frontend & multi-agent protocols](protocols.md) to expose `useChat()`, `AG-UI 1.0`, and `A2A 1.0`.
