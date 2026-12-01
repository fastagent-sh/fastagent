# @fastagent-sh/client

Call any HTTP [FastAgent](https://github.com/fastagent-sh/fastagent) service—or manage its remote model-provider logins—from Node, Bun, Deno, or edge workers. Zero Node dependencies; needs only `fetch`.

```bash
npm i @fastagent-sh/client
```

```ts
import { connectAgent } from "@fastagent-sh/client";
import { connectAuth } from "@fastagent-sh/client/auth";

const agent = connectAgent("https://agent.example.com", {
  apiKey: process.env.AGENT_API_KEY!,
});

// Single-call idempotent invoke with a caller-named conversation
const reply = await agent.invoke(
  {
    conversation: "incident:inc-415",
    idempotencyKey: webhookEventId,
    content: "Triage the 503 spike on /api/checkout",
  },
  { wait: 120 },
);
console.log(reply.status, reply.answer?.text);

// Or inspect / manage model-provider auth on the deployed instance
const auth = connectAuth("https://agent.example.com", {
  apiKey: process.env.AGENT_API_KEY!,
});
const providers = await auth.providers();
```

Also exports stateless zero-Node-dep protocol projections:

- `@fastagent-sh/client/ui-stream` — Vercel AI SDK `UIMessageStream` v1 (`uiMessageStreamHandler`, `createUIMessageStreamResponse`, `toUIMessageStream`) for `@ai-sdk/react` `useChat()`
- `@fastagent-sh/client/ag-ui` — AG-UI 1.0 SSE (`agUiHandler`, `createAgUiResponse`, `toAgUiEvents`)
- `@fastagent-sh/client/a2a` — AAIF A2A 1.0 Agent Card & JSON-RPC 2.0 (`a2aHandler`, `agentCardFromInfo`, `messageToA2aTask`)
- `@fastagent-sh/client/agentcore` — Amazon Bedrock AgentCore SigV4 client (`connectAgentCore`, `connectAgentCoreAuth`; optional `@aws-sdk/client-bedrock-agentcore` peer dependency)

Plus the remote Auth API (`/auth`), Agent API schemas (`/agent-api`), HTTP contract (`/http/contract`), and stream helpers (`/stream`).

See [Agent API](https://github.com/fastagent-sh/fastagent/blob/main/docs/agent-api.md) and [Remotes & clients](https://github.com/fastagent-sh/fastagent/blob/main/docs/remotes.md).
