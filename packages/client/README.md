# @fastagent-sh/client

[![npm version](https://img.shields.io/npm/v/@fastagent-sh/client.svg)](https://www.npmjs.com/package/@fastagent-sh/client)
[![MIT License](https://img.shields.io/npm/l/@fastagent-sh/client.svg)](https://github.com/fastagent-sh/fastagent/blob/main/LICENSE)

Call any HTTP or AWS Bedrock AgentCore [FastAgent](https://github.com/fastagent-sh/fastagent) service — and project it onto `useChat()`, `AG-UI 1.0`, or `A2A 1.0` — from Node, Bun, Deno, browsers, or edge workers. **~57 kB gzipped, zero Node.js dependencies** (depends solely on `effect`; requires only `fetch`).

```bash
npm i @fastagent-sh/client
```

## Connect to a FastAgent deployment

```ts
import { connectAgent } from "@fastagent-sh/client";
import { connectAuth } from "@fastagent-sh/client/auth";

const agent = connectAgent("https://agent.example.com", {
  apiKey: process.env.AGENT_API_KEY!,
});

// Single-call idempotent invoke (wakes scale-to-zero containers, deduplicates retries)
const reply = await agent.invoke(
  {
    conversation: "incident:inc-415",
    idempotencyKey: webhookEventId,
    content: "Triage the 503 spike on /api/checkout",
  },
  { wait: 120 },
);

// Resolve a durable human-in-the-loop approval or input interrupt
if (reply.status === "awaiting_approval" && reply.interrupts?.[0]) {
  await agent.messages.resolve(
    {
      sessionId: reply.sessionId,
      interruptId: reply.interrupts[0].id,
      resolution: { action: "approve" },
      responder: "user:alice",
    },
    { wait: 120 },
  );
}

// Manage remote OAuth / API-key model-provider credentials
const auth = connectAuth("https://agent.example.com", {
  apiKey: process.env.AGENT_API_KEY!,
});
const providers = await auth.providers();
```

## One-line frontend & multi-agent projections (Edge / BFF ready)

```ts
// app/api/chat/route.ts — Next.js App Router, Hono, or Cloudflare Worker
import { connectAgent } from "@fastagent-sh/client";
import { uiMessageStreamHandler } from "@fastagent-sh/client/ui-stream"; // @ai-sdk/react useChat()
// Or: import { agUiHandler } from "@fastagent-sh/client/ag-ui";      // AG-UI 1.0 (HITL interrupt & resume)
// Or: import { a2aHandler } from "@fastagent-sh/client/a2a";         // AAIF A2A 1.0 JSON-RPC + Agent Card

const agent = connectAgent(process.env.AGENT_URL!, {
  apiKey: process.env.AGENT_API_KEY!,
});

export const POST = uiMessageStreamHandler(agent, {
  resolveTarget: async () => ({ conversation: "user:demo:default" }),
});
```

## Subpath exports

- `@fastagent-sh/client/ui-stream` — Stateless Vercel AI SDK `UIMessageStream` v1 (`uiMessageStreamHandler`, `createUIMessageStreamResponse`, `toUIMessageStream`) for `@ai-sdk/react` `useChat()`
- `@fastagent-sh/client/ag-ui` — Stateless AG-UI 1.0 SSE (`agUiHandler`, `createAgUiResponse`, `toAgUiEvents`), including durable HITL `interrupt` outcomes and `resume` inputs
- `@fastagent-sh/client/a2a` — Stateless AAIF A2A 1.0 Agent Card & JSON-RPC 2.0 (`a2aHandler`, `agentCardFromInfo`, `messageToA2aTask`)
- `@fastagent-sh/client/agentcore` — Amazon Bedrock AgentCore IAM SigV4 client (`connectAgentCore`, `connectAgentCoreAuth`; optional `@aws-sdk/client-bedrock-agentcore` peer dependency)
- `@fastagent-sh/client/auth` — Remote model-provider login flows (`connectAuth`)
- `@fastagent-sh/client/agent-api`, `/http/contract`, `/stream` — Effect Schemas, HTTP contract, and stream composition helpers

See [Agent API](https://github.com/fastagent-sh/fastagent/blob/main/docs/agent-api.md), [Frontend & Agent Protocols](https://github.com/fastagent-sh/fastagent/blob/main/docs/protocols.md), and [Remotes & Clients](https://github.com/fastagent-sh/fastagent/blob/main/docs/remotes.md).
