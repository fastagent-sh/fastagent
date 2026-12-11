---
title: 技術アーキテクチャ
description: "システムレイヤー、単一 Agent API 契約、差し替え可能なサーバーグレードハーネス（pi-durable と dsh）、SandboxProvider 分離、HITL・codemode ランタイム層、シングルライター整合性、パッケージ境界を解説。"
status: current
---

# 技術アーキテクチャ

[← ドキュメント](README.md) · [English](../architecture.md) · [简体中文](../zh-CN/architecture.md) · **日本語**

FastAgent は、サーバーグレードの AI エージェントに求められる 6 つの本番要件を中心に設計されています。

1. **あらゆるトポロジーを貫く単一契約：** モデル、サンドボックス、ハーネス、ホスト環境を入れ替えても呼び出し元が壊れません。
2. **クラッシュ耐性のあるシングルライター永続化：** デプロイ、切断、ゼロスケール休止をまたいでも状態が保たれます。
3. **ファーストクラスの HITL ガバナンス：** `requiresApproval`、`api.requestInput`、待機 `$0` の一時停止、再開前 `verifyApproval` 再検証を備えます。
4. **低レイテンシな複数ツールバッチ実行：** HITL ゲートを迂回できない 1 ターン読み取り・フィルタ実行の `codemode` を提供します。
5. **多層防御によるシークレット・サンドボックス分離：** ローカル OS サンドボックス、クラウドサンドボックス、カスタム `SandboxProvider` を統一境界で隔離します。
6. **肥大化しないパッケージ境界：** ブラウザや Edge Worker に Node.js・クラウド・ハーネス SDK を一切引き込みません。

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ Callers & Protocol Adapters (@fastagent-sh/client — zero Node deps)          │
│  CLI · openAgent · connectAgent · connectAgentCore · ui-stream · ag-ui · a2a │
└──────────────────────────────────────┬───────────────────────────────────────┘
                                       │  One Contract: Agent API (/v1)
┌──────────────────────────────────────▼───────────────────────────────────────┐
│ Shared Serving Layer (@fastagent-sh/fastagent)                               │
│  Build & Layers · needs() & Live updateSecrets() · Durable Auth · MCP        │
│  HITL Coordinator (verifyApproval) · codemode · Privacy-safe OpenTelemetry   │
│  Pluggable SandboxProvider (off | Local OS | Cloud Sandboxes | Custom)       │
└────────────────────┬────────────────────────────────────┬────────────────────┘
                     │ (lazy)                             │ (optional, lazy)
┌────────────────────▼───────────────────┐ ┌──────────────▼────────────────────┐
│ Harness: pi-durable (default)          │ │ Harness: @fastagent-sh/harness-dsh│
│  Durable loop · single-writer state    │ │  @deepseek-ai/dsh · single-writer │
│  Built-in SQLite / PostgreSQL          │ │  Built-in SQLite / PostgreSQL     │
└────────────────────────────────────────┘ └───────────────────────────────────┘
```

## 1. スキーマ定義された単一契約：Agent API

プロセス内 `openAgent()`、HTTP/SSE、AWS AgentCore SigV4、CLI、`ui-stream` / `ag-ui` / `a2a` プロトコルアダプターのすべてが、`@fastagent-sh/client` に定義された単一のスキーマ駆動契約を共有します。
- リクエスト/レスポンスコーデック、SSE フレーム、エラー分類、`GET /v1/openapi.json` は単一の真実源から導出されます。
- ハーネスおよびクラウドランタイム依存が `@fastagent-sh/client` へ混入しないよう静的ガードで禁止されています。

## 2. 共通サービング層と差し替え可能ランタイムハーネス

プラットフォーム機能はすべて共通サービング層に一度だけ実装されており、ハーネスはターン実行ループとセッションイベント保存のみを担当します。

| 機能 | 共通サービング層 | ハーネス固有 |
| --- | --- | --- |
| プロンプト、AAIF `skills/`、`prompts/`、`fastagent.config.ts`、実行時 `layers`、`fastagent build` | ✓ | — |
| `defineTool`（Standard JSON Schema v1）、`needs()`、ライブ `updateSecrets()`、`.mcp.json` と MCP クライアント | ✓ | — |
| 永続 [HITL 割り込み](human-in-the-loop.md)（`requiresApproval`、`requestInput`、`verifyApproval`、ネイティブ `toolResult` 再開） | ✓ | — |
| [`codemode`](configuration.md#codemode-ツール集約)（フォーク整合性のある `store`/`load` を備えたサンドボックス化 1 ターン読み取り・フィルタ実行） | ✓ | — |
| 差し替え可能な [`SandboxProvider`](sandboxes.md)（ローカル OS、クラウド・カスタムアダプター） | ✓ | — |
| モデルプロバイダー（OpenAI、Anthropic、Gemini、DeepSeek、ローカル OpenAI 互換ゲートウェイ）、永続 `/v1/auth/*`（`AES-256-GCM`）、OpenTelemetry トレース | ✓ | — |
| ターン実行ループと分離されたセッションイベントストレージ | — | `pi-durable` または `dsh` |

2 つの組み込みハーネスはいずれも同一の Agent API コンフォーマンステストスイートを通過します。

## 3. シングルライター整合性とクラッシュ復旧

受理されたすべてのメッセージと HITL 割り込みは、応答を返す前に永続ストレージへコミットされるため、クラッシュ・再起動・ゼロスケール休止をまたいで生き残ります。現在 2 つの組み込みストレージバックエンドを提供しています。
- **ローカル SQLite（`<root>/.state/`）：** WAL モードの排他シングルライターロックを用いる設定不要の組み込みストレージ。
- **共有 PostgreSQL（`FASTAGENT_DATABASE_URL` / `openPostgresDatabase`）：** インスタンス `name` でパーティション化されたマルチテナントストレージ。アクティブライターは期限付きリース（共有プール上でバッチ更新）を保持し、ローリングデプロイ時のアイドル状態では速やかに所有権を引き継ぎ、リース喪失時には古いワークスペースフラッシュやサイドカー書き込み（`interrupts`、`conversations`、`codemode`）を即座にブロックします。

## 4. 多層防御セキュリティ境界

1. **成果物と環境の分離：** `dist/` やコンテナイメージには `~/.pi/agent`、`.env*`、`.fastagent/`、`.state/` が一切混入しません（`fastagent deploy check`）。
2. **明示的シークレットとサニタイズ済み子プロセス：** `bash`、スキルスクリプト、`stdio` MCP サーバー、リモートクラウドサンドボックスはホスト `process.env` を継承しません。クラウド `SandboxProvider` アダプターは `openAgent({ secrets })` でシークレットが省略された場合、ホスト認証情報へフォールバックせず `SandboxError("unavailable")` で起動を拒否します。
3. **`codemode` 内での HITL・セッションスコープ強制：** サンドボックス化された `codemode` スクリプト（現行はホスト I/O ゼロの QuickJS-WASM）は `requiresApproval` ツール、`api.requestInput()`、再帰 `codemode`、`session.tools` 外のツールを厳格に拒否します。
4. **プライバシー安全なオブザーバビリティ：** OpenTelemetry スパン（`fastagent.*`、`gen_ai.*`）はレイテンシ、トークン、コスト、`traceparent` リンクのみを出力し、プロンプト本文・応答・ツール引数・スクリプトソースを記録しません。

## 5. バージョン同期された 4 つの npm パッケージ

| パッケージ | 役割とサブパス | ランタイム要件 |
| --- | --- | --- |
| `create-fastagent` | `npm create fastagent@latest` スキャフォルダー | Node ≥ 22.22 または Bun ≥ 1.4.4 |
| `@fastagent-sh/fastagent` | ランタイム、`openAgent`、`defineTool`、`openPostgresDatabase`、CLI、`./harness`、`./agentcore`、`./sandboxes/{e2b,vercel,modal,opensandbox,cloudflare}` | Node ≥ 22.22（24/26 LTS 推奨）または Bun ≥ 1.4.4 |
| `@fastagent-sh/client` | Node.js 非依存の Edge 対応クライアント（`connectAgent`、`./auth`、`./ui-stream`、`./ag-ui`、`./a2a`、`./agentcore`） | Node 22+、ブラウザ、Edge Worker、Deno、Bun（ES2024） |
| `@fastagent-sh/harness-dsh` | オプションの DeepSeek Harness（`--harness dsh`）サーバーアダプター | Node ≥ 22.22 または Bun ≥ 1.4.4 |

## 次のステップ

- 全レイヤーの中核となる単一契約は [Agent API](agent-api.md) を参照してください。
- OS およびクラウドサンドボックスの隔離構成は [サンドボックスと分離](sandboxes.md) を確認してください。
- 起動レイテンシ・500 テナント密度・TCO モデルは [ベンチマークとコストモデル](benchmarks.md) で再現できます。
