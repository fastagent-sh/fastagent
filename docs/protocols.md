---
title: Frontend & Multi-Agent Protocols
description: "Connect React useChat() (UIMessageStream v1), CopilotKit / AG-UI 1.0 (with HITL resume), and A2A 1.0 agent meshes via edge-ready client adapters."
status: current
---

# Frontend & Multi-Agent Protocols

[← Docs](README.md) · **English** · [简体中文](zh-CN/protocols.md) · [日本語](ja/protocols.md)

FastAgent keeps one durable source of truth — the [Agent API](agent-api.md) — and ships **stateless, edge-ready protocol adapters (zero Node.js dependencies)** in `@fastagent-sh/client` so you can connect standard UI kits and multi-agent meshes without running a second session store or pulling runtime dependencies into edge routes.

| Subpath | Standard | Best for |
| --- | --- | --- |
| `@fastagent-sh/client/ui-stream` | Vercel AI SDK `UIMessageStream` v1 | `@ai-sdk/react` `useChat()` in Next.js, Remix, Hono, or Cloudflare Workers |
| `@fastagent-sh/client/ag-ui` | **AG-UI 1.0** (`docs.ag-ui.com/spec/1.0`) | CopilotKit, multi-agent HITL inboxes, and custom SSE UIs needing first-class HITL `interrupt` & `resume` |
| `@fastagent-sh/client/a2a` | **AAIF A2A 1.0** (Agent Card + JSON-RPC 2.0) | Cross-organization / cross-framework agent discovery and task delegation |

Every adapter works identically over a remote `connectAgent()` handle (API route or Edge Worker installing **only `@fastagent-sh/client`**) or an in-process `openAgent()` handle.

## Choose how to mount protocols

### Option A: API route / Edge proxy (recommended for web apps)

Your Next.js App Router, Hono, or Cloudflare Worker route authenticates the end user, maps them to a FastAgent `conversation` or `sessionId` via `resolveTarget`, and streams the adapted response — keeping `FASTAGENT_API_KEY` strictly server-side:

```ts
// app/api/chat/route.ts (installs ONLY `@fastagent-sh/client`)
import { connectAgent } from "@fastagent-sh/client";
import { uiMessageStreamHandler } from "@fastagent-sh/client/ui-stream";

const agent = connectAgent(process.env.AGENT_URL!, {
  apiKey: process.env.AGENT_API_KEY!,
});

export const POST = uiMessageStreamHandler(agent, {
  resolveTarget: async (req) => {
    const user = await authenticateUser(req);
    return { conversation: `user:${user.id}:default` };
  },
});
```

### Option B: Direct standalone server (`--protocols`)

For internal tools, agent-to-agent services, or multi-agent supervision clients authenticating with Bearer keys, mount all protocol adapters directly on `fastagent dev` / `fastagent start` or `agent.serve()`:

```bash
fastagent start --protocols all
# or subset: --protocols ag-ui,a2a  (env: FASTAGENT_PROTOCOLS=all)
```

```ts
const service = await agent.serve({
  apiKeys: [process.env.FASTAGENT_API_KEY!],
  protocols: "all", // or { uiStream: true, agUi: true, a2a: true }
});
```

Mounted routes:
- `POST /v1/ui-stream` (Bearer auth)
- `POST /v1/ag-ui` (Bearer auth)
- `POST /v1/a2a` (Bearer auth)
- `GET /.well-known/agent-card.json` (public A2A 1.0 discovery document)

## 1. Vercel AI SDK `useChat()` (`@fastagent-sh/client/ui-stream`)

Streams text deltas, reasoning (`thinking`) parts, tool-call inputs, and tool outputs in `UIMessageStream` v1 format (`x-vercel-ai-ui-message-stream: v1`):

```tsx
// Client component (@ai-sdk/react)
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";

export function CopilotChat() {
  const { messages, sendMessage, status } = useChat({
    transport: new DefaultChatTransport({ api: "/api/chat" }),
  });
  // Render messages & tool invocations normally
}
```

Low-level helpers when building custom responses:
- `createUIMessageStreamResponse(events, options)` — wraps an `AsyncIterable<MessageStreamEvent>` into a Web `Response`.
- `toUIMessageStream(events, options)` — yields typed `UIMessageStreamPart` items.

## 2. AG-UI 1.0 (`@fastagent-sh/client/ag-ui`)

Translates FastAgent's stream and [HITL interrupts](human-in-the-loop.md) onto normative **AG-UI 1.0** SSE events with balanced `START`/`END` triads (`RUN_STARTED`, `TEXT_MESSAGE_*`, `REASONING_*`, `TOOL_CALL_*`, `RUN_FINISHED`, `RUN_ERROR`):

```ts
import { connectAgent } from "@fastagent-sh/client";
import { agUiHandler } from "@fastagent-sh/client/ag-ui";

const agent = connectAgent(process.env.AGENT_URL!, {
  apiKey: process.env.AGENT_API_KEY!,
});

export const POST = agUiHandler(agent, {
  includeReasoning: true,
  resolveTarget: async (_req, input) => ({
    conversation: `thread:${input.threadId}`,
  }),
});
```

### HITL interrupts & resume over AG-UI 1.0

1. **Interrupt emitted:** When a tool hits `requiresApproval` or `api.requestInput()`, `agUiHandler` closes open message spans and finishes the stream cleanly with:
   ```json
   {
     "type": "RUN_FINISHED",
     "threadId": "thread_1",
     "runId": "run_1",
     "outcome": {
       "type": "interrupt",
       "interrupts": [
         {
           "id": "int_01J...",
           "reason": "approval",
           "message": "Approve $75.00 refund for ch_991",
           "toolCallId": "call_1",
           "metadata": { "sessionId": "ses_...", "messageId": "msg_...", "toolName": "issue_refund" }
         }
       ]
     }
   }
   ```
   (For `"input"` interrupts, `responseSchema` carries the JSON Schema so the UI can auto-render a form.)
2. **Client resumes:** Send the next `POST` to the same AG-UI endpoint with `resume` (forwarding `metadata.sessionId` from the `RUN_FINISHED` interrupt event when `resolveTarget` maps by `conversation` rather than `sessionId`):
   ```json
   {
     "threadId": "thread_1",
     "runId": "run_2",
     "messages": [],
     "resume": [
       {
         "interruptId": "int_01J...",
         "status": "resolved",
         "payload": { "action": "approve" },
         "metadata": { "sessionId": "ses_..." }
       }
     ]
   }
   ```
   - For approval denial, pass `"status": "cancelled"` (or `payload: { action: "deny", reason: "..." }`).
   - For structured input, pass `payload: { region: "eu-west-1", canaryPercent: 10 }` (or `{ action: "submit", input: { ... } }`).
   - When your host enforces responder roles via [`verifyApproval`](human-in-the-loop.md#5-enforce-responder-authority-wake-re-verification-verifyapproval), resolve approvals through a server-authenticated `agent.messages.resolve({ ..., responder })` route so `responder` comes from verified server auth rather than client JSON.

## 3. AAIF A2A 1.0 (`@fastagent-sh/client/a2a`)

Exposes an AAIF A2A 1.0 Agent Card (`agentCardFromInfo`) and JSON-RPC 2.0 endpoint (`SendMessage`, `SendStreamingMessage`, `GetTask`, `CancelTask`) for multi-agent interoperability:

```ts
import { connectAgent } from "@fastagent-sh/client";
import { a2aHandler, agentCardFromInfo } from "@fastagent-sh/client/a2a";

const agent = connectAgent(process.env.AGENT_URL!, {
  apiKey: process.env.AGENT_API_KEY!,
});

// GET /.well-known/agent-card.json
export async function GET() {
  const card = agentCardFromInfo(await agent.info(), {
    url: "https://agent.example.com/a2a",
  });
  return Response.json(card);
}

// POST /a2a (JSON-RPC 2.0 + SSE streaming)
export const POST = a2aHandler(agent);
```

Durable HITL pauses map to A2A 1.0 task state `"TASK_STATE_INPUT_REQUIRED"` (carrying pending interrupt metadata), so upstream orchestrator agents know when human action is required rather than timing out.

## Next steps

- Configure HITL approvals, structured input, and `verifyApproval` in [Human-in-the-Loop (HITL) Governance](human-in-the-loop.md).
- Review the underlying wire contract and resumable SSE cursors in [Agent API](agent-api.md).
- Mount protocol adapters inside Next.js, Hono, Express, or Fastify in [Embedding](embedding.md).
