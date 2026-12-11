---
title: 前端与多智能体协议
description: "通过零 Node 依赖的无状态协议适配器直连 React useChat()（UIMessageStream v1）、CopilotKit / AG-UI 1.0（含 HITL 中断恢复）以及 A2A 1.0 多智能体网络。"
status: current
---

# 前端与多智能体协议

[← 文档总览](README.md) · [English](../protocols.md) · **简体中文** · [日本語](../ja/protocols.md)

FastAgent 以唯一的 [Agent API](agent-api.md) 作为持久化事实源，并在 `@fastagent-sh/client` 中提供**零 Node.js 依赖的无状态协议适配器**，让你无需维护第二套会话存储，即可在 Next.js、Hono 或边缘路由中直接对接主流前端组件与多智能体协议。

| 子路径入口 | 标准规范 | 适用场景 |
| --- | --- | --- |
| `@fastagent-sh/client/ui-stream` | Vercel AI SDK `UIMessageStream` v1 | Next.js / Remix / Hono / Cloudflare Workers 中的 `@ai-sdk/react` `useChat()` |
| `@fastagent-sh/client/ag-ui` | **AG-UI 1.0**（`docs.ag-ui.com/spec/1.0`） | CopilotKit、多 Agent HITL 收件箱以及需要原生 HITL 中断与 `resume` 恢复的流式前端 |
| `@fastagent-sh/client/a2a` | **AAIF A2A 1.0**（Agent Card + JSON-RPC 2.0） | 跨团队、跨框架的智能体能力发现与任务协同 |

三个子路径同时支持远程 `connectAgent()`（API 路由 / 边缘代理仅需安装 **`@fastagent-sh/client`**）与进程内 `openAgent()`。

## 选择挂载方式

### 方式 A：API 路由 / 边缘代理（Web 应用推荐）

在 Next.js App Router、Hono 或 Cloudflare Worker 路由中完成终端用户鉴权，通过 `resolveTarget` 映射会话，将 `FASTAGENT_API_KEY` 严格保留在服务端：

```ts
// app/api/chat/route.ts（仅安装 `@fastagent-sh/client`）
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

### 方式 B：独立服务端直挂（`--protocols`）

内部工具或多智能体客户端使用 Bearer API Key 直连时，可在 `fastagent dev` / `fastagent start` 或 `agent.serve()` 上一键开启：

```bash
fastagent start --protocols all
# 或按需开启子集：--protocols ag-ui,a2a（环境变量：FASTAGENT_PROTOCOLS=all）
```

```ts
const service = await agent.serve({
  apiKeys: [process.env.FASTAGENT_API_KEY!],
  protocols: "all", // 或 { uiStream: true, agUi: true, a2a: true }
});
```

自动挂载路由：`POST /v1/ui-stream`、`POST /v1/ag-ui`、`POST /v1/a2a`（均受同一 Bearer Key 保护）以及公开的 `GET /.well-known/agent-card.json`。

## 1. Vercel AI SDK `useChat()`（`@fastagent-sh/client/ui-stream`）

以标准 `UIMessageStream` v1 格式（`x-vercel-ai-ui-message-stream: v1`）流式输出文本增量、推理过程（`thinking`）、工具入参与工具结果：

```tsx
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";

export function CopilotChat() {
  const { messages, sendMessage, status } = useChat({
    transport: new DefaultChatTransport({ api: "/api/chat" }),
  });
  // 直接渲染消息与工具状态
}
```

底层流转换辅助函数：`createUIMessageStreamResponse(events, options)` 与 `toUIMessageStream(events, options)`。

## 2. AG-UI 1.0（`@fastagent-sh/client/ag-ui`）

将 FastAgent 事件流与 [HITL（人类在环）中断](human-in-the-loop.md)映射为严格配对的 **AG-UI 1.0** SSE 事件（`RUN_STARTED`、`TEXT_MESSAGE_*`、`REASONING_*`、`TOOL_CALL_*`、`RUN_FINISHED`、`RUN_ERROR`）：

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

### AG-UI 1.0 下的 HITL 中断与恢复

1. **触发中断：** 当工具命中 `requiresApproval` 或 `api.requestInput()` 时，流以 `outcome.type = "interrupt"` 正常结束：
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
   （当 `reason` 为 `"input"` 时，`responseSchema` 携带完整 JSON Schema 供前端自动渲染表单。）
2. **客户端恢复：** 向同一 AG-UI 端点发送带 `resume` 的 `POST` 请求即可唤醒续跑（当 `resolveTarget` 按 `conversation` 而非 `sessionId` 映射时，需回传 `RUN_FINISHED` 中断事件里的 `metadata.sessionId`）：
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
   拒绝审批传 `"status": "cancelled"`（或 `payload: { action: "deny", reason: "..." }`）；提交结构化输入直接传表单对象作为 `payload`。若宿主通过 [`verifyApproval`](human-in-the-loop.md#5-唤醒前权限与策略二次重检verifyapproval) 校验审批人角色，应通过服务端鉴权路由调用 `agent.messages.resolve({ ..., responder })` 注入真实身份，切勿信任前端请求体自报角色。

## 3. AAIF A2A 1.0（`@fastagent-sh/client/a2a`）

暴露标准 AAIF A2A 1.0 Agent Card（`agentCardFromInfo`）与 JSON-RPC 2.0 端点（`SendMessage`、`SendStreamingMessage`、`GetTask`、`CancelTask`）：

```ts
import { connectAgent } from "@fastagent-sh/client";
import { a2aHandler, agentCardFromInfo } from "@fastagent-sh/client/a2a";

const agent = connectAgent(process.env.AGENT_URL!, {
  apiKey: process.env.AGENT_API_KEY!,
});

export async function GET() {
  const card = agentCardFromInfo(await agent.info(), {
    url: "https://agent.example.com/a2a",
  });
  return Response.json(card);
}

export const POST = a2aHandler(agent);
```

持久化 HITL 挂起会自动映射为 A2A 1.0 任务状态 `"TASK_STATE_INPUT_REQUIRED"`（附带中断元数据），使上游编排 Agent 明确感知需人工介入而不会盲目超时重试。

## 下一步

- 配置 HITL 审批、结构化输入与 `verifyApproval`：[HITL（人类在环）治理](human-in-the-loop.md)
- 了解底层传输契约与可续传 SSE 游标：[Agent API](agent-api.md)
- 在 Next.js、Hono、Express 或 Fastify 中挂载协议适配器：[嵌入指南](embedding.md)
