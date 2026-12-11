---
title: 設定ガイド
description: "fastagent.config.ts のオプション、優先順位ルール、環境変数、HTTP サーバー設定、モデル・codemode・シークレット・ストレージへのリファレンス。"
status: current
---

# 設定ガイド

[← ドキュメント](README.md) · [English](../configuration.md) · [简体中文](../zh-CN/configuration.md) · **日本語**

> [!TIP]
> ステップバイステップのガイドを探している場合は、[プロンプト・ルール・Skills](prompts-and-skills.md)、[ツールと Codemode](tools.md)、[モデルとプロバイダー](models.md)、[シークレットとコンテキストレイヤー](secrets.md)、[セッションとストレージ](sessions-and-storage.md)、[オブザーバビリティと OpenTelemetry](observability.md) を参照してください。

FastAgent は、Git にコミットする **イミュータブルなエージェントコード**（`fastagent.config.ts`、`SYSTEM.md`、`AGENTS.md`、`skills/`、`.mcp.json`、`src/tools/`）と、環境ごとに供給する **実行時シークレット・レイヤー・ストレージ** を分離します。

| 設定対象 | 配置場所 | ガイド |
| --- | --- | --- |
| 常駐指示、スキル、スラッシュテンプレート | `AGENTS.md`、`SYSTEM.md`、`skills/`、`prompts/` | [プロンプト・ルール・Skills](prompts-and-skills.md) |
| 型付き TypeScript ツールと 1 ターンバッチ実行 | `src/tools/`（`defineTool`）、`codemode` | [ツールと Codemode](tools.md) |
| 外部 MCP ツールサーバー | `.mcp.json` / `mcp.json` または `mcpServers` | [MCP サーバー](mcp.md) |
| モデル、ハーネス、サンドボックス、カスタムゲートウェイ | `fastagent.config.ts` | [モデルとプロバイダー](models.md) · [サンドボックス](sandboxes.md) |
| シークレット、コンテキストオーバーレイ、ストレージ、OTLP トレース | `.env`、CLI フラグ、`FASTAGENT_*` / `OTEL_*`、`openAgent()` | [シークレットとレイヤー](secrets.md) · [ストレージ](sessions-and-storage.md) |

## エージェントのデフォルト設定（`fastagent.config.ts`）

全フィールドは省略可能で、未知のキーがあると起動時に即座に失敗します。シークレットはここに直接書かず、シークレットを必要とするプロバイダーやツールは [`needs()`](secrets.md) でラップしてください。

```ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-opus-5-5",
  thinkingLevel: "high",
  harness: "pi-durable",
  sandbox: "off",
  codingTools: true,
  codemode: false,
  maxSteps: 40,
  starters: ["Summarize today's open incidents"],
});
```

| キー | デフォルト | 制御内容 |
| --- | --- | --- |
| `model` | なし | デフォルトの `provider/modelId`（[モデルとプロバイダー](models.md)） |
| `thinkingLevel` | ハーネス既定 | 推論強度：`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max` |
| `harness` | `"pi-durable"` | `"pi-durable"` または `"dsh"`（`@fastagent-sh/harness-dsh` が必要） |
| `sandbox` | `"off"` | `"off"`、`"workspace"`、`"read-only"`、`"e2b"`、`"vercel:read-only"`、`{ provider, mode, options }`、または `SandboxProvider`（[サンドボックス](sandboxes.md)） |
| `codingTools` | `true` | 組み込みの `read`、`write`、`edit`、`bash`：`true`、`false`、または `["read"]` のようなサブセット |
| `codemode` | `false` | QuickJS-WASM ツールバッチ実行（`true`、`false`、または `CodemodeOptions`。[ツールと Codemode](tools.md) 参照） |
| `maxSteps` | 無制限 | `incomplete` で停止するまでの 1 メッセージターンあたり最大モデルステップ（ツールラウンド）数 |
| `starters` | なし | `info().starters` で公開する最大 6 件のサンプルプロンプト（各 ≤ 200 文字） |
| `providers` | `[]` | カスタム OpenAI 互換ゲートウェイ（`defineOpenAICompatibleProvider()`、必要に応じて `needs()` でラップ） |
| `mcpServers` | なし | エージェントが利用する [MCP ツールサーバー](mcp.md) |

## モデル選択

優先順位（高い順）：

```text
--model / openAgent({ model }) > FASTAGENT_MODEL > runtime layer defaults.model > fastagent.config.ts
```

### カスタムモデルと OpenAI 互換ゲートウェイ

`fastagent.config.ts` で `defineOpenAICompatibleProvider()` を使い、vLLM、Ollama、LiteLLM、プライベート OpenAI 互換エンドポイントを登録できます。詳細な例は [モデルとプロバイダー](models.md) を参照してください。

## ハーネスとサンドボックス選択

```text
--harness > FASTAGENT_HARNESS > harness in fastagent.config.ts > "pi-durable"
--sandbox > FASTAGENT_SANDBOX > sandbox in fastagent.config.ts > "off"
```

`pi-durable` と `@fastagent-sh/harness-dsh` はどちらも `SandboxProvider` を通じて `sandbox` を同一仕様で強制し、永続認証情報・割り込み状態・`codemode` ストア・会話マッピングを共有します。詳細は [サンドボックスと分離](sandboxes.md) を参照してください。

## `codemode` ツール集約

`codemode: true`（または `{ timeoutMs, memoryLimitBytes, maxOutputTokens, inlineBudget }`）を有効にすると、遅延ロードされる QuickJS-WASM ツールが登録され、読み取り専用ツールおよび MCP 呼び出しを 1 ターンでバッチ実行できます（`requiresApproval` 付きツールはフェイルクローズ）。具体例と安全ルールは [ツールとツールバッチ実行（Codemode）](tools.md) を参照してください。

## 実行時コンテキスト `layers`

`--layer <path>`、`FASTAGENT_LAYERS`、または `openAgent({ layers })` を通じて、イミュータブルなコンパイル済みパッケージの上へ組織・チーム・ワークスペース単位の `instructions`、`skills`、`hideSkills`、`defaults`、`mcpServers` を重ねられます。マージは広域から狭域の順です。`layer.json` のスキーマと優先順位は [シークレットとコンテキストレイヤー](secrets.md) を参照してください。

## 認証とシークレット

### コード内でのシークレット宣言

シークレットを使うツールやカスタムゲートウェイを `needs([...], (secrets) => ...)` でラップすることで、欠落時は起動時に即座に失敗し、稼働中は `await agent.updateSecrets(nextSecrets)` でライブローテーションできます。詳細は [シークレットとコンテキストレイヤー](secrets.md) を参照してください。

## HTTP サーバーと API キー

```text
port   dev: --port > 8787              start: --port > PORT > 8787
bind   dev: --bind > 127.0.0.1         start: --bind > 0.0.0.0
auth   --key > FASTAGENT_API_KEY       （カンマ区切りキーで無停止ローテーション可能）
```

- `fastagent dev` は `FASTAGENT_API_KEY` 未設定時に `.fastagent/dev/api-key` へローカルキーを自動生成します。
- `fastagent start` はキー未設定では `/v1/*` を公開せず、`GET /health` のみ応答します。
- `FASTAGENT_PROTOCOLS=all`（または `--protocols ui-stream,ag-ui,a2a`）を設定すると、サーバー上にプロトコルルートを直接マウントできます。

## ストレージ：SQLite と PostgreSQL

- **ローカル SQLite（デフォルト）：** `<root>/.state/` 配下に排他シングルライター WAL モードで保存されます。
- **共有 PostgreSQL：** ステートレスコンテナや高密度マルチテナントプール（1 テナントあたり約 0.3 MB メモリ）では `FASTAGENT_DATABASE_URL` + `FASTAGENT_NAME` を設定するか、`openAgent()` へ `openPostgresDatabase()` を渡します。

プーリング、フォーク、コンパクション、グレースフルシャットダウンの詳細は [セッション・メモリ・ストレージ](sessions-and-storage.md) を参照してください。

## ログと OpenTelemetry トレース

`FASTAGENT_LOG_LEVEL`（`debug` | `info` | `warn` | `error`）と `OTEL_EXPORTER_OTLP_ENDPOINT` を設定すると、プロンプト本文・応答・ツール引数・シークレットを一切出力せずに、W3C `traceparent` 相関付きのプライバシー安全な OTLP/HTTP GenAI トレースをエクスポートできます。詳細は [オブザーバビリティと OpenTelemetry](observability.md) を参照してください。

## 次のステップ

- 全 CLI フラグと終了コードは [CLI リファレンス](cli.md) を参照してください。
- 全 4 npm パッケージとサブパスエクスポートは [API リファレンス](api-reference.md) を確認してください。
- 本番デプロイ構成は [デプロイガイド](deploy.md) を参照してください。
