---
title: FastAgent でエージェントを開発する
description: "Claude Code、Codex、Cursor、Pi などのコーディングエージェントが本番 FastAgent プロジェクトを設計・構築・テスト・検証するための簡潔なプレイブック。"
status: current
---

# FastAgent でエージェントを開発する

[← ドキュメント](README.md) · [English](../ai-start.md) · [简体中文](../zh-CN/ai-start.md) · **日本語**

Claude Code、Codex、Cursor、Pi などのコーディングエージェントが FastAgent プロジェクトを新規構築・編集する際のガイドラインです。

## ルールと境界

- **学習データより同梱ドキュメントを優先する：** FastAgent の API は変化が速いため、フラグやシグネチャを推測せず、オプション機能を実装する前に下記の該当ドキュメントを読んでください。
- **`AGENTS.md` / `SYSTEM.md` はデプロイ先エージェント専用に保つ：** FastAgent は `SYSTEM.md` と `AGENTS.md` を*エージェント自身*の実行時プロンプトとして毎ターン読み込みます。コーディングエージェント向けの手順やリポジトリのビルド手順を書き込まないでください。
- すでに `SYSTEM.md`、`AGENTS.md`、または `fastagent.config.ts` がある場合は、ネストしたフォルダを新規作成せずインプレースで編集してください。
- CLI は必ず `npx @fastagent-sh/fastagent <cmd>` または `pnpm exec fastagent <cmd>` で実行してください（`npx fastagent` は無関係な別 npm パッケージです）。
- `src/tools/` 直下の全ファイルは自動ロードされ、`defineTool(...)` をデフォルトエクスポートする必要があります。共通ヘルパーは `lib/` に配置してください。
- Node ネイティブ TS と `fastagent build` は `--verbatimModuleSyntax --erasableSyntaxOnly --allowImportingTsExtensions` を強制します。相対インポートには `.ts` 拡張子を付け、`import type` を使い、`enum`、`namespace`、parameter properties は使わないでください。
- ランタイムシークレットは `needs([...], fn)`（TypeScript）および `${VAR}`（`.mcp.json`）で宣言してください。リモート UI・BFF・Edge Worker には **`@fastagent-sh/client` のみ** をインストールします（`@fastagent-sh/fastagent` は入れません）。
- CLI コマンドは端末入力でブロックしません。終了コードは `0`（成功）、`1`（エラーまたは `not_ready`）、`2`（フラグ不足または HITL 一時停止：`awaiting_approval` / `input_required`）です。

## 参照ドキュメント（必要時に参照）

ローカルに存在する場合は `node_modules/@fastagent-sh/fastagent/docs/<file>` を優先して読み込みます（存在しない場合は `https://raw.githubusercontent.com/fastagent-sh/fastagent/main/docs/ja/<file>` または英語版 `docs/<file>` を取得してください）。

- **モデル（OpenAI、Anthropic、Gemini、DeepSeek、`defineOpenAICompatibleProvider` によるローカル Ollama/vLLM）、`codemode`、`needs()`、`layers`、共有ストレージ、OpenTelemetry：** [設定ガイド](configuration.md)
- **HITL（`requiresApproval`、`api.requestInput`、`verifyApproval`、`interrupt`）：** [HITL ガバナンス](human-in-the-loop.md)
- **サンドボックス（`SandboxProvider`、`codingTools`、ローカル OS、クラウド・カスタムプロバイダー）：** [サンドボックスと分離](sandboxes.md)
- **MCP サーバー（`.mcp.json`、`stdio` / Streamable HTTP、`${VAR}`、`requiresApproval`）：** [MCP サーバー](mcp.md)
- **プロセス内組み込み（`openAgent`、Web フレームワーク連携）：** [組み込みガイド](embedding.md)
- **フロントエンド・マルチエージェントプロトコル（`@fastagent-sh/client`、`useChat`、`AG-UI 1.0`、`A2A 1.0`、`--protocols all`）：** [フロントエンド・マルチエージェントプロトコル](protocols.md)
- **デプロイと CI（コンテナ、ゼロスケール、AWS Bedrock AgentCore）：** [デプロイガイド](deploy.md) · [パッケージング・配布・CI/CD](packaging-and-ci.md)
- **CLI フラグ・終了コード・エラー：** [CLI リファレンス](cli.md) · [トラブルシューティング](troubleshooting.md)

## 1. スコープ確認と構成

編集前に未確定項目のみ確認してください：モデルプロバイダー、`codingTools: false` か `sandbox` モードか、HITL（`requiresApproval` / `api.requestInput`）が必要な操作、読み取りファンアウトに `piCodemode` / `dshPtc` が有効か、接続形態（スタンドアロン HTTP + 任意で `--protocols all`、組み込み `openAgent()`、またはコンテナデプロイ）。

| パス | 役割 |
| --- | --- |
| `SYSTEM.md`, `AGENTS.md` | デプロイ先エージェントのシステムプロンプトと常駐ルール（毎ターン再読み込み） |
| `skills/<name>/SKILL.md` | AAIF 再利用プレイブック（`name` はフォルダ名と一致、`description` ≤ 1024 文字） |
| `prompts/<name>.md` | スラッシュテンプレート（`/name`） |
| `src/tools/<name>.ts` | `defineTool(...)` のデフォルトエクスポート（JSON Schema `as const` または Zod v4 などの Standard JSON Schema v1）；ヘルパーは `lib/` |
| `.mcp.json` | 外部 MCP サーバー（`${VAR}` シークレット、`requiresApproval`） |
| `fastagent.config.ts` | `defineAgent({ model, harness, sandbox, codingTools, piCodemode, dshPtc, providers, mcpServers, starters })` のデフォルトエクスポート |

## 2. スキャフォールドと最小オフラインベースライン

```bash
npm create fastagent@latest my-agent -- --no-input && cd my-agent
# または既存フォルダをそのまま初期化: npx @fastagent-sh/fastagent init . --no-input
```

スキャフォールドにより `tsconfig.json`、`typescript`、`@types/node`、およびオフライン実行可能な `typecheck` / `test` スクリプト（`tsc --noEmit` と `node:test`）が生成されます。

最小ツール + オフライン単体テストのパターン（`needs([...], fn)` ツールでは先に `factory.build({ SECRET: "test" })` を呼び出します）：

**`lib/batches.ts`**

```ts
export const batchCount = (items: number, size: number) => Math.ceil(items / size);
```

**`src/tools/plan-batches.ts`**

```ts
import { defineTool } from "@fastagent-sh/fastagent";
import { batchCount } from "../../lib/batches.ts";

export default defineTool({
  name: "plan-batches",
  description: "Count batches for a non-negative item count and positive batch size.",
  parameters: {
    type: "object",
    properties: { items: { type: "integer", minimum: 0 }, size: { type: "integer", minimum: 1 } },
    required: ["items", "size"],
    additionalProperties: false,
  } as const,
  execute: async ({ items, size }) => JSON.stringify({ batches: batchCount(items, size) }),
});
```

**`test/batches.test.ts`**

```ts
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolInvocationApi } from "@fastagent-sh/fastagent";
import { batchCount } from "../lib/batches.ts";
import planBatches from "../src/tools/plan-batches.ts";

const stubApi: ToolInvocationApi = { output: () => {}, executeTool: async () => ({}) };

test("plan-batches computes batch counts", async () => {
  assert.equal(batchCount(5, 2), 3);
  const res = await planBatches.execute({ items: 5, size: 2 }, stubApi, { sessionId: "ses_test" });
  assert.deepEqual(res.output, [{ type: "text", text: '{"batches":3}' }]);
});
```

## 3. 検証ゲート

作業完了前に以下の順序で実行します。

```bash
npm run typecheck
npm test
npx @fastagent-sh/fastagent info --json
npx @fastagent-sh/fastagent build --json
npx @fastagent-sh/fastagent login <provider/modelId> --check --json
```

- `info --json` に `unsetSecrets` が含まれる場合、または `login --check --json` が `1` で終了する場合は、ユーザーに `.env` の設定または端末での `npx @fastagent-sh/fastagent login` 実行を依頼してから再確認します。
- 認証情報が揃ったら実環境スモークテストを実行します（`{ "type": "unfinished", ... }` での `exit 2` は HITL 一時停止を意味し、`fastagent interrupt approve|submit --json` で解決します）：
  ```bash
  npx @fastagent-sh/fastagent invoke --no-input --json "Smoke-test prompt"
  ```
- コンテナを出荷する前に `npx @fastagent-sh/fastagent deploy check --json` を実行します（必要に応じて先に `deploy init docker|fly|railway|compose` を実行）。
