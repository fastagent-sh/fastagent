---
title: トラブルシューティング
description: "セットアップ、pnpm ビルド、ローカル OS・クラウドサンドボックス、HITL 終了コード、MCP ネゴシエーション、リモート認証、コンテナデプロイの解決策。"
status: current
---

# トラブルシューティング

[← ドキュメント](README.md) · [English](../troubleshooting.md) · [简体中文](../zh-CN/troubleshooting.md) · **日本語**

該当する症状やエラーメッセージを以下から参照してください。Issue を起票する際は `npx @fastagent-sh/fastagent info --json` の出力を添付してください。

## セットアップとパッケージマネージャー

### `missing model`

**原因：** デフォルトモデルが未設定かつ対話端末が接続されていません。
**対処：** `fastagent models [search]` でモデルを確認し、`--model provider/modelId` を渡すか、`FASTAGENT_MODEL`、あるいは `fastagent.config.ts` の `model` を設定してください。

### `auth: (none found)`

**原因：** 選択されたモデルプロバイダーに対するローカルまたは環境変数の認証情報がありません。
**対処：** エージェントディレクトリで `fastagent login` を実行するか、`.env` にプロバイダー API キー（`ANTHROPIC_API_KEY`、`OPENAI_API_KEY` など）を設定してください。

### `pnpm` が `Packages awaiting approval: protobufjs` と警告する

**原因：** `pnpm` v10〜12 はデフォルトで推移的依存の postinstall スクリプトをブロックします。`fastagent init` は新規スキャフォールドが成功するよう `--config.strict-dep-builds=false` を自動付与します（`protobufjs` はオプションの postinstall なしでも純粋 JS で動作します）。
**対処：** 無視して問題ありません。ワークスペースの警告を消したい場合は `pnpm approve-builds` を実行してください。

### `src/tools/` のツールが読み込めない

**対処：**
- `package.json` に `"type": "module"` が設定されているか確認してください。
- `src/tools/` 直下には `defineTool(...)` をデフォルトエクスポートするモジュールだけを置き、共通ヘルパーは `lib/` へ移してください。
- 相対インポートには `.ts` 拡張子（`../../lib/helper.ts`）を付け、型のみのインポートには `import type` を使ってください。

## ローカル開発と HITL 一時停止

### `fastagent invoke` が終了コード `2` で終了し `next: fastagent interrupt ...` と表示される

**原因：** ツールが [`requiresApproval` または `api.requestInput()`](human-in-the-loop.md) を発火しました。設計上、`invoke` はローカル、`dev`、`--remote` / `--url` のいずれでも端末入力待ちでブロックしません。
**対処：** 表示された `fastagent interrupt approve|deny|submit ...` コマンドを実行してください（一覧は `fastagent interrupt list` で確認できます）。

### `the storage ... is held by another process`

**原因：** シングルライター安全機構により、同一インスタンスの SQLite ロックまたは PostgreSQL リースを保持できるプロセスは常に 1 つだけです。
**対処：** もう一方の `start` / スタンドアロンプロセスを停止してください。ローカル開発では `fastagent dev` を起動したままにすれば `fastagent invoke` が自動でそこへ転送されます。

## サンドボックスと MCP サーバー

### ローカル OS サンドボックスの起動が拒否される

**原因：** `bash` 有効時に `sandbox: "workspace"` または `"read-only"` を指定した場合、ホスト OS がカーネル隔離を強制できなければ FastAgent はフェイルクローズします（例：`bwrap` 用の user namespace や `landlock-run` がない非特権 Linux コンテナ内、または Windows）。
**対処：** コンテナ内ではコンテナ自身の隔離を使う（デフォルトの `--sandbox off`）か、[クラウド `SandboxProvider`](sandboxes.md)（`--sandbox e2b`、`--sandbox vercel`）へ委譲してください。Linux ホストでは `bubblewrap`（`bwrap`）をインストールしてください。

### クラウド `SandboxProvider` が `requires <SECRET_NAME>` で失敗する

**原因：** `openAgent()` および CLI 実行時、クラウドサンドボックス（`e2b`、`vercel`、`modal`、`opensandbox`、`cloudflare`）はテナント間でホストの `process.env` や `~/.modal.toml` を暗黙読み込みせず、明示指定がないと起動を拒否します。
**対処：** `.env`（CLI）、`openAgent({ secrets })`（テナント別 BYOK）、またはプロバイダー `options`（共有プラットフォームキー）で認証情報を明示的に渡してください。OIDC（`VERCEL_OIDC_TOKEN`）を使う単一テナントの Vercel ホストでは、必要なら `secrets: process.env` を明示指定します。

### `MCP protocol version mismatch between client and server`

**原因：** MCP サーバーとのプロトコルネゴシエーションに失敗しました（例：レガシー HTTP+SSE 専用エンドポイント、固定指定された `protocol: "2026-07-28"` 非対応のサーバー、`server/discover` プローブ中に切断したサーバー）。
**対処：** `protocol: "2026-07-28"` を外してレガシー `initialize` サーバーと自動ネゴシエーションさせるか、サーバー側を Streamable HTTP / stdio（`@modelcontextprotocol/server@^2.4.0`）へアップグレードしてください。

## リモート認証とデプロイ

### `unauthorized` と `auth_required` の違い

- **`unauthorized`（HTTP 401）：** **サーバー側**の `FASTAGENT_API_KEY`（`--key` / `remotes.json`）が欠落または不正、あるいは `verifyApproval` が権限のない HITL `responder` を拒否した場合に返ります。
- **`auth_required`（`message.error` 内）：** FastAgent サーバー自体はリクエストを受理したものの、**上流モデルプロバイダー**に有効な認証情報がありません。ホストへプロバイダーキーを設定するか、`fastagent login <provider> --remote <name>` を実行してください。

### `persistent storage is not mounted at /data`

**原因：** デプロイ済みコンテナ（`FASTAGENT_DEPLOYED=1`）では、SQLite を使う場合 **または** ローカルワークスペースの `codingTools` が有効な場合（`sandbox: "off" | "workspace" | "read-only"`）に `/data` マウントが必須です。
**対処：**
- `/data` に永続ボリュームをマウントする（`-v my-agent-data:/data`）、**または**
- **ステートレス PostgreSQL コンテナ**（ボリュームなしの Kubernetes / Cloud Run / ECS）として動かす場合は、`FASTAGENT_DATABASE_URL` + `FASTAGENT_NAME` を設定し、**かつ** `codingTools: false` にするかリモートクラウド `sandbox`（`FASTAGENT_SANDBOX=e2b` / `vercel` / `modal` / `opensandbox` / `cloudflare`）を設定してください（[デプロイガイド — トラック 1](deploy.md#トラック-1-ステートレス-postgresql-コンテナkubernetes-cloud-run-ecs)）。

## 次のステップ

- 構造化された全 `AgentError` / `SandboxError` コードは [エラーコード](errors.md) を参照してください。
- ログと W3C `traceparent` トレースの確認方法は [オブザーバビリティと OpenTelemetry](observability.md) を参照してください。
- シークレット分離とライブローテーションは [シークレットとコンテキストレイヤー](secrets.md) を確認してください。
