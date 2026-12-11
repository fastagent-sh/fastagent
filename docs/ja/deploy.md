---
title: デプロイガイド
description: "FastAgent を 3 つの本番トラックでデプロイする: 共有ストレージ付きステートレスコンテナ（Kubernetes / Cloud Run / ECS）、ゼロスケールコンテナ（Fly.io / Railway / Docker）、Amazon Bedrock AgentCore ランタイム。"
status: current
---

# デプロイガイド

[← ドキュメント](README.md) · [English](../deploy.md) · [简体中文](../zh-CN/deploy.md) · **日本語**

同じコンパイル済み FastAgent 成果物を、標準コンテナオーケストレーター、ゼロスケール PaaS、または規制対応 AWS ランタイムへ、同一の [Agent API](agent-api.md) とシークレット漏洩防止 CI ゲートのまま展開できます。

## デプロイトラックを選ぶ

| トラック | 適した用途 | 状態管理とファイルシステム |
| --- | --- | --- |
| **[トラック 1: ステートレス PostgreSQL コンテナ](#トラック-1-ステートレス-postgresql-コンテナkubernetes-cloud-run-ecs)** | Kubernetes、Cloud Run、AWS ECS/Fargate、マルチエージェントフリート | `FASTAGENT_DATABASE_URL` + `FASTAGENT_NAME`。`codingTools: false` または[クラウドサンドボックス](sandboxes.md)利用時は **`/data` ボリューム不要** |
| **[トラック 2: ゼロスケール単一インスタンスコンテナ](#トラック-2-ゼロスケールコンテナflyio-railway-docker-compose)** | バックグラウンド運用、PR レビュー、AI SRE、セルフホスト VPS | Fly.io（`suspend`）、Railway（App Sleeping）、Docker / Compose（`/data` ボリュームまたは PostgreSQL）。`POST /v1/invoke` で起動 |
| **[トラック 3: Amazon Bedrock AgentCore MicroVM](#トラック-3-amazon-bedrock-agentcore-microvm)** | 規制対応エンタープライズワークロード（HIPAA、SOC 2、FedRAMP、IAM SigV4） | `@fastagent-sh/fastagent/agentcore` セッション別 MicroVM + PostgreSQL + `@fastagent-sh/client/agentcore` |

## デプロイ前 CI ゲート（`fastagent deploy check`）

イメージをビルド・プッシュする前に、決定的な読み取り専用チェックで CI をゲートします。

```bash
npx @fastagent-sh/fastagent info --json
npx @fastagent-sh/fastagent build --json
npx @fastagent-sh/fastagent deploy check --json   # .env*、.fastagent/、.state/ が Docker ビルドコンテキストに入る恐れがあれば exit 1
```

---

## トラック 1: ステートレス PostgreSQL コンテナ（Kubernetes / Cloud Run / ECS）

セッションが PostgreSQL（`FASTAGENT_DATABASE_URL`）に保存され、エージェントがローカルコーディングツールを無効化（`codingTools: false`）するか[クラウド `SandboxProvider`](sandboxes.md#3-クラウド-microvm-サンドボックスfastagent-shfastagentsandboxes)（`FASTAGENT_SANDBOX=e2b` / `vercel` / `modal` / `opensandbox` / `cloudflare`）へ委譲している場合、**永続 `/data` ディスクボリュームは一切不要** です。

```bash
fastagent deploy init docker
fastagent deploy check
docker build --pull -t my-agent:1.0.0 .

# PostgreSQL に対して完全ステートレスで起動（ボリュームマウント不要）
docker run -d --name my-agent \
  -e FASTAGENT_DATABASE_URL="postgres://user:pass@pg.internal:5432/agents?sslmode=require" \
  -e FASTAGENT_NAME="billing-agent-prod" \
  -e FASTAGENT_API_KEY="$FASTAGENT_API_KEY" \
  -e ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY" \
  -p 8787:8787 \
  my-agent:1.0.0
```

- **スプリットブレインなしのローリングデプロイ：** Kubernetes や ECS のローリング入れ替え時、新 Pod は旧 Pod がアイドル PostgreSQL リースを協調的に手放す（または実行中ターン完了後に引き継ぐ）まで最大 35 秒待機します。
- **ローカルワークスペースツールには `/data` が必要：** ローカル `codingTools`（`sandbox: "off" | "workspace" | "read-only"` での `read`/`write`/`edit`/`bash`）を有効にする場合は、`FASTAGENT_DATABASE_URL` 設定時でもワークスペースファイル永続化のため `/data` へ永続ボリュームをマウントしてください。

---

## トラック 2: ゼロスケールコンテナ（Fly.io / Railway / Docker / Compose）

`fastagent deploy init <target>` は Node 24 または Bun（`packageManager` とロックファイルから自動検出）向けの編集可能なデプロイ設定（`Dockerfile`、`.dockerignore`、さらに `fly.toml` や `compose.yml`）を一度だけ生成します。生成イメージはビルド時にランタイムをウォームアップするため、ゼロスケールコンテナが追加チューニングなしで約 100 ms・ベースラインメモリ 60 MB 未満で起動します。

### Fly.io（`auto_stop_machines = "suspend"`）

```bash
fastagent deploy init fly
fastagent deploy check
fly launch --copy-config --ha=false --no-deploy
fly secrets set FASTAGENT_API_KEY="$(openssl rand -hex 32)" ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY"
fly deploy --ha=false
```

`fly.toml` は **1 マシン**（`--ha=false`）、`/data` ボリューム、`GET /health` レディネスチェック、`min_machines_running = 0`（`suspend`）を構成します。[HITL 割り込み](human-in-the-loop.md)（`awaiting_approval` / `input_required`）でターンが一時停止している間は HTTP 応答が完了し、`messages.resolve` で再開されるまで Fly が **コンピュート $0** でマシンをサスペンドします。

### Railway と Docker Compose

```bash
# Railway（1 レプリカ、/data ボリューム接続または FASTAGENT_DATABASE_URL 設定、App Sleeping 有効化）
fastagent deploy init railway

# 永続 /data ボリューム付き単一サーバー VPS
fastagent deploy init compose
docker compose up -d --build
```

### Webhook や Cron からゼロスケールサービスを起こす

定期実行や Webhook トリガーは、`Idempotency-Key` と `wait`（最大 `600` 秒）または `"stream": true` を付けた単一の `POST /v1/invoke` リクエストで駆動します。

```bash
curl -s https://my-agent.fly.dev/v1/invoke \
  -H "Authorization: Bearer $FASTAGENT_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: triage-$(date +%F-%H)" \
  -d '{"conversation": "ops-triage", "content": "/triage", "whenBusy": "steer", "wait": 300}'
```

---

## トラック 3: Amazon Bedrock AgentCore MicroVM

`@fastagent-sh/fastagent` や `@fastagent-sh/client` に AWS SDK を抱え込ませることなく、規制対応 AWS 環境（HIPAA、SOC 2、FedRAMP、VPC PrivateLink、IAM SigV4）向けにコンパイル済み FastAgent 成果物をセッション別 **Amazon Bedrock AgentCore** MicroVM へデプロイできます。

### 1. MicroVM サーバーエントリーポイント（`@fastagent-sh/fastagent/agentcore`）

AgentCore は各 `runtimeSessionId` をポート `8080` の専用隔離 MicroVM へルーティングします（`GET /ping` は `agent.busy()` から `Healthy` / `HealthyBusy` を返し、`POST /invocations` で実行）。MicroVM リサイクル後も状態を保持するため Amazon Aurora / RDS PostgreSQL でセッションを永続化します。

```ts
// server.ts（AgentCore コンテナイメージ内）
import { openPostgresDatabase } from "@fastagent-sh/fastagent";
import { serveAgentCore } from "@fastagent-sh/fastagent/agentcore";
import agentDefinition from "./dist/index.js";

const db = openPostgresDatabase({ url: process.env.DATABASE_URL! }, { max: 5 });

await serveAgentCore(agentDefinition, {
  database: db,
  // オプションの非同期シークレットローダー（例: AWS Secrets Manager / SSM Parameter Store）
  values: async () => ({
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY!,
  }),
});
```

*（カスタム HTTP サーバーラッパーが必要な場合は `agentCoreHandler(definition, options)` から `{ fetch, close }` を直接取得できます。）*

### 2. IAM SigV4 呼び出し元（`@fastagent-sh/client/agentcore`）

呼び出し元は `@fastagent-sh/client` と任意のピア依存 `@aws-sdk/client-bedrock-agentcore` をインストールするだけで、完全な Agent API（ストリーミング、`invoke`、HITL `messages.resolve`、`connectAgentCoreAuth` によるリモートプロバイダー OAuth）を実装した標準の `RemoteAgent` を利用できます。

```bash
npm install @fastagent-sh/client @aws-sdk/client-bedrock-agentcore
```

```ts
import { connectAgentCore, connectAgentCoreAuth } from "@fastagent-sh/client/agentcore";

const connection = {
  runtimeArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/my-agent-rt",
  // 33〜256 文字の英数字 / '-' / '_'。各 sessionId が独自の隔離 MicroVM とインスタンスに対応
  sessionId: "tenant-acme-workspace-prod-session-0001",
  qualifier: "prod", // オプション。既定は DEFAULT
};

const agent = connectAgentCore(connection);
const reply = await agent.invoke({ content: "Run compliance check" }, { wait: 120 });

// オプション: その AgentCore インスタンス内のプロバイダー認証情報を管理
const auth = connectAgentCoreAuth(connection);
const providers = await auth.providers();
```

---

## 本番デプロイの運用と認証情報ローテーション

```bash
fastagent remote add prod https://my-agent.example.com --key '$PROD_AGENT_KEY' --default
fastagent info --remote prod
fastagent invoke --remote prod "status check"
fastagent login openai-codex --remote prod
```

`FASTAGENT_API_KEY` を無停止ローテーションするには、`FASTAGENT_API_KEY=new_key,old_key` を設定して呼び出し元を更新した後、`old_key` を削除します。

## 次のステップ

- プライバシー安全な OTLP トレース出力と利用量監視は [オブザーバビリティと OpenTelemetry](observability.md) を参照してください。
- 本番デプロイのリモート操作と認証情報ローテーションは [リモートとクライアント](remotes.md) を確認してください。
- `/data` マウントやコンテナ関連エラーの診断は [トラブルシューティング](troubleshooting.md) を参照してください。
