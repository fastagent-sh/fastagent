---
title: Human-in-the-Loop（HITL）ガバナンス
description: "HITL 承認や構造化入力のためにコンピュート $0 でエージェントターンを永続的に一時停止し、再開前に権限と引数を再検証して CLI・Agent API・AG-UI 1.0 から続行する。"
status: current
---

# Human-in-the-Loop（HITL）ガバナンス

[← ドキュメント](README.md) · [English](../human-in-the-loop.md) · [简体中文](../zh-CN/human-in-the-loop.md) · **日本語**

本番エージェントは読み取り専用の分析から、返金実行・PR マージ・CRM 更新・インフラ変更といった実世界の操作へと踏み込みます。FastAgent は Human-in-the-Loop（HITL / ヒューマンインザループ）ガバナンスを共通サービング層へ直接組み込んでいるため、**どのランタイムハーネス（`pi-durable`、`dsh`）でも同一の承認・構造化入力一時停止が強制されます**。

ターンが人間の判断を待っている間：
- 保留中の全割り込みは、応答返却前に永続ストレージ（SQLite または PostgreSQL）へコミットされます。
- **`agent.busy()` は `false` を返す** ため、ゼロスケールホスト（Fly.io、Railway、Cloud Run、AWS AgentCore）は数時間・数日後に人間が応答するまで **コンピュート $0** でクリーンに休止できます。
- 再開時、FastAgent はツールコードを 1 行でも実行する前に、正規化済み引数、承認ポリシーメタデータ、並列ラウンド内の兄弟承認、および任意のホスト承認者権限（`verifyApproval`）を再検証します。

## 1. 変更系ツールを承認ゲートで保護（`requiresApproval`）

`defineTool` に `requiresApproval` を設定すると、`execute()` 実行前に一時停止します。

```ts
// src/tools/issue-refund.ts
import { defineTool } from "@fastagent-sh/fastagent";

export default defineTool({
  name: "issue_refund",
  description: "Refund a customer charge.",
  parameters: {
    type: "object",
    properties: {
      chargeId: { type: "string" },
      amountCents: { type: "integer", minimum: 1 },
    },
    required: ["chargeId", "amountCents"],
    additionalProperties: false,
  } as const,
  // 条件付き・ポリシーメタデータ付きの承認ルール:
  requiresApproval: ({ chargeId, amountCents }) => {
    if (amountCents <= 2_000) return false; // $20 以下は自動承認
    return {
      summary: `Approve $${(amountCents / 100).toFixed(2)} refund for ${chargeId}`,
      includeArgs: true, // レビュー UI 向けに検証済み引数を PendingInterrupt.args へ公開
      policy: {
        ruleId: "high-value-refund",
        ruleVersion: "2026-q4",
        requiredRole: "billing-lead",
      },
    };
  },
  async execute({ chargeId, amountCents }) {
    return `Refunded ${amountCents} cents on ${chargeId}`;
  },
});
```

`requiresApproval` には以下を指定できます。
- `true` または `false`
- サマリー `string`
- `{ summary?, includeArgs?, policy?: { ruleId?, ruleVersion?, requiredRole? } }`
- スキーマ検証後に評価される同期または `async` 関数 `(parsedArgs) => ToolApprovalDecision`

### MCP サーバーのツールをゲートする

ラッパーコードを書かずに [MCP サーバー](mcp.md) 全体または特定の変更系ツールへ承認ゲートを設定できます。

```ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-opus-5-5",
  mcpServers: {
    github: {
      type: "http",
      url: "https://mcp.github.example.com/mcp",
      headers: { Authorization: "Bearer ${GITHUB_MCP_TOKEN}" },
      requiresApproval: ["merge_pull_request", "delete_branch"], // 全ツールなら `true`
    },
  },
});
```

## 2. 人間から構造化入力を受け取る（`api.requestInput`）

ツール実行中にオペレーターから構造化パラメータ、OTP、デプロイ先選択を受け取りたい場合は、`defineTool` 内で `await api.requestInput({ prompt, schema })` を呼び出します（`requestInput` は `ToolExecutionApi` の必須メソッドです）。

```ts
// src/tools/select-region.ts
import { defineTool } from "@fastagent-sh/fastagent";

export default defineTool({
  name: "deploy_release",
  description: "Deploy a verified build after asking the operator for a target region.",
  parameters: {
    type: "object",
    properties: { version: { type: "string" } },
    required: ["version"],
  } as const,
  async execute({ version }, api) {
    const choice = await api.requestInput({
      prompt: `Select deployment region for ${version}`,
      schema: {
        type: "object",
        properties: {
          region: { type: "string", enum: ["us-east-1", "eu-west-1", "ap-northeast-1"] },
          canaryPercent: { type: "integer", minimum: 1, maximum: 100 },
        },
        required: ["region", "canaryPercent"],
        additionalProperties: false,
      } as const,
    });
    return `Deployed ${version} to ${choice.region} (${choice.canaryPercent}% canary)`;
  },
});
```

`schema` は JSON Schema（`as const` による型推論）または Standard JSON Schema v1（Zod v4、Valibot、ArkType、Effect Schema）を受け付けます。送信された入力は `messages.resolve` が受理する前に `schema` で検証され、不正な入力は割り込みを保留状態のまま保ちつつ `AgentError("invalid_request")`（`400`）で拒否されます。

## 3. `codemode` 並列読み取りとトップレベル HITL ゲートの併用

[`codemode`](tools.md#1-ターンツールバッチ実行codemode) が有効な場合、FastAgent は厳格な読み書き分離を強制します。
- 非対話の読み取り・参照ツールはサンドボックス化された `codemode` ランタイム内で実行されます（1 ターン内での `Promise.all` ファンアウトとローカル JSON フィルタリング）。
- `requiresApproval` または `api.requestInput()` を持つツールは `<codemode>` のインライン宣言から自動除外され、スクリプト内から呼ばれた場合もフェイルクローズします。これにより、変更系ツールは必ず `awaiting_approval`（待機 `$0`）と `verifyApproval` が効くトップレベルツール呼び出しとして実行されます。

## 4. 呼び出し元・CLI・AG-UI 1.0 から割り込みを解決する

ターンが一時停止すると、`session.status` と `message.status` が `"awaiting_approval"` または `"input_required"` になり、`message.interrupts`（および `session.interrupts` とライブ `interrupt_requested` イベント）にすべての `PendingInterrupt` が列挙されます。

### プログラムから（`openAgent` または `@fastagent-sh/client`）

```ts
const msg = await agent.invoke(
  { conversation: "refund:ch_991", content: "Refund $75 on charge ch_991" },
  { wait: 60 },
);

if (msg.status === "awaiting_approval") {
  for (const interrupt of msg.interrupts ?? []) {
    const resumed = await agent.messages.resolve(
      {
        sessionId: msg.sessionId,
        interruptId: interrupt.id,
        resolution: { action: "approve" }, // 拒否なら { action: "deny", reason: "Duplicate request" }
        responder: "user:alice",
        idempotencyKey: `approve-${interrupt.id}`,
      },
      { wait: 120 },
    );
    console.log(resumed.status, resumed.answer?.text);
  }
}
```

`"input"` 割り込み（`msg.status === "input_required"`）では `resolution: { action: "submit", input: { region: "eu-west-1", canaryPercent: 10 } }` を渡します。複数のツールが同時に一時停止した並列ラウンドでは、他が未解決のまま 1 件を解決すると引き続き一時停止中の `Message` が即座に返り、最後の保留中割り込みを解決した時点でターンが再開されます。

### 非ブロッキング CLI（`fastagent invoke` と `fastagent interrupt`）

`fastagent invoke` はローカル、`fastagent dev` 経由、`--remote` / `--url` のいずれでも端末入力待ちで停止しません。割り込みに到達すると即座に `exit 2` で終了し、正確な再開コマンドを `stderr` へ出力します（`--json` 指定時は `{ "type": "unfinished", ... }`）。

```bash
# 1. ローカルまたは保存済みリモートの保留中割り込みを確認
fastagent interrupt list --remote prod
fastagent interrupt list --remote prod --json

# 2. 承認・拒否・構造化 JSON 入力を送信
fastagent interrupt approve int_01J... --session <sessionId> --remote prod
fastagent interrupt deny int_01J... --session <sessionId> --reason "Freeze window" --remote prod
fastagent interrupt submit int_01J... --session <sessionId> --data '{"region":"eu-west-1","canaryPercent":10}' --remote prod
```

### フロントエンド UI（`AG-UI 1.0`）

[`@fastagent-sh/client/ag-ui`](protocols.md#2-ag-ui-10fastagent-shclientag-ui) は `PendingInterrupt` を正規の AG-UI 1.0 `RUN_FINISHED`（`outcome: { type: "interrupt", interrupts }`）へ直接マッピングし、カスタム接着コードなしで `AgUiRunInput.resume` から再開できます。

## 5. 承認者権限と再開前再検証の強制（`verifyApproval`）

エージェントが承認を要求した時点と人間が「承認」をクリックする時点の間で、権限やポリシーが変わることがあります（オペレーターのロール剥奪、ポリシー版数更新など）。FastAgent はすべての `approve` 解決時に以下を自動再検証します。

1. 現在のツールスキーマと `requiresApproval` ポリシーに対する **正規化済み引数ハッシュとサマリー**。
2. **ポリシーメタデータ**（`ruleId`、`ruleVersion`、`requiredRole`）。
3. 同一並列ツールラウンド内の **先に承認された兄弟割り込みすべて**（最後の兄弟が承認される前に先行承認者のロールが剥奪される TOCTOU 問題を防止）。
4. [`openAgent()`](embedding.md#1-エージェントを開く) に渡したホスト側の **`verifyApproval` コールバック**：

```ts
const agent = await openAgent(definition, {
  root: "/var/lib/myapp/agent",
  secrets: { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY! },
  verifyApproval: async ({ responder, policy, interrupt, normalizedArgs }) => {
    if (!responder) {
      return { ok: false, reason: "Approver identity is required", mode: "reject" };
    }
    const roles = await iam.getRoles(responder);
    if (policy?.requiredRole && !roles.has(policy.requiredRole)) {
      // "reject" は割り込みを消費せず AgentError("unauthorized") (HTTP 401) で messages.resolve を失敗させる
      return { ok: false, reason: `${responder} lacks role ${policy.requiredRole}`, mode: "reject" };
    }
    if (await freezeWindow.isActive()) {
      // デフォルト ("supersede") は古い割り込みを status: "superseded" として失効させ、新しい承認要求を生成
      return { ok: false, reason: "Deploy freeze became active; re-approval required" };
    }
    return { ok: true };
  },
});
```

### チームでの同時承認（冪等・先勝ち）

2 人のオペレーターが同一の割り込みに対して同時に「承認」（または「承認」と「拒否」）をクリックした場合：
- **同一の `idempotencyKey`** でのリトライは確定済み結果をそのまま返します。
- **別の `idempotencyKey`** による後続呼び出しには `AgentError("conflict")`（HTTP `409`）が返り、`details.outcome` に勝者の `InterruptOutcome`（`status`、`resolvedBy`、`resolvedAt`、`reason`）が含まれるため、チーム UI で *「user:alice により承認済み」* と即座に表示できます。

## 次のステップ

- フロントエンド UI への HITL 割り込み・再開の組み込みは [フロントエンド・マルチエージェントプロトコル](protocols.md) を参照してください。
- 独自認証・RBAC と連携した `verifyApproval` 実装は [組み込みガイド](embedding.md) を確認してください。
- 承認待ち中の `$0` スリープ運用は [デプロイガイド](deploy.md) と [ベンチマークとコストモデル](benchmarks.md) を参照してください。
