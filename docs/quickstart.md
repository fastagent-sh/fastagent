---
title: Quickstart
description: "Go from zero to a durable, HITL-gated FastAgent service compiled into an npm artifact in five minutes."
status: current
---

# Quickstart

In five minutes you will scaffold an agent, sign in to a model provider, add a typed TypeScript tool with Human-in-the-Loop (HITL) approval, run locally with live reload, and compile a production `dist/` artifact.

**Prerequisite:** Node ≥ 22.22 (Node 24/26 LTS recommended) or Bun ≥ 1.4.4.

> **Calling a deployed agent from a UI or Edge route?** Install **only `npm i @fastagent-sh/client`** (zero Node.js dependencies; never install `@fastagent-sh/fastagent` on callers).

## 1. Scaffold or adopt an agent folder

```bash
npm create fastagent@latest my-agent
# or: pnpm create fastagent@latest my-agent
# or: bun create fastagent my-agent
cd my-agent
```

Already have `AGENTS.md`, `SYSTEM.md`, `skills/`, or `.mcp.json`? Run `npm create fastagent@latest` inside that folder (or `npm create fastagent@latest agents/support` inside a monorepo) to adopt it in place without overwriting your files.

> **CLI tip:** Inside an agent project, run commands via `npx @fastagent-sh/fastagent <cmd>`, `pnpm exec fastagent <cmd>`, or install `npm i -g @fastagent-sh/fastagent` globally (which auto-forwards to each project's local version). Never run `npx fastagent` (an unrelated npm package).

## 2. Configure credentials & default model

Sign in interactively to OpenAI, Anthropic, Gemini, DeepSeek, or other supported providers (or set provider API keys in `.env`, or point at local Ollama / vLLM with [`defineOpenAICompatibleProvider`](configuration.md#custom-models-openai-compatible-gateways) with zero cloud API keys):

```bash
npx @fastagent-sh/fastagent login
```

Set your default `model` in `fastagent.config.ts` (run `npx @fastagent-sh/fastagent models` to browse `provider/modelId` specs):

```ts
// fastagent.config.ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-sonnet-4-6",
  codingTools: false, // set `true` or `["read", "bash"]` when the agent works on files
});
```

Verify your first durable turn:

```bash
npx @fastagent-sh/fastagent invoke "Summarize SYSTEM.md in one sentence"
```

## 3. Add a typed tool with HITL approval

Create `src/tools/send-credit.ts`. Every file in `src/tools/` is discovered automatically—no manual registration needed. `defineTool` works identically across `pi-durable` and `dsh` and accepts JSON Schema (`as const`) or Standard JSON Schema v1 (Zod v4, Valibot, ArkType, Effect Schema):

```ts
// src/tools/send-credit.ts
import { defineTool } from "@fastagent-sh/fastagent";

export default defineTool({
  name: "send_credit",
  description: "Grant promotional account credit in USD to a customer.",
  parameters: {
    type: "object",
    properties: {
      email: { type: "string" },
      usd: { type: "number", minimum: 1 },
    },
    required: ["email", "usd"],
    additionalProperties: false,
  } as const,
  requiresApproval: ({ email, usd }) =>
    usd > 25 ? { summary: `Approve $${usd} credit for ${email}`, includeArgs: true } : false,
  async execute({ email, usd }) {
    return `Credited $${usd} to ${email}`;
  },
});
```

Trigger a credit above `$25`:

```bash
npx @fastagent-sh/fastagent invoke --conversation demo "Grant $50 credit to ada@example.com using send_credit"
```

Because `$50 > $25`, `invoke` pauses the turn durably (`exit 2`, `$0` idle compute) and prints the exact resume command to `stderr`:

```text
[tool] send_credit
[interrupt] send_credit: Approve $50 credit for ada@example.com (int_1692a9c7-...)
[fastagent] paused (awaiting_approval): next: fastagent interrupt approve int_1692a9c7-... --session hWbCjihdLPg.3
```

Approve it to wake the turn and complete execution (prefix with `npx @fastagent-sh/fastagent` if `fastagent` is not installed globally):

```bash
npx @fastagent-sh/fastagent interrupt list
npx @fastagent-sh/fastagent interrupt approve <int_id> --session <ses_id>
# stdout -> Approved and credited $50 to ada@example.com.
```

## 4. Iterate locally with `dev`

```bash
npm run dev
```

`fastagent dev` serves the [Agent API](agent-api.md) locally at `http://127.0.0.1:8787`:
- Edits to `SYSTEM.md`, `AGENTS.md`, `skills/`, `prompts/`, and `.env` apply live with no restart (`.env` updates secrets in place via `updateSecrets()`).
- Edits to `src/`, `fastagent.config.ts`, `.mcp.json`, or `package.json` restart cleanly after active turns finish.
- Set `FASTAGENT_API_KEY` in `.env` (and optional `--protocols all`) to connect `@fastagent-sh/client`, `useChat()`, or `AG-UI 1.0` UIs directly.

## 5. Compile & verify for production

```bash
npm run build                                    # type-checks and builds a standard npm package in dist/
npx @fastagent-sh/fastagent start                # serves compiled dist/ in production posture
```

## Where to go next

- **Let a coding agent build & test your agent:** [Agent development guide](ai-start.md)
- **Configure custom gateways, `codemode`, secrets & `layers`:** [Configuration](configuration.md)
- **Confine shell & file tools in OS or cloud sandboxes:** [Sandboxes & isolation](sandboxes.md)
- **Connect React `useChat()`, `AG-UI 1.0`, or `A2A 1.0`:** [Frontend & multi-agent protocols](protocols.md)
- **Embed in Node/Bun backends or deploy containers / AgentCore:** [Embedding](embedding.md) · [Deploy](deploy.md)
