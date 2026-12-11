---
title: エラーコード
description: "本番連携向けに FastAgent の全 AgentError コード、HTTP ステータス、リトライ可否、推奨クライアント復旧アクションをまとめるリファレンス。"
status: current
---

# エラーコード

[← ドキュメント](README.md) · [English](../errors.md) · [简体中文](../zh-CN/errors.md) · **日本語**

拒否された操作は `{ code, message, retryable, details? }` を持つ `AgentError` で reject されます。失敗したメッセージターンも `message.error` に同一構造の `AgentErrorData` を記録します。

```ts
import { AgentError } from "@fastagent-sh/client";

try {
  await agent.invoke({ conversation: "order:9231", content: "Status?" }, { wait: 60 });
} catch (error) {
  if (error instanceof AgentError) {
    console.error(error.code, error.retryable, error.details);
    if (error.retryable) {
      // 同一の idempotencyKey で安全にリトライ可能
    }
  }
}
```

## `AgentError` コード一覧

| コード | HTTP | リトライ可 | 発生条件 | 推奨アクション |
| --- | --- | --- | --- | --- |
| `invalid_request` | `400`, `413` | 不可 | JSON 構文不正、`idempotencyKey` 不正、スキーマ違反、またはペイロード過大（`details.reason: "too_large"`） | 呼び出し元のペイロードを修正（そのままリトライしない） |
| `unauthorized` | `401` | 不可 | `FASTAGENT_API_KEY` または AWS SigV4 認証情報の欠落・不正 | Bearer トークンまたは IAM 署名を確認 |
| `not_found` | `404` | 不可 | 未知の `sessionId`、`messageId`、`interruptId`、`forkFrom`、またはストリームカーソル | ID を確認するか新しいセッションを作成 |
| `conflict` | `409` | 不可 | 割り込みが別の `idempotencyKey` で既に解決済みまたはキャンセル済み | 返却された結果を確認し、誰が解決したかを表示 |
| `busy` | `409`, `429`, `503` | 可 | セッションまたはホストがビジー（`details.reason`: `"running"`、`"awaiting_approval"`、`"input_required"`、`"queue_full"`、`"capacity"`） | `Retry-After` に従う、保留中 HITL を解決、または `whenBusy: "queue"` を指定 |
| `missing_model` | `409` | 不可 | 有効なモデルが未設定（理由は `agent.info().unusableDefault` を参照） | `model` を設定するかプロバイダー API キーを供給 |
| `missing_tool` | `409` | 不可 | セッション許可リストにビルド内に存在しないツールが指定されている | `session.tools` を `agent.info().tools` に合わせる |
| `auth_required` | — *（`message.error` 内）* | 不可 | 上流モデルプロバイダーの有効な認証情報がない、または OAuth トークン期限切れ | `fastagent login --remote` または `updateSecrets()` を実行 |
| `model_error` | — *（`message.error` 内）* | 不可 | 上流 LLM API がエラーまたはレート制限超過を返却 | プロバイダー稼働状況、クォータ、フォールバックモデルを確認 |
| `unconfirmed` | `500` | 不可* | クラッシュ・タイムアウトにより書き込み結果が未確定 | **完全に同一の `idempotencyKey`** で再送して安全に整合を取る |
| `unavailable` | `503` | 可 | サービス、ストレージ、またはサンドボックスの一時的な障害 | `Retry-After` に従ってバックオフし、同一の `idempotencyKey` でリトライ |
| `internal` | `500` | 不可 | 予期しない内部ランタイムエラー | `trace_id` を控えてサーバーログを確認 |

> [!TIP]
> 将来互換のため、未知のエラーコードでは必ず `error.retryable` で分岐し、メッセージの終了判定には `@fastagent-sh/client` の `hasEnded(message)` を使用してください。

## サンドボックスエラー（`SandboxError`）

設定済みの `SandboxProvider` が初期化に失敗した場合（例：`openAgent({ secrets })` に `E2B_API_KEY` がない、ローカルに `bwrap` / `sandbox-exec` がない）、FastAgent はサンドボックスなしのホスト実行へフォールバックせず、`SandboxError("unavailable")` でフェイルクローズします。

## 次のステップ

- セットアップやデプロイの具体的な解決手順は [トラブルシューティング](troubleshooting.md) を参照してください。
- 冪等性と再接続保証は [Agent API](agent-api.md) を確認してください。
- 認証情報のライブ復旧は [シークレットとコンテキストレイヤー](secrets.md) を参照してください。
