---
title: 製品概要
description: "TypeScript で本番グレードの永続 AI エージェントを構築・配信。Human-in-the-Loop（HITL）、隔離サンドボックス、Agent Skills & MCP、再開可能ストリームを標準搭載。"
status: current
---

# 製品概要

[← ドキュメント](README.md) · [English](../overview.md) · [简体中文](../zh-CN/overview.md) · **日本語**

**TypeScript で本番グレードの永続 AI エージェントを構築・配信。**

Human-in-the-Loop（HITL）、隔離サンドボックス、Agent Skills & MCP、再開可能なストリームを標準搭載。既存アプリへの組み込み、HTTP 経由でのセルフホスト、クラウド上でのゼロスケール運用までそのまま対応します。

FastAgent は、本番バックエンドやクラウドサービス向けに設計された **サーバーグレードのエージェント基盤** です。特定モデルやクラウドへのロックイン、あるいは状態グラフ DSL の手書き（`StateGraph` の定型コード + 外部キュー）を強いることなく、オープン標準のディレクトリ（`SYSTEM.md`、`AGENTS.md`、`skills/`、`.mcp.json`、型付き TypeScript ツール）を単一契約 [Agent API](agent-api.md) の背後で動く永続本番サービスへ変換します。**OpenAI、Anthropic、Gemini、DeepSeek、ローカルモデル** を横断して利用できます。

## 本番導入への 2 つの最短ルート

1. **エージェントディレクトリから 5 分で永続本番サービスへ（ゼロ DSL）。** プレーンな Markdown 指示、AAIF `Agent Skills`、`.mcp.json`、型付き TypeScript ツール（`defineTool`）を `fastagent build` でバージョン付き npm パッケージへコンパイルします。決定的な `--json` CI ゲート（`fastagent deploy check`）、クラッシュ復旧可能なセッション、冪等な `POST /v1/invoke` Webhook、待機 `$0` の [HITL 一時停止](human-in-the-loop.md)、1 ターンで安全にバッチ実行できる [`codemode`](configuration.md#codemode-ツール集約)、[ローカル・クラウド隔離サンドボックス](sandboxes.md) を標準で備えています。
2. **既存 Node / Bun バックエンドへの非侵襲な組み込み（`openAgent()`）。** ビルド済みエージェントを Next.js、Hono、Express、Fastify へそのまま組み込めます。既存の認証基盤、VPC、共有データベース接続プール（PostgreSQL など）をローリングデプロイ引き継ぎごと維持でき、Python サイドカーも別セッションストアも単一クラウドへのロックインも不要です。

## エージェントのディレクトリ構成

AAIF オープン標準の `AGENTS.md`、`skills/<name>/SKILL.md`、または `.mcp.json` を含むディレクトリであればそのまま実行・ビルドできます。必要に応じて `fastagent.config.ts` と `src/tools/` を追加します。

```text
my-agent/
├── AGENTS.md             # AAIF オープン標準の常駐ルール（毎メッセージ再読み込み）
├── SYSTEM.md             # オプションのシステムプロンプト（毎メッセージ再読み込み）
├── .mcp.json             # オプションの AAIF MCP サーバー（stdio / Streamable HTTP、${VAR} シークレット対応）
├── fastagent.config.ts   # オプションの defineAgent({ model, harness, sandbox, codingTools, codemode, providers, mcpServers, starters })
├── package.json          # fastagent.config.ts または src/tools/ の TypeScript をコンパイルする場合に必要
├── skills/               # オプションの AAIF Agent Skills（skills/<name>/SKILL.md）、段階ロードまたは /skill:<name>
├── prompts/              # オプションのプロンプトテンプレート（prompts/<name>.md）、/<name> で呼び出し
├── src/tools/            # オプションの型付き TypeScript ツール（defineTool, requiresApproval, api.requestInput, needs()）
├── .env                  # Git 管理外のローカルシークレット（dist/ やコンテナイメージからは除外）
└── .fastagent/           # Git 管理外のローカル実行インスタンス（dev/, start/）
```

## 4 つの疎結合レイヤー（各層を独立して差し替え可能）

FastAgent はプロトコル、実行ループ、サンドボックス、状態管理・ホスティングを分離しているため、エージェント本体や呼び出し元コードを書き換えずに任意のレイヤーを差し替えられます。

| レイヤー | 設計契約 | 標準の選択肢 |
| --- | --- | --- |
| **1. Wire Contract** | スキーマ検証付きの単一 HTTP/SSE・プロセス内契約。冪等送信、再開可能 SSE ストリーム（`?after=`）、永続 HITL 割り込みを提供 | [Agent API](agent-api.md)（`@fastagent-sh/client`）+ Edge 対応プロトコルアダプター（[`useChat`、`AG-UI 1.0`、`A2A 1.0`](protocols.md)） |
| **2. Runtime Harness** | Agent API・HITL・`codemode`・サンドボックスに 100% 準拠する差し替え可能な実行ループ | `pi-durable` *（デフォルト）* または `@fastagent-sh/harness-dsh`（`--harness dsh`） |
| **3. Execution Sandbox** | ツール実行を隔離し、ランタイムシークレットをサンドボックスへ渡さない統一 `SandboxProvider` 境界 | `"off"`、`codingTools: false`、ローカル OS（`workspace` / `read-only`）、[クラウドサンドボックス](sandboxes.md)（`e2b`、`vercel`、`modal`、`opensandbox`、`cloudflare`）、カスタム `SandboxProvider` |
| **4. State & Hosting** | シングルライター整合性を持つ外部永続状態、シークレットのライブローテーション（`updateSecrets()`）、コンテキスト [`layers`](configuration.md#実行時コンテキスト-layers)、プライバシー配慮済み OpenTelemetry トレース | ローカル SQLite または共有 PostgreSQL；組み込み `openAgent()`、ステートレスコンテナ、Fly.io / Railway ゼロスケール、[AWS Bedrock AgentCore](deploy.md#トラック-3-amazon-bedrock-agentcore-microvm) |

## デプロイパターンの選び方

| シナリオ | 推奨構成 | 適合理由 |
| --- | --- | --- |
| **B2B SaaS Copilot**（既存アプリへ組み込み） | `openAgent()` + 共有永続ストレージ + `codingTools: false` + [`ui-stream` / `AG-UI 1.0`](protocols.md) | 追加サービスなしで既存認証と DB プールを共有しつつ多数テナントを稼働可能 |
| **バックグラウンド運用 / GTM / リサーチエージェント**（Webhook・Cron・HITL） | ゼロスケールまたはステートレスコンテナ + `POST /v1/invoke` + `codemode: true` + `requiresApproval` | トリガー間や HITL 承認待ちをコンピュート `$0` で待機し、複数読み取りを 1 ターンでバッチ処理 |
| **マルチテナント・クラウドコーディング / シェルエージェント** | ステートレス `openAgent()` + 共有永続ストレージ + クラウド `SandboxProvider`（`e2b` / `vercel` / `modal` 等） | `read`/`write`/`edit`/`bash` をテナント別の隔離サンドボックスへ委譲し、ローカルディスクやホストシークレットを一切露出しない |
| **厳格なコンプライアンス要件**（HIPAA / SOC 2 / FedRAMP） | `@fastagent-sh/fastagent/agentcore` + `@fastagent-sh/client/agentcore`（SigV4）+ 共有永続ストレージ | エージェントも呼び出し元も書き換えずに IAM SigV4 配下のセッション別 AWS 隔離を実現 |

## 明確なエコシステム境界

FastAgent は永続ランタイム層に専念し、アプリケーション固有の関心事をカーネル外に保ちます。

| 関心事 | 接続方法 |
| --- | --- |
| **チャットチャネル・カスタム UI** | Slack、Feishu/Lark、Telegram、React `useChat()`、マルチエージェント HITL 承認インボックスは `@fastagent-sh/client` または [`AG-UI 1.0`](protocols.md) 経由で外部接続します（ランタイム内には持ち込みません）。 |
| **外部 SaaS・データカタログ** | `.mcp.json` または実行時 `layers` から段階的なリモート HTTP [MCP ゲートウェイ](mcp.md) へ接続し、サードパーティ OAuth ボールトをランタイム外に維持します。 |
| **Team / Workspace の継承設定** | バックエンド側で `Team -> Workspace` の指示・スキル・デフォルト値・MCP サーバーを順序付き読み取り専用 [`layers`](configuration.md#実行時コンテキスト-layers) へ展開して `openAgent({ layers })` へ渡します（Org/RBAC テーブルはランタイムに持ち込みません）。 |
| **エンドユーザー認証・テナント管理・課金** | 1 つの FastAgent インスタンスは 1 つの信頼ドメインです。ユーザー認証、セッション所有権チェック、課金はバックエンドが所有します。 |

## 他ツール・フレームワークとの比較

FastAgent はフロントエンド SDK やクローズドクラウドではなく、サーバーランタイム層に特化しています。

| カテゴリ | 主な強み | FastAgent が適する場面（または併用方法） |
| --- | --- | --- |
| **Vercel AI SDK（`ai` / `useChat`）** | 優れた React チャットフックとストリーミングプリミティブ | **そのまま併用可能：** フロントエンドに `@ai-sdk/react` `useChat()` を残し、API 側を `@fastagent-sh/client/ui-stream` で公開することで、永続セッション、シングルライター整合性、待機 `$0` の HITL 停止、`codemode`、隔離サンドボックスを追加できます。 |
| **グラフ / ワークフローフレームワーク（LangGraph 等）** | 明示的なカスタム DAG 制御とステップ単位のルーティング | 状態グラフ DSL や外部チェックポインターの接着コードを維持せず、プレーンな Markdown（`SYSTEM.md`、`skills/`）と型付き `defineTool()` を SemVer npm パッケージとして運用したい場合に適しています。 |
| **ベンダーホスト型エージェントクラウド** | 単一モデル・単一クラウドに密結合した手軽なデモ | セルフホスト、既存 VPC / DB 統合、OpenAI / Anthropic / Gemini / DeepSeek / ローカル vLLM・Ollama の自由な選択、クラウド間のゼロ書き換え移植性が必要な場合に適しています。 |
| **ローカル CLI コーディングエージェント** | 開発者端末での対話的セッション | マルチ呼び出し HTTP/SSE API、Webhook `Idempotency-Key` 重複排除、RBAC `verifyApproval`、マルチテナント共有バックエンドなどのヘッドレス本番サービスに適しています。 |

## 次のステップ

- 5 分で最初の HITL 承認付きエージェントを構築・テストする：[クイックスタート](quickstart.md)
- コーディングエージェントへ構築・検証手順を渡す：[エージェント開発ガイド](ai-start.md)
- 待機 `$0` の HITL 一時停止と `verifyApproval` ルールを組み込む：[HITL ガバナンス](human-in-the-loop.md)
- Node / Bun バックエンドへ組み込む、またはコンテナ / AgentCore へデプロイする：[組み込みガイド](embedding.md) · [デプロイガイド](deploy.md)
