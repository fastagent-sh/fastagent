---
title: Agent API
description: "任意のアプリ、バックエンド、Cron ジョブ、CLI から FastAgent サービスを呼び出す方法: 単発 invoke、セッション、ストリーミング、リモートプロバイダー認証、エラー処理、HTTP ルートを解説。"
status: current
---

# Agent API

[← ドキュメント](README.md) · [English](../agent-api.md) · [简体中文](../zh-CN/agent-api.md) · **日本語**

エージェントを Node / Bun アプリへプロセス内組み込み（`openAgent`）する場合も、HTTP 経由（`connectAgent`）で呼び出す場合も、統合する契約は 1 つだけ、Agent API です。

```ts
import { connectAgent } from "@fastagent-sh/client";

const agent = connectAgent("https://support.example.com", {
  apiKey: process.env.SUPPORT_AGENT_KEY!,
});
// プロセス内組み込みの場合:
// const agent = await openAgent(support, { root: "/var/lib/myapp/support" });

const reply = await agent.invoke(
  { conversation: "order:9231", content: "Where is my shipment?" },
  { wait: 120 },
);
console.log(reply.status, reply.answer?.text);
```

完全な TypeScript 型定義は `@fastagent-sh/client` と `@fastagent-sh/fastagent` に同梱されており、すべてのサーブ済みインスタンスは `GET /v1/openapi.json` で OpenAPI 3.1 ドキュメントを公開します。本ガイドでは適切な呼び出しパターンの選び方と信頼性保証を解説します。

## 呼び出しパターンを選ぶ

| ユースケース | 推奨呼び出し | 理由 |
| --- | --- | --- |
| **Webhook、Cron ジョブ、ゼロスケールホスト、ステートレスバックエンド** | `agent.invoke` / `invokeStream`（`POST /v1/invoke`） | 1 リクエストで呼び出し元指定の `conversation` を作成・再利用し、最大 600 秒待機（またはストリーム）でき、`Idempotency-Key` でリトライ重複を排除。 |
| **トークン・ツール進捗をリアルタイム表示するチャット UI** | `sessions.create` + `messages.stream`（または `sessions.events`） | テキスト・推論差分、ツール開始・進捗、リトライ、永続エントリをストリーミングし、切断後も `after` で漏れなく再接続。 |
| **非同期・バックグラウンドジョブ連携** | `messages.send`（`wait` なし）+ `messages.get(..., { wait })` | 永続化直後に即時返却。`hasEnded(message)` になるまで `messageId` または `idempotencyKey` でポーリング・ロングポーリング。 |
| **デプロイ済みインスタンスをモデルプロバイダーへサインイン** | `connectAuth`（`/v1/auth/*`）または `fastagent login --remote` | 対話 OAuth / API キーログインを実行し、インスタンスの永続ストレージへ認証情報を保存。 |

## 信頼性保証

- **1 回受理、1 回確定。** メッセージは応答前に永続化され、クラッシュや再起動をまたいでも厳密に 1 つの終了状態へ到達します。
- **安全なリトライ。** 同一の `idempotencyKey` で再送しても再実行されず、既存のメッセージが返ります。
- **切断後の復旧が可能。** 応答途中でネットワークが切れても、`messages.get` で結果を取得するか、最後の永続 `entry.id` からイベントストリームを再開できます。
- **全ハーネス共通の契約。** `pi-durable` と `@fastagent-sh/harness-dsh` の双方で完全に同一のセマンティクスが保証されます。

## コアオブジェクト

| オブジェクト | 表すもの |
| --- | --- |
| **Agent** | 1 つの稼働インスタンス（1 つの信頼ドメイン）。`info()` は利用可能なモデル、ツール、コマンド、スターター、サニタイズ済み実行時コンテキスト `layers` の由来（`LayerInfo[]`）を返し、`usage()` は累計利用量を報告。 |
| **Session** | 履歴エントリ、`status`（`idle` / `running` / `awaiting_approval` / `input_required`）、`title`、タイムスタンプ、設定（`model`、`thinkingLevel`、`instructions`、`tools`、`maxSteps`）、アクティブ `contextUsage`、累計 `usage`、ライブ活動（`reply`、`activeTools`、`interrupts`、`queuedMessages`、`compacting`）を持つ永続会話。 |
| **Message** | セッションへの 1 回の送信。`status`、`entryId`、`interrupts`、`answer`、`error`、`idempotencyKey`、呼び出し元 `metadata` を追跡。 |
| **Entry** | イミュータブルな 1 件の履歴レコード：`user`、`assistant`、`tool_result`、`compaction`。フォークされたセッションは分岐点まで元の ID のままエントリを共有。 |

```text
session s1
├─ message m1 "Where is order 9231?"   completed, answer = e4
│    e1 user · e2 assistant (tool call) · e3 tool_result · e4 assistant (answer)
├─ message m2 "And the refund?"        running
└─ message m3 "Thanks"                 queued, behind m2
```

> 会話全体の出来事を観測するには **Session** を購読し、特定リクエストの結果を知るには **Message** を参照します。

## 単発呼び出し `invoke`（`POST /v1/invoke`）

`invoke()` と `invokeStream()` はセッションの検索/作成とメッセージ実行を 1 往復で完結させます。Webhook、外部スケジューラ、ゼロスケールコンテナに最適です。

- **呼び出し元指定の `conversation`：** `conversation: "daily-digest"` や `"slack:C123:456"` を渡します。FastAgent は対応する既存セッションを再利用し、未作成または削除済みの場合はその名前をタイトルにして新規作成します。
- **厳密な `sessionId`：** 既存セッション ID を直接指定します（存在しない場合は `not_found` で拒否）。`conversation` とは排他です。
- **エフェメラル：** 両方省略すると新規セッションを自動作成します。`idempotencyKey` を付けると、リトライ時に重複作成せず同一のエフェメラルセッションとメッセージを返します。
- **セッション設定：** 任意の `session`（`SessionSettings`）を明示指定すると、新規セッション作成時の初期設定または既存セッションの設定更新を行います。
- **長時間待機：** HTTP `POST /v1/invoke` は最大 `600` 秒の `wait`（`LIMITS.invokeWaitSeconds`）または `"stream": true` に対応します。

```ts
const msg = await agent.invoke(
  {
    conversation: "daily-digest",
    content: "/daily-digest",
    whenBusy: "reject",
  },
  { wait: 300 },
);
```

## セッションとメッセージの操作

| 操作 | 用途 |
| --- | --- |
| `info()`, `usage()` | 機能一覧（モデル、ツール、コマンド、スターター）と累計モデル/ツール利用量を取得 |
| `sessions.create({ title?, model?, thinkingLevel?, instructions?, tools?, maxSteps?, forkFrom? })` | セッションを作成、または既存セッションを `forkFrom.entryId` までフォーク |
| `sessions.get`, `sessions.list` | 単一セッション取得、または最新アクティビティ順での一覧取得（`limit`, `after`） |
| `sessions.update` | 今後のターン向けにタイトルや設定を更新。`null` を渡すとデフォルトへ戻す |
| `sessions.delete` | 実行中作業を中断しセッションを完全削除 |
| `sessions.entries` | 履歴をページネーション取得（最新ページから `prev` / `next`） |
| `sessions.events` | リプレイ + ライブスナップショット + リアルタイムイベントをストリーム（[ストリーミングと再接続](#ストリーミングと再接続)） |
| `sessions.cancel` | 実行中・キュー待ちの作業を停止。記録完了後に `{ stopped: string[] }` を返却 |
| `sessions.compact` | 古いコンテキストを圧縮（`instructions?`）し、`compaction` エントリを出力 |
| `sessions.attachment` | エントリ内の画像 `ref` のバイナリデータと `mimeType` をダウンロード |
| `messages.send` | メッセージを受理。即座に返すか、最大 `wait` 秒（または割り込み停止まで）待機 |
| `messages.stream` | メッセージを受理し、`done` までそのイベントをストリーミング |
| `messages.get` | `{ sessionId, messageId }` または `{ sessionId, idempotencyKey }` で取得（任意 `wait`） |
| `messages.resolve` | 一時停止中の `PendingInterrupt` を承認・拒否・構造化入力送信（任意 `responder` と `idempotencyKey`）。`approve` 時は実行前に引数ハッシュ、ポリシーメタデータ、兄弟承認、任意のホスト `verifyApproval` を再検証。 |

`AbortSignal`（`signal`）を渡すとクライアント側の待機やストリームのみを中断し、エージェントの実行自体は止めません（実行停止は `sessions.cancel` のみ）。`wait` は秒数の上限であるため、返却後は必ず `message.status`（または `hasEnded(message)`）を確認してください。

### 送信オプションとメッセージのライフサイクル

- **コンテンツ：** 文字列、または `text` と base64 `image` パートの非空配列を渡します。`info().commands` に一致する `/<name>` で始まるメッセージは該当プロンプトテンプレートや `/skill:<name>` を展開しつつ、`user` エントリには元のテキストを記録します。
- **冪等性：** `idempotencyKey`（1〜256 文字、NUL バイトや孤立サロゲートを含まない正当な UTF-16、セッション内一意）を渡します。省略時は `connectAgent` が自動生成します。呼び出しが `unconfirmed` で reject された場合は同一キーでリトライしてください。
- **呼び出し元メタデータ：** ルーティングや相関用に最大 16 個の文字列ペア（キー 1〜64 文字、値 ≤ 512 文字）を添付できます。`send`・`get`・`done` で返却され、モデルには一切渡されません。
- **ビジー時の挙動（`whenBusy`）：**
  - `"queue"`（デフォルト）：現在実行中の作業の後ろに並ぶ。
  - `"steer"`：実行中ターンの次ステップへ差し込む。
  - `"reject"`：`AgentError("busy")`（`details.reason: "running"`）で拒否。

| ステータス | 終了状態か | `answer` | 意味 |
| --- | --- | --- | --- |
| `queued` | いいえ | — | 受理済み、順番待ち |
| `running` | いいえ | — | 実行中 |
| `awaiting_approval` | いいえ | — | 人間のツール承認待ちで永続一時停止（`message.interrupts`）。`busy()` は `false` |
| `input_required` | いいえ | — | 人間の構造化入力待ちで永続一時停止（`message.interrupts`）。`busy()` は `false` |
| `completed` | はい | 最終 `assistant` エントリ | 正常完了 |
| `incomplete` | はい | 部分 `assistant` エントリ（トークン上限）またはなし（`maxSteps`） | モデル出力トークン上限または `maxSteps` 上限に到達 |
| `failed` | はい | — | 失敗。理由は `message.error` を参照（`missing_model`, `auth_required`, `model_error`, `internal`） |
| `canceled` | はい | — | `sessions.cancel` により停止またはキューから取り消し |

## ストリーミングと再接続

`sessions.events(sessionId, { after, signal })` は再接続時も欠損のない順序付き配信を保証します。

1. **リプレイ：** `after` 以降の永続 `entry` イベント（`after: "start"` で全件、省略時は 0 件）。
2. **スナップショット：** 現在の `Session` を含む 1 件の `state` イベント（実行中の `reply`、`activeTools`、`queuedMessages`、`compacting` を含む）。
3. **ライブ：** スナップショット直後からのリアルタイムイベント。あるメッセージの `done` は必ず次のメッセージの `user` エントリより先に届きます。

| イベント | 運ぶデータ |
| --- | --- |
| `entry` | 永続 `Entry`（`tool_result` にはツールからの任意 `details` を含む） |
| `state` | 現在の `Session` スナップショット（初期スナップショット + タイトル/設定更新） |
| `delta` | ライブテキスト断片（回答は `channel: "text"`、推論は `"thinking"`） |
| `tool_started` | ツール呼び出し（`toolCallId`, `name`, `args`） |
| `tool_progress` | ツール状態行（`text`）と任意の複数行 `output` 末尾 |
| `interrupt_requested` | 永続 `PendingInterrupt`（`id`, `kind`, `toolName`, `summary`、任意の `args` / `inputSchema`） |
| `interrupt_resolved` | 解決レシート（`interruptId`, `messageId`, `outcome: InterruptOutcome`：`status: "approved" \| "denied" \| "submitted" \| "canceled" \| "superseded"`、`resolvedAt`、任意の `resolvedBy` / `reason` / `supersededBy`） |
| `retrying` | バックオフ通知（`attempt`, `maxAttempts`, `delayMs`, `reason`） |
| `compaction_started`, `compaction_failed` | コンパクション契機（`manual` / `threshold` / `overflow`）または失敗 `error` |
| `done` | 終了済み `Message` |
| `stream_error` | ストリーム中断（`error`）。背後のメッセージ実行は継続 |

切断後に再接続する際は、最後に受け取った `entry.id` を `after` に指定して `sessions.events` を開き直します（HTTP では `Last-Event-ID` にも対応）。`delta` はライブ専用のため、ターン途中の接続では `state.session.reply` を描画してから後続の `delta` を追記してください。

`messages.stream` は最初に `message` レシートを送出し、続いてそのメッセージのイベントを `done` まで配信します。

## リモートプロバイダー認証（`/v1/auth/*`）

CLI サーブインスタンス（`fastagent dev` / `start`）および `agent.serve({ apiKeys, remoteAuth: true })` を有効にした組み込みインスタンスは Auth API（`@fastagent-sh/client/auth` の `connectAuth` または `fastagent login --remote`）を公開し、コンテナイメージへ認証情報を焼き込まずに OAuth / API キーモデルプロバイダーへサインインできます。保存された認証情報はインスタンスの永続ストレージで再起動をまたいで保持されます。

| メソッド | HTTP ルート | 用途 |
| --- | --- | --- |
| `auth.providers()` | `GET /v1/auth/providers` | プロバイダー一覧、対応方式（`oauth`, `api_key`）、認証状態を取得 |
| `auth.startLogin({ provider, method? })` | `POST /v1/auth/login` | ログインフローを開始し `AuthFlowState`（`authUrl`, `deviceCode`, `prompt`, `status`）を返却 |
| `auth.getLogin(flowId, { wait? })` | `GET /v1/auth/login/{flowId}?wait` | フロー進行状況を取得・ロングポーリング（`pending`, `awaiting_input`, `completed`, `failed`, `canceled`） |
| `auth.submitInput(flowId, { promptId, value })` | `POST /v1/auth/login/{flowId}/input` | 対話入力（コールバック URL、コード、API キー、選択）を送信 |
| `auth.cancelLogin(flowId)` | `DELETE /v1/auth/login/{flowId}` | 進行中ログインフローをキャンセル（`204`） |
| `auth.logout(provider)` | `DELETE /v1/auth/providers/{provider}` | 保存済み認証情報を削除（`{ removed: boolean }`） |

## エラーハンドリング

拒否された操作は `AgentError`（`{ code, message, retryable, details? }`）で reject され、失敗メッセージも `message.error` に同じ `AgentErrorData` 構造を保持します。

- **リトライ可能コード：** `busy`（`409`/`429`/`503`）と `unavailable`（`503`）は `Retry-After` に従って同一 `idempotencyKey` で安全にリトライできます。
- **結果未確定の書き込み：** `unconfirmed`（`500`）は完全に同一の `idempotencyKey` で再送して安全に整合を取ってください。
- **将来互換性：** 未知のイベント種別やエントリ種別は無視し、未知のセッション状態はビジー扱いとし、終了判定には `hasEnded(message)` を、リトライ分岐には `error.retryable` を使用してください。

> [!TIP]
> 全 12 種の `AgentError` / `SandboxError` コード、HTTP ステータス、復旧アクションの一覧は [エラーコード](errors.md) を参照してください。

## HTTP バインディング

全 API ルートは `/v1` 配下に配置され、`Authorization: Bearer <key>`（`FASTAGENT_API_KEY` または `serve({ apiKeys })` で設定）が必須です。キー未設定時は `GET /health` のみ応答します。CORS は意図的に無効化されています。ブラウザから直接呼ばずバックエンド経由で呼び出してください。

| メソッドとパス | 操作 |
| --- | --- |
| `GET /health` | 公開レディネスプローブ（準備完了時 `200 { "status": "ok" }`、シャットダウン開始後 `503 { "status": "unavailable" }`、認証不要） |
| `GET /v1/agent`, `GET /v1/usage`, `GET /v1/openapi.json` | `info`、`usage`、OpenAPI 3.1 スキーマ |
| `POST /v1/sessions`, `GET /v1/sessions?limit&after` | `sessions.create`（`201`）、`sessions.list` |
| `GET`, `PATCH`, `DELETE /v1/sessions/{sessionId}` | `sessions.get`、`sessions.update`、`sessions.delete`（`204`） |
| `GET /v1/sessions/{sessionId}/entries?after&before&limit` | `sessions.entries` |
| `GET /v1/sessions/{sessionId}/events?after` | `sessions.events`（SSE、`Last-Event-ID` 対応） |
| `POST /v1/sessions/{sessionId}/cancel`, `/compact` | `sessions.cancel`、`sessions.compact`（`202`） |
| `GET /v1/sessions/{sessionId}/attachments/{ref}` | `sessions.attachment` |
| `POST /v1/sessions/{sessionId}/messages` | `messages.send`、`"stream": true` で `messages.stream` |
| `GET /v1/sessions/{sessionId}/messages/{messageId}?wait` | ID 指定の `messages.get` |
| `GET /v1/sessions/{sessionId}/messages/by-key/{idempotencyKey}?wait` | キー指定の `messages.get` |
| `POST /v1/sessions/{sessionId}/interrupts/{interruptId}/resolve` | `messages.resolve`（`approve` / `deny` / `submit`、任意 `wait`、`Idempotency-Key`） |
| `POST /v1/invoke` | `invoke`（最大 600 秒 `wait`）、`"stream": true` で `invokeStream` |
| `GET /v1/auth/providers`, `DELETE /v1/auth/providers/{provider}` | `auth.providers`、`auth.logout` |
| `POST /v1/auth/login`, `GET /v1/auth/login/{flowId}?wait` | `auth.startLogin`、`auth.getLogin` |
| `POST /v1/auth/login/{flowId}/input`, `DELETE /v1/auth/login/{flowId}` | `auth.submitInput`、`auth.cancelLogin`（`204`） |

`idempotencyKey` はパーセントエンコードした `Idempotency-Key` ヘッダーで送信します。SSE ストリームは `event: <type>`、JSON `data`、永続 `entry` イベント上の `id: <entry.id>`、および少なくとも 15 秒ごとの keepalive コメントを出力します。拒否時は `{ "error": AgentErrorData }` を返します。

`connectAgent(url, { apiKey, fetch })` および `connectAuth(url, { apiKey, fetch })`（`@fastagent-sh/client/auth`）は、カスタムプロキシや署名付きゲートウェイ経由のルーティング向けに任意のカスタム `fetch` 関数を受け付けます。

```bash
# 呼び出し元指定の conversation を使った単発 invoke（Cron、Webhook、ゼロスケール向け）
curl -s https://support.example.com/v1/invoke \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: daily-2026-04-15" \
  -d '{"conversation": "daily-digest", "content": "/daily-digest", "whenBusy": "reject", "wait": 300}'

# 明示的なセッションへ送信
SEND=$(uuidgen)
curl -s https://support.example.com/v1/sessions/$SESSION/messages \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: $SEND" \
  -d '{"content": "Where is order 9231?", "wait": 60}'
```

## セキュリティ

- **1 インスタンス = 1 信頼ドメイン。** API キーはそのインスタンス上の全セッションおよび認証エンドポイントへのフルアクセスを付与します。
- **エンドユーザーの分離。** コーディングツールを有効にする場合は互いにデータへアクセスさせないユーザーごとに別インスタンスを割り当てるか、コーディングツールを無効化（`codingTools: false`）してカスタムツールが共有ストレージへ触れないようにし、バックエンドですべてのセッション ID の所有権を認可してください。
- **キーは HTTPS 経由でサーバー側に留める。** カンマ区切り値（`FASTAGENT_API_KEY=new,old`）で無停止ローテーションできます。
- **セッション ID は認証情報ではない。** アプリケーション層で必ずセッション ID のユーザー所有権を検証してください。

## 設計上の対象外

メッセージ単位のトークン課金（バッチ・並行ターンでモデル呼び出しを共有するため）、構造化 JSON 回答スキーマ（型付きツールを定義し `tool_result` エントリを参照）、完了時アウトバウンド Webhook（`POST /v1/invoke`、`wait` 付き `messages.get`、または `sessions.events` を使用）、画像以外のバイナリ添付。

## 次のステップ

- 全構造化 `AgentError` コードと復旧アクションは [エラーコード](errors.md) を参照してください。
- React `useChat()`、`AG-UI 1.0`、`A2A 1.0` クライアントとの連携は [フロントエンド・マルチエージェントプロトコル](protocols.md) を確認してください。
- Node / Bun バックエンドへのプロセス内組み込みは [組み込みガイド](embedding.md) を参照してください。
