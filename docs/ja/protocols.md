---
title: フロントエンド・マルチエージェントプロトコル
description: "Edge 対応プロトコルアダプターを使って React useChat()（UIMessageStream v1）、CopilotKit / AG-UI 1.0（HITL 割り込み・再開対応）、A2A 1.0 エージェントメッシュへ接続する。"
status: current
---

# フロントエンド・マルチエージェントプロトコル

[← ドキュメント](README.md) · [English](../protocols.md) · [简体中文](../zh-CN/protocols.md) · **日本語**

FastAgent は唯一の永続的な真実源である [Agent API](agent-api.md) を維持したまま、**ステートレスかつ Edge 対応（Node.js 依存ゼロ）のプロトコルアダプター** を `@fastagent-sh/client` に同梱しています。別のセッションストアを建てたり Edge ルートへランタイム依存を持ち込んだりすることなく、標準 UI キットやマルチエージェントメッシュと接続できます。

| サブパス | 標準仕様 | 適した用途 |
| --- | --- | --- |
| `@fastagent-sh/client/ui-stream` | Vercel AI SDK `UIMessageStream` v1 | Next.js、Remix、Hono、Cloudflare Workers 上の `@ai-sdk/react` `useChat()` |
| `@fastagent-sh/client/ag-ui` | **AG-UI 1.0**（`docs.ag-ui.com/spec/1.0`） | CopilotKit、マルチエージェント HITL 承認インボックス、ファーストクラス HITL `interrupt` & `resume` が必要なカスタム SSE UI |
| `@fastagent-sh/client/a2a` | **AAIF A2A 1.0**（Agent Card + JSON-RPC 2.0） | 組織横断・フレームワーク横断のエージェント発見とタスク委譲 |

各アダプターは、リモートの `connectAgent()` ハンドル（**`@fastagent-sh/client` のみ** をインストールした API ルートや Edge Worker）でも、プロセス内の `openAgent()` ハンドルでも同一に動作します。

## プロトコルのマウント方法を選ぶ

### 方法 A：API ルート / Edge プロキシ（Web アプリ推奨）

Next.js App Router、Hono、または Cloudflare Worker のルートでエンドユーザーを認証し、`resolveTarget` で FastAgent の `conversation` や `sessionId` へマッピングして変換済みストリームを返します。`FASTAGENT_API_KEY` はサーバー側に厳格に留められます。

```ts
// app/api/chat/route.ts（`@fastagent-sh/client` のみをインストール）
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

### 方法 B：スタンドアロンサーバーへ直接マウント（`--protocols`）

社内ツール、エージェント間サービス、Bearer キー認証を行う監視クライアント向けには、`fastagent dev` / `fastagent start` または `agent.serve()` 上へプロトコルアダプターを直接マウントできます。

```bash
fastagent start --protocols all
# または一部のみ: --protocols ag-ui,a2a（環境変数: FASTAGENT_PROTOCOLS=all）
```

```ts
const service = await agent.serve({
  apiKeys: [process.env.FASTAGENT_API_KEY!],
  protocols: "all", // または { uiStream: true, agUi: true, a2a: true }
});
```

マウントされるルート：
- `POST /v1/ui-stream`（Bearer 認証）
- `POST /v1/ag-ui`（Bearer 認証）
- `POST /v1/a2a`（Bearer 認証）
- `GET /.well-known/agent-card.json`（公開 A2A 1.0 ディスカバリドキュメント）

## 1. Vercel AI SDK `useChat()`（`@fastagent-sh/client/ui-stream`）

テキスト差分、推論（`thinking`）パート、ツール呼び出し入力、ツール出力を `UIMessageStream` v1 形式（`x-vercel-ai-ui-message-stream: v1`）でストリーミングします。

```tsx
// クライアントコンポーネント (@ai-sdk/react)
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";

export function CopilotChat() {
  const { messages, sendMessage, status } = useChat({
    transport: new DefaultChatTransport({ api: "/api/chat" }),
  });
  // 通常通りメッセージとツール呼び出しを描画
}
```

カスタムレスポンスを組み立てるための低レベルヘルパー：
- `createUIMessageStreamResponse(events, options)`：`AsyncIterable<MessageStreamEvent>` を Web `Response` へラップします。
- `toUIMessageStream(events, options)`：型付き `UIMessageStreamPart` を順次 yield します。

## 2. AG-UI 1.0（`@fastagent-sh/client/ag-ui`）

FastAgent のストリームと [HITL 割り込み](human-in-the-loop.md) を、対になる `START`/`END` イベントを備えた正規 **AG-UI 1.0** SSE イベント（`RUN_STARTED`、`TEXT_MESSAGE_*`、`REASONING_*`、`TOOL_CALL_*`、`RUN_FINISHED`、`RUN_ERROR`）へ変換します。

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

### AG-UI 1.0 での HITL 割り込みと再開

1. **割り込みの送出：** ツールが `requiresApproval` または `api.requestInput()` に到達すると、`agUiHandler` は開いているメッセージスパンを閉じ、以下のイベントでストリームを正常終了します。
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
   （`"input"` 割り込みでは `responseSchema` に JSON Schema が含まれ、UI 側でフォームを自動生成できます。）
2. **クライアントからの再開：** 同一の AG-UI エンドポイントへ `resume` 付きで次の `POST` を送信します（`resolveTarget` が `sessionId` ではなく `conversation` でマッピングしている場合は、`RUN_FINISHED` 割り込みイベントから受け取った `metadata.sessionId` を転送してください）。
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
   - 承認拒否の場合は `"status": "cancelled"`（または `payload: { action: "deny", reason: "..." }`）を渡します。
   - 構造化入力の場合は `payload: { region: "eu-west-1", canaryPercent: 10 }`（または `{ action: "submit", input: { ... } }`）を渡します。
   - ホスト側で [`verifyApproval`](human-in-the-loop.md#5-承認者権限と再開前再検証の強制verifyapproval) による承認者ロール検証を行う場合は、クライアント JSON ではなくサーバー認証済みの `responder` を渡す専用ルートから `agent.messages.resolve({ ..., responder })` を呼び出してください。

## 3. AAIF A2A 1.0（`@fastagent-sh/client/a2a`）

マルチエージェント相互運用のために AAIF A2A 1.0 Agent Card（`agentCardFromInfo`）と JSON-RPC 2.0 エンドポイント（`SendMessage`、`SendStreamingMessage`、`GetTask`、`CancelTask`）を公開します。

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

// POST /a2a（JSON-RPC 2.0 + SSE ストリーミング）
export const POST = a2aHandler(agent);
```

永続 HITL 一時停止は A2A 1.0 のタスク状態 `"TASK_STATE_INPUT_REQUIRED"`（保留中割り込みのメタデータ付き）へマッピングされるため、上流オーケストレーターエージェントはタイムアウトせず人間の操作待ちであることを把握できます。

## 次のステップ

- HITL 承認・構造化入力・`verifyApproval` の設定は [Human-in-the-Loop（HITL）ガバナンス](human-in-the-loop.md) を参照してください。
- 基盤となる契約と再開可能 SSE カーソルは [Agent API](agent-api.md) を確認してください。
- Next.js / Hono / Express / Fastify への組み込みは [組み込みガイド](embedding.md) を参照してください。
