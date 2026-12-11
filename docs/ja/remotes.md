---
title: リモートとクライアント
description: "remotes.json に名前付き HTTP デプロイ先を登録し、CLI からリモート確認・呼び出し・承認・認証を行い、@fastagent-sh/client で HTTP または AWS AgentCore SigV4 接続する。"
status: current
---

# リモートとクライアント

[← ドキュメント](README.md) · [English](../remotes.md) · [简体中文](../zh-CN/remotes.md) · **日本語**

`~/.config/fastagent/remotes.json` を使って本番稼働中の FastAgent デプロイを端末から直接操作でき、Node、Bun、Deno、Web API ルート、Edge Worker からは Node.js 非依存の `@fastagent-sh/client` で呼び出せます。

## 1. 名前付きデプロイ先の登録（`fastagent remote`）

`fastagent remote` は `~/.config/fastagent/remotes.json` のエンドポイントを管理します（`FASTAGENT_REMOTES_PATH` または `$XDG_CONFIG_HOME/fastagent/remotes.json` で上書き可能）。

```bash
# 生のキーをディスクに書かないよう $ENV_VAR 参照を推奨
fastagent remote add prod https://agent.example.com --key '$PROD_AGENT_KEY' --default

fastagent remote list
fastagent remote list --json
fastagent remote default prod
fastagent remote remove prod
```

## 2. リモートの検査・呼び出し・割り込み解決

すべての運用 CLI コマンドは `--remote <name>` または `--url <url>`（`FASTAGENT_API_KEY` または `--key`）を受け付けます。

```bash
# リモートの AgentInfo（モデル、ツール、コマンド、サニタイズ済みレイヤー）を確認
fastagent info --remote prod
fastagent info --remote prod --json

# メッセージ送信、または呼び出し元指定の会話キーを再利用
fastagent invoke --remote prod --conversation daily-brief "/daily-brief"

# 一時停止中の HITL 承認・入力要求を一覧確認して解決
fastagent interrupt list --remote prod
fastagent interrupt approve int_01J... --session ses_... --remote prod

# セッション一覧、または認証情報を含まない SessionSnapshot JSON のエクスポート
fastagent session list --remote prod
fastagent session export ses_... --remote prod -o snapshot.json
```

### リモートでのモデルプロバイダー認証

コンテナイメージにプロバイダートークンを焼き込まずに、デプロイ済みインスタンスを OAuth または API キー方式のモデルプロバイダーへサインインできます（認証情報は `credentials.sqlite` または PostgreSQL の `fastagent_credentials` に永続化され、`FASTAGENT_CREDENTIALS_KEY` 設定時は `AES-256-GCM` で暗号化されます）。

```bash
fastagent login openai-codex --remote prod
fastagent login openai/gpt-5.5 --check --remote prod --json   # exit 0: 準備完了, 1: not_ready, 2: 不正
fastagent logout openai-codex --remote prod
```

2 つの認証レイヤーは明確に分けて管理してください。
- **`FASTAGENT_API_KEY`** は **呼び出し元から FastAgent インスタンスへの認証** です。
- **`fastagent login --remote`** は **FastAgent インスタンスから上流モデルプロバイダーへの認証** です。

## 3. コードから接続（`@fastagent-sh/client`）

リモート呼び出し元には **`@fastagent-sh/client` のみ** をインストールしてください（依存は `effect` のみで、Node.js やクラウドベンダー SDK への依存はありません）。

```ts
import { connectAgent } from "@fastagent-sh/client";
import { connectAuth } from "@fastagent-sh/client/auth";

const agent = connectAgent("https://agent.example.com", {
  apiKey: process.env.PROD_AGENT_KEY!,
});

const msg = await agent.invoke(
  { conversation: "customer:42", content: "Check my latest invoice" },
  { wait: 120 },
);

const auth = connectAuth("https://agent.example.com", {
  apiKey: process.env.PROD_AGENT_KEY!,
});
const providers = await auth.providers();
```

- **フロントエンド・マルチエージェントプロトコルアダプター：** `@fastagent-sh/client/{ui-stream,ag-ui,a2a}` を使って `agent` を `@ai-sdk/react` `useChat()`、`AG-UI 1.0`、`A2A 1.0` へ公開できます（[フロントエンド・マルチエージェントプロトコル](protocols.md)）。
- **AWS Bedrock AgentCore（IAM SigV4）：** `@fastagent-sh/client/agentcore` の `connectAgentCore` と `connectAgentCoreAuth` を使ってセッション別 AgentCore MicroVM を呼び出せます（[デプロイガイド — トラック 3](deploy.md#トラック-3-amazon-bedrock-agentcore-microvm)）。

## 次のステップ

- 全 HTTP ルート・ストリームフレーム・認証エンドポイントは [Agent API](agent-api.md) を参照してください。
- ステートレスコンテナ、Fly.io / Railway、AWS AgentCore への展開は [デプロイガイド](deploy.md) を確認してください。
- `unauthorized` と `auth_required` の対処は [エラーコード](errors.md) および [トラブルシューティング](troubleshooting.md) を参照してください。
