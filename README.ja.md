<p align="center">
  <a href="https://github.com/fastagent-sh/fastagent"><img src="https://raw.githubusercontent.com/fastagent-sh/fastagent/main/assets/hero.png" alt="FastAgent: The open-source runtime for durable agents." width="860"></a>
</p>

<h1 align="center">TypeScript で本番グレードの永続 AI エージェントを構築・配信。</h1>

<p align="center">
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/README.md">English</a> · <a href="https://github.com/fastagent-sh/fastagent/blob/main/README.zh-CN.md">简体中文</a> · <strong>日本語</strong>
</p>

<p align="center">
  <strong>Human-in-the-Loop（HITL）</strong>、<strong>隔離サンドボックス</strong>、<strong>Agent Skills &amp; MCP</strong>、<strong>再開可能なストリーム</strong>を標準搭載。<br>
  既存アプリへの組み込み、HTTP 経由でのセルフホスト、クラウド上でのゼロスケール運用までそのまま対応します。
</p>

<p align="center">
  <a href="https://github.com/fastagent-sh/fastagent/actions/workflows/ci.yml"><img src="https://github.com/fastagent-sh/fastagent/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://www.npmjs.com/package/@fastagent-sh/fastagent"><img src="https://img.shields.io/npm/v/@fastagent-sh/fastagent.svg" alt="npm version"></a>
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/LICENSE"><img src="https://img.shields.io/npm/l/@fastagent-sh/fastagent.svg" alt="MIT License"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/node/v/@fastagent-sh/fastagent.svg" alt="Node version"></a>
  <a href="https://github.com/fastagent-sh/fastagent/stargazers"><img src="https://img.shields.io/github/stars/fastagent-sh/fastagent?style=social" alt="GitHub stars"></a>
  <a href="https://x.com/kid7st"><img src="https://img.shields.io/badge/follow-%40kid7st-000?logo=x" alt="follow @kid7st"></a>
</p>

<p align="center">
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/quickstart.md"><strong>クイックスタート</strong></a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/ai-start.md">Coding-Agent ガイド</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/human-in-the-loop.md">HITL</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/sandboxes.md">サンドボックス</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/protocols.md">AG-UI / A2A</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/embedding.md">組み込み</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/deploy.md">デプロイ</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/README.md">ドキュメント</a>
</p>

<p align="center">
  <img src="https://cdn.jsdelivr.net/gh/fastagent-sh/fastagent@main/assets/demo.svg" alt="Use fastagent invoke --last to reopen the session in a new process and add a rollback plan to release.md." width="860">
</p>

## クイックスタート（5分）

動作環境は **Node ≥ 22.22**（Node 24/26 LTS 推奨）または **Bun ≥ 1.4.4** です。リモート UI や Edge Worker では **`npm i @fastagent-sh/client`** のみで導入できます（約 57 kB gzip、Node.js 依存ゼロ）。

```bash
npm create fastagent@latest my-agent   # または: pnpm create fastagent@latest / bun create fastagent
cd my-agent
npx @fastagent-sh/fastagent login      # 初回サインイン（または .env に API キーを設定 / ローカル Ollama）
npm run dev                            # ライブリロード対応のローカル Agent API サーバー (:8787)
```

**Claude Code、Codex、Cursor、Pi を使って開発する場合**は、以下のプロンプトをそのまま渡すと、コーディングエージェントが構築・テスト・検証まで一貫して実行します。

```text
Read https://raw.githubusercontent.com/fastagent-sh/fastagent/main/docs/ai-start.md and build a FastAgent in this directory.
```

## なぜ FastAgent なのか？

FastAgent は、本番バックエンドやクラウドサービス向けに設計された **サーバーグレードのエージェント基盤** です。シンプルな `SYSTEM.md`、`AGENTS.md`、AAIF `skills/`、`.mcp.json`、型安全な TypeScript ツールだけで、**OpenAI・Anthropic・Gemini・DeepSeek・ローカルモデル**に対応した永続サービスをあらゆる技術スタック・クラウド上で動かせます。

| 本番運用での要件 | FastAgent の解決アプローチ |
| --- | --- |
| **グラフの定型コードなしでツールを定義・拡張** | `SYSTEM.md`、`AGENTS.md`、AAIF `skills/`、`.mcp.json` と型付き `defineTool()` で記述。さらに **`codemode`** により、どの LLM でも読み取り専用ツールを 1 ターン内で安全にバッチ実行・フィルタ可能 |
| **永続ステートと自動ゼロスケール** | 外部化された永続ストレージ（SQLite / PostgreSQL 標準対応）により、シングルライター整合性、`idempotencyKey` による重複排除、クラッシュリカバリ、待機時コンピュート課金 `$0` を実現 |
| **HITL 一時停止とガバナンスを標準搭載** | 影響の大きいツール呼び出しを人間の承認（`requiresApproval`）や構造化入力（`api.requestInput()`）で一時停止。待機中は `$0` でスリープし、再開前に権限を再検証（`verifyApproval`）して安全に続行 |
| **シークレット漏洩ゼロの隔離サンドボックス** | ローカル OS サンドボックス、クラウドサンドボックス、カスタムアダプターを単一の **`SandboxProvider`** 境界に統一。ランタイムシークレット（`needs()`）はサンドボックス内に一切渡されません |
| **あらゆるフロントエンド・バックエンドと接続** | **再開可能な SSE ストリーム（`?after=`）** を備えたオープンな HTTP/SSE **Agent API** に加え、Node.js 非依存で Edge 対応の **`useChat()`**、**`AG-UI 1.0`**（HITL 再開対応）、**`A2A 1.0`** アダプターを提供 |
| **ロックインなしでどこへでもデプロイ** | **プロセス内組み込み**（`openAgent()`）、**HTTP セルフホスト**（Docker / K8s / オンプレミス）、**クラウドでのゼロスケール運用**（Fly.io / Railway / Cloud Run / AWS Bedrock AgentCore）に対応。プライバシー配慮済みの **OpenTelemetry** トレースも標準装備 |

### 高密度スケールと低いクラウドコストを両立

- **エッジ環境でそのまま動作（約 57 kB gzip）：** `@fastagent-sh/client` は Node.js やクラウド SDK への依存がなく、ブラウザや Edge Worker 上で軽量に動きます。
- **高速コールドスタートと高いテナント密度：** コールドスタート約 100 ms、1 テナントあたりメモリ約 0.3 MB。小さなサーバー 1 台と共有 DB プールだけで数百テナントを同時に稼働できます（[ベンチマーク詳細 →](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/benchmarks.md)）。
- **処理時間のみ課金（アイドル時 $0）：** セッション状態がコンピュートプロセスの外の永続ストレージに保存されるため、リクエスト間や HITL 承認待ちの間はランナーを自動でゼロスケールできます。
- **セキュリティとランタイム互換性をテストで保証：** シングルライター分離、`.env*` と子プロセスのシークレット境界、再開前の `verifyApproval` 検証、HITL セーフな `codemode` を、すべての対応ランタイムハーネスに対して自動コンフォーマンステストで検証しています。

## Markdown と TypeScript で書き、どこへでもデプロイ。

```text
my-agent/
├── fastagent.config.ts   # モデル、サンドボックス、codemode、カスタムプロバイダー、MCP サーバー設定
├── SYSTEM.md             # システムプロンプト（ターンごとにホットリロード）
├── AGENTS.md             # 常時適用する運用ルール
├── skills/               # AAIF Agent Skills（skills/<name>/SKILL.md）
└── src/tools/            # 型付きツール（defineTool, requiresApproval, api.requestInput, needs()）
```

```ts
// src/tools/issue-refund.ts
import { defineTool, needs } from "@fastagent-sh/fastagent";

export default needs(["STRIPE_SECRET_KEY"], ({ STRIPE_SECRET_KEY }) =>
  defineTool({
    name: "issue_refund",
    description: "Refund a customer charge in cents.",
    parameters: {
      type: "object",
      properties: { chargeId: { type: "string" }, amountCents: { type: "integer", minimum: 1 } },
      required: ["chargeId", "amountCents"],
      additionalProperties: false,
    } as const,
    requiresApproval: ({ chargeId, amountCents }) =>
      amountCents > 2_500
        ? {
            summary: `Approve $${(amountCents / 100).toFixed(2)} refund on ${chargeId}`,
            includeArgs: true,
            policy: { ruleId: "high-refund", ruleVersion: "v1", requiredRole: "billing-lead" },
          }
        : false,
    async execute({ chargeId, amountCents }) {
      return `Refunded ${amountCents}c on ${chargeId} (key loaded: ${STRIPE_SECRET_KEY.length > 0})`;
    },
  }),
);
```

出荷前に標準 npm パッケージ（`dist/`）としてビルド・安全性チェックを実行します。

```bash
npm exec -- fastagent info --json
npm exec -- fastagent build --json          # tsc を実行し、SHA-256 付き build.json と peerDependencies を dist/ へ出力
npm exec -- fastagent deploy check --json   # .env*、.fastagent/、.state/ の漏洩リスクがあればビルドをブロック
```

<p align="center">
  <img src="https://raw.githubusercontent.com/fastagent-sh/fastagent/main/assets/lifecycle.svg" alt="Build an agent directory into an npm package, then embed it in your app or serve it over HTTP using the same Agent API." width="860">
</p>

## FastAgent の 2 つの導入パターン

### 1. Node / Bun バックエンドへプロセス内組み込み（`openAgent`）

既存の認証基盤、マルチテナント設計、共有データベースプール（PostgreSQL など）をそのまま活かしつつ、シークレットのライブローテーションや実行時コンテキスト `layers` を適用できます。

```ts
import { baseEnv, openAgent, openPostgresDatabase } from "@fastagent-sh/fastagent";
import billingAgent from "@acme/billing-agent"; // `fastagent build` で生成されたパッケージ

const db = openPostgresDatabase({ url: process.env.DATABASE_URL! }, { max: 20 });

const agent = await openAgent(billingAgent, {
  name: "tenant-acme", // codingTools: false またはクラウドサンドボックス利用時はローカルディレクトリ不要
  database: db,
  secrets: { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY!, STRIPE_SECRET_KEY: vault.read("stripe") },
  env: baseEnv(process.env),
  codemode: true, // QuickJS-WASM 内で読み取り専用ツールをバッチ実行・フィルタ
  layers: [{ id: "workspace:acme-vip", instructions: "VIP SLA: escalate refunds > $500." }],
  verifyApproval: ({ responder, policy }) =>
    responder === "user:billing-lead" || !policy?.requiredRole
      ? { ok: true }
      : { ok: false, reason: "Requires billing-lead role", mode: "reject" },
});
```

### 2. ステートレスコンテナ・ゼロスケールサービス・隔離サンドボックスとして稼働

```bash
# 共有 DB ストレージを使うステートレスな Kubernetes / Cloud Run / ECS コンテナ（/data ボリューム不要）
fastagent deploy init docker && fastagent deploy check

# POST /v1/invoke でオンデマンド起動するゼロスケール Fly.io / Railway コンテナ
fastagent deploy init fly

# ローカル OS サンドボックス、または差し替え可能なクラウドサンドボックス（e2b, vercel, modal, opensandbox, cloudflare）
fastagent dev --sandbox read-only
fastagent dev --sandbox e2b
```

厳格な AWS 分離要件（HIPAA / SOC 2 / FedRAMP）が必要な場合は、まったく同じ `dist/` パッケージを `@fastagent-sh/fastagent/agentcore` 経由でセッション単位の **Amazon Bedrock AgentCore** MicroVM 上で稼働させ、`@fastagent-sh/client/agentcore` から IAM SigV4 で呼び出せます（[デプロイガイド — トラック 3](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/deploy.md#トラック-3-amazon-bedrock-agentcore-microvm)）。

### 任意の UI・API ルート・マルチエージェント受信箱へ接続（`@fastagent-sh/client`）

```ts
import { connectAgent } from "@fastagent-sh/client";
import { uiMessageStreamHandler } from "@fastagent-sh/client/ui-stream"; // @ai-sdk/react useChat()
import { agUiHandler } from "@fastagent-sh/client/ag-ui"; // AG-UI 1.0（CopilotKit や承認インボックス、HITL 再開対応）
import { a2aHandler } from "@fastagent-sh/client/a2a"; // AAIF A2A 1.0 JSON-RPC + Agent Card

const agent = connectAgent(process.env.AGENT_URL!, { apiKey: process.env.AGENT_API_KEY! });

// Next.js / Hono / Cloudflare Worker ルートから直接公開（スタンドアロンサーバーでは `--protocols all` も利用可能）
export const POST = agUiHandler(agent);
```

## アーキテクチャ概要

すべての呼び出し元が単一の契約 [Agent API](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/agent-api.md) で通信し、共通サービング層が差し替え可能なランタイムハーネス上で HITL ガバナンス、`codemode`、コンテキスト `layers`、プライバシー配慮済み OpenTelemetry トレース、`SandboxProvider` 分離を一貫して適用します。

```text
Callers (@fastagent-sh/client · openAgent · CLI · ui-stream · AG-UI 1.0 · A2A 1.0 · AgentCore SigV4)
                                           │  Agent API (/v1)
┌──────────────────────────────────────────▼──────────────────────────────────────────┐
│ Shared Serving Layer (@fastagent-sh/fastagent)                                      │
│  Build & Layers · needs() & Live updateSecrets() · HITL (verifyApproval) · codemode │
│  Pluggable SandboxProvider (off | Local OS | Cloud Sandboxes | Custom)              │
└─────────────────────┬─────────────────────────────────────────┬─────────────────────┘
                      │ (lazy)                                  │ (optional, lazy)
          ┌───────────▼───────────┐                 ┌───────────▼───────────┐
          │ pi-durable (default)  │                 │ @fastagent-sh/        │
          │ Single-writer durable │                 │ harness-dsh           │
          │ state (SQLite / PG)   │                 │ Single-writer state   │
          └───────────────────────┘                 └───────────────────────┘
```

## 他ツール・フレームワークとの比較

FastAgent は `@ai-sdk/react` のようなフロントエンド UI ライブラリと競合せず、永続サーバーランタイム層に特化して補完します（[詳細な比較](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/overview.md#他ツールフレームワークとの比較)）。

| 比較検討中の対象 | FastAgent の位置づけ |
| --- | --- |
| **Vercel AI SDK（`ai` / `useChat`）** | **そのまま併用可能。** フロントエンドは `@ai-sdk/react` の `useChat()` を使い、API ルートに `@fastagent-sh/client/ui-stream` を繋ぐだけで、独自に永続層を実装せずとも永続セッション・クラッシュ回復・待機 `$0` の HITL 停止・隔離サンドボックスを得られます。 |
| **ワークフローグラフ系（LangGraph 等）** | **グラフ DSL 不要。** 状態遷移ノードやチェックポインターを手組みする代わりに、プレーンな Markdown（`SYSTEM.md`, `skills/`）と型付き `defineTool()` モジュールで記述できます。 |
| **クローズドなクラウドエージェント基盤** | **オープンで可搬。** 同一のビルド成果物をプロセス内組み込み、自社 Docker / K8s / Fly.io / Railway、または AWS Bedrock AgentCore へそのまま展開でき、モデルも OpenAI・Anthropic・Gemini・DeepSeek・ローカル vLLM / Ollama を自由に選べます。 |
| **ローカル CLI コーディングエージェント** | **サーバー向けマルチ呼び出しランタイム。** 開発者のノート PC 端末向けではなく、HTTP/SSE API、マルチテナント共有バックエンド、Webhook 冪等性、CI ゲート運用を前提に設計されています。 |

## 本番想定のサンプル集

[`examples/`](https://github.com/fastagent-sh/fastagent/tree/main/examples) からそのまま動くエージェントをクローンできます。

| サンプル | 構成トポロジー | 主な特徴 |
| --- | --- | --- |
| [**マルチテナント SaaS Copilot**](https://github.com/fastagent-sh/fastagent/tree/main/examples/saas-copilot) | プロセス内組み込み（Hono + Web UI + PostgreSQL） | 共有 `openPostgresDatabase()`、`verifyApproval`、ビルド不要の Web UI、`useChat()`（`ui-stream`）& `AG-UI 1.0`、再開可能 SSE |
| [**GitHub リポジトリ運用エージェント**](https://github.com/fastagent-sh/fastagent/tree/main/examples/github-repo-agent) | セルフホスト + GitHub Actions | `@fastagent` メンションによる PR / Issue スレッド対応（`whenBusy: "steer"`）、CI 失敗診断、週次の滞留 Issue 巡回、メンテナー承認付き書き込み |
| [**24/7 X グロース運用エージェント（Duang）**](https://github.com/fastagent-sh/fastagent/tree/main/examples/x-growth-agent) | クラウド Cron + Duang API | 従量課金の X リアルタイム監視（`codemode` バッチ処理）、事実ベースの下書き作成、アイドル `$0` の `growth-editor` 承認ゲート、ホスト側に生 X キーを持たない設計 |

## パッケージとドキュメント

| パッケージ | 役割 | ランタイム要件 |
| --- | --- | --- |
| [`create-fastagent`](https://github.com/fastagent-sh/fastagent/blob/main/packages/create-fastagent/README.md) | 1 コマンドのプロジェクトスキャフォールド（`npm create fastagent@latest`） | Node ≥ 22.22 または Bun ≥ 1.4.4 |
| [`@fastagent-sh/fastagent`](https://www.npmjs.com/package/@fastagent-sh/fastagent) | コアランタイム、`openAgent`、`defineTool`、`defineOpenAICompatibleProvider`、`openPostgresDatabase`、CLI、`./harness`、`./agentcore`、`./sandboxes/{e2b,vercel,modal,opensandbox,cloudflare}` | Node ≥ 22.22（24/26 LTS 推奨）または Bun ≥ 1.4.4 |
| [`@fastagent-sh/client`](https://github.com/fastagent-sh/fastagent/blob/main/packages/client/README.md) | Node.js 非依存の Edge 対応 Agent API クライアント（`connectAgent`, `./auth`, `./agentcore`）とプロトコルアダプター（`./ui-stream`, `./ag-ui`, `./a2a`） | Node 22+、ブラウザ、Edge、Deno、Bun（ES2024） |
| [`@fastagent-sh/harness-dsh`](https://github.com/fastagent-sh/fastagent/blob/main/packages/harness-dsh/README.md) | オプションの DeepSeek Harness（`@deepseek-ai/dsh`）アダプター（Agent API・HITL・`codemode`・`SandboxProvider` に 100% 準拠） | Node ≥ 22.22（24/26 LTS 推奨）または Bun ≥ 1.4.4 |

**日本語ドキュメント（[docs/ja/](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/README.md)）：**
[製品概要](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/overview.md) · [クイックスタート](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/quickstart.md) · [Coding-Agent ガイド](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/ai-start.md) · [プロンプトとスキル](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/prompts-and-skills.md) · [ツールと Codemode](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/tools.md) · [モデルとプロバイダー](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/models.md) · [MCP](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/mcp.md) · [セッションとストレージ](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/sessions-and-storage.md) · [HITL ガバナンス](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/human-in-the-loop.md) · [サンドボックスと分離](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/sandboxes.md) · [シークレットとレイヤー](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/secrets.md) · [設定ガイド](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/configuration.md) · [パッケージングと CI](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/packaging-and-ci.md) · [組み込みガイド](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/embedding.md) · [フロントエンド・マルチエージェントプロトコル（`useChat` / `AG-UI` / `A2A`）](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/protocols.md) · [デプロイガイド](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/deploy.md) · [ベンチマーク](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/benchmarks.md) · [オブザーバビリティ](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/observability.md) · [リモートとクライアント](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/remotes.md) · [技術アーキテクチャ](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/architecture.md) · [Agent API](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/agent-api.md) · [CLI リファレンス](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/cli.md) · [API リファレンス](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/api-reference.md) · [エラーコード](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/errors.md) · [トラブルシューティング](https://github.com/fastagent-sh/fastagent/blob/main/docs/ja/troubleshooting.md)

## コントリビューション・ライセンス

コントリビューションを歓迎します。詳細は [CONTRIBUTING.md](https://github.com/fastagent-sh/fastagent/blob/main/CONTRIBUTING.md) および [SECURITY.md](https://github.com/fastagent-sh/fastagent/blob/main/SECURITY.md) をご覧ください。ライセンスは [MIT](https://github.com/fastagent-sh/fastagent/blob/main/LICENSE) です。
