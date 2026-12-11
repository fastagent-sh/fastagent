---
title: パッケージング・配布・CI/CD
description: "fastagent build で FastAgent プロジェクトをバージョン付き npm パッケージへコンパイルし、決定的な終了コードで CI リリースゲートを組み、通常の TypeScript コードと同様にロールフォワード・ロールバックする。"
status: current
---

# パッケージング・配布・CI/CD

[← ドキュメント](README.md) · [English](../packaging-and-ci.md) · [简体中文](../zh-CN/packaging-and-ci.md) · **日本語**

FastAgent プロジェクトは、指示・スキル・MCP サーバーを AAIF オープン標準（`AGENTS.md`、`skills/<name>/SKILL.md`、`.mcp.json`）で、プロセス内 TypeScript ツールを Standard JSON Schema v1（`defineTool`）で記述します。`fastagent build` はこのオープン標準のソースディレクトリを、`dist/` 配下の自己完結型・イミュータブルな Node.js SemVer ESM パッケージへコンパイルするため、他の TypeScript ライブラリとまったく同じエンジニアリングフローでバージョニング・テスト・公開・組み込み・ロールバックを行えます。

## 1. `fastagent build` の出力物

エージェントディレクトリ内で `fastagent build` を実行します。

```bash
fastagent build           # tsc で型チェックし dist/ を出力
fastagent build --json    # CI やコーディングエージェント向けの機械可読出力
```

`fastagent build` は出力を `.fastagent/build` へステージングし、すべてのチェックが通った後でのみ `dist/` とアトミックに入れ替えます。ビルド失敗時に前回の正常な `dist/` が壊れることはありません。

```text
dist/
├── index.js              # AgentDefinition をデフォルトエクスポートする生成 ESM エントリー
├── index.d.ts            # TypeScript 型定義（export default definition: AgentDefinition）
├── package.json          # ランタイムパッケージを peerDependencies へ移した独立 ESM マニフェスト
├── build.json            # SHA-256 ソースフィンガープリント（`fastagent start` が古いビルドを拒否）
├── SYSTEM.md             # コピーされたプロンプト、ルール、README、ライセンス
├── AGENTS.md
├── skills/               # コピーされた Agent Skills
├── prompts/              # コピーされたプロンプトテンプレート
├── assets/               # コピーされた静的アセット
├── .mcp.json             # コピーされた MCP 宣言（存在時）
├── fastagent.config.js   # コンパイル済み設定（存在時）
└── src/tools/            # コンパイル済みポータブルツール（テストは除外）
```

### 組み込みの安全性・衛生チェック

`dist/` へ書き出す前に、すべてのビルドで厳格な成果物境界を検証します。

- **ゼロ設定から完全 TypeScript 検証まで対応：** `AGENTS.md`、`skills/`、`.mcp.json` のみの素のオープン標準ディレクトリは `package.json` がなくても ESM `dist/` パッケージへ直接コンパイルされます。`fastagent.config.ts` や `src/tools/` がある場合は `tsc` で全モジュールを型チェック・コンパイルします（事前に `tsc --noEmit` を済ませている場合のみ `--no-check` を指定）。
- **ディレクトリ外インポートの禁止：** `dist/` に同梱できないエージェントディレクトリ外からのソースインポートを拒否します。
- **マシン状態・シークレットを混入させない：** `.env*`、`.fastagent/`、`.state/`、`node_modules/`、`.git/`、`~/.pi/agent` 配下は一切コピーしません。
- **スキル・MCP 衛生チェック：** `skills/<name>/SKILL.md` のフロントマターを AAIF `Agent Skills` 仕様で検証し、相対パス指定の stdio MCP コマンドが `dist/` 内に存在することを確認し、`.mcp.json` / `mcpServers` に `${VAR}` 参照ではなく生の認証情報が書かれていれば警告します。
- **`peerDependencies` によるランタイム共有：** `dist/package.json` は `@fastagent-sh/fastagent`、`@fastagent-sh/harness-*`、`@earendil-works/*` を `peerDependencies` へ移動します。ホストアプリが複数エージェントを同時組み込みしても、Node は単一の共有ランタイムのみをインストールします。

## 2. npm パッケージとして配布・バージョニング

`dist/` は完全な ESM パッケージ（`"type": "module"`、`exports["."]` が `./index.js` と `./index.d.ts` を指す）であるため、標準の JavaScript パッケージ運用フローをそのまま使えます。

### 方法 A：プライベート（またはパブリック）npm レジストリへ公開

```bash
# エージェントリポジトリ内（または CI リリースジョブ）
fastagent build
npm publish ./dist --access restricted
```

ホストバックエンドでは通常のライブラリと同様にインストールしてバージョン固定します。

```bash
npm install @acme/saas-copilot@1.4.2
```

```ts
import { baseEnv, openAgent } from "@fastagent-sh/fastagent";
import copilot from "@acme/saas-copilot";

const agent = await openAgent(copilot, {
  root: "/var/lib/myapp/copilot",
  secrets: { OPENAI_API_KEY: process.env.OPENAI_API_KEY },
  env: baseEnv(process.env),
});
```

エージェントのアップグレードやプロンプト・ツールのロールバックは、`package.json` の SemVer バージョン変更だけで完了します。常駐バックエンドでは `await agent.close()` を呼んでから新ビルドを開き直してください。

### 方法 B：モノレポワークスペース内で直接参照

`packages/saas-copilot/` にエージェントを配置してワークスペースのパイプラインでビルド（`fastagent build`）し、`packages/saas-copilot/package.json` にコンパイル成果物を指す `exports` エントリーを追加します。

```json
{
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "default": "./dist/index.js"
    }
  }
}
```

またはホストアプリから `./dist/index.js` を直接インポートします（[`examples/saas-copilot/server.ts`](../../examples/saas-copilot/server.ts) 参照）。

## 3. CI/CD でリリースゲートを組む

すべての FastAgent CLI コマンドはコーディングエージェントと無人 CI パイプラインの両方で安定動作するよう設計されています。

- 対話端末入力を待ってブロックしません（`--no-input` または非 TTY 自動検出。引数不足は具体的な修正メッセージ付きで `exit 2`）。
- データコマンドは `--json` で構造化 JSON を出力し、決定的な終了コードを返します（`0`: 成功、`1`: 致命エラーまたは漏洩検出、`2`: 使い方不正・入力不足）。

ビルド・テスト・コンテナシークレット検査をゲートする GitHub Actions ワークフロー例：

```yaml
name: Verify & Ship Agent
on: [push, pull_request]

jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "24"
      - run: npm ci
      - run: npm exec -- fastagent info --json
      - run: npm exec -- fastagent build --json
      # コンテナデプロイ設定（`fastagent deploy init`）を同梱している場合に実行:
      - run: npm exec -- fastagent deploy check --json
```

- `fastagent info --json` はエージェント定義を読み取り専用で検証し、モデル・ツール・MCP サーバー・宣言済み `needs()` シークレットを出力します。
- `fastagent build --json` は TypeScript チェックとイミュータブルな `dist/` 出力を行い、`{ dist, name, version, warnings }` を表示します。
- `fastagent deploy check --json` は Docker ビルドコンテキストを検査し、`.env*`、`.fastagent/`、`.state/` がコンテナイメージへ漏洩する恐れがあれば `exit 1` で失敗させます。

## 4. CI でツールを単体テストしプロンプトを評価する

LLM をモックする代わりに 3 層のテストピラミッドを採用してください（モデルをモックしても配線しか検証できず、プロンプトやスキルのリグレッションを見逃します）。

| 層 | 検証内容 | ツールと頻度 |
| --- | --- | --- |
| **1. 静的ゲート** | TypeScript 型、ツール/MCP 宣言、ハーネス互換性、シークレット漏洩 | 毎コミットで `fastagent info --json`、`fastagent build --json`、`fastagent deploy check --json` |
| **2. ツール単体テスト** | スキーマ検証・変換、業務ロジック、`needs()` シークレット、`sessionIdOf()` | 毎コミットで Vitest から `defineTool` をプロセス内直接呼び出し（ネットワーク・ハーネス起動不要） |
| **3. 振る舞い評価（Eval）** | 実モデルに対するプロンプト・スキル・ツール選択品質 | PR または夜間スケジュールで Promptfoo から `fastagent invoke --no-input` を実行 |

### Vitest で `defineTool` と `needs()` を直接単体テスト

`defineTool` はハーネス非依存の `PortableTool` を返すため、`src/tools/*.ts` のすぐ隣に `*.test.ts` を配置でき（`fastagent build` と実行時ディスカバリは `*.test.*` / `*.spec.*` を自動無視）、ハーネスを起動せずツールを直接実行できます。

```ts
// src/tools/workspace-metrics.test.ts
import { expect, it } from "vitest";
import type { ToolInvocationApi } from "@fastagent-sh/fastagent";
import metricsFactory from "./workspace-metrics.ts";

const stubApi: ToolInvocationApi = {
  output: () => {},
  executeTool: async () => ({}),
};

it("validates arguments and reads sessionIdOf without booting a harness", async () => {
  const tool = metricsFactory.build({ TENANT_ID: "acme" });
  const result = await tool.execute({ windowDays: 14 }, stubApi, { sessionId: "sess-1" });
  expect(result.isError).toBeUndefined();
  expect(JSON.parse(result.output?.[0]?.text ?? "{}")).toMatchObject({
    tenantId: "acme",
    sessionId: "sess-1",
    windowDays: 14,
  });
});
```

### Promptfoo によるプロンプト・スキルのリグレッション評価

`fastagent invoke --no-input` を通じて実モデルの振る舞い検証を実行します（シェル・ファイルツールを使う場合は `--sandbox read-only` を付与）。

```yaml
# promptfooconfig.yaml
providers:
  - id: exec:npx @fastagent-sh/fastagent invoke --no-input
prompts:
  - "{{prompt}}"
tests:
  - vars:
      prompt: "Summarize workspace usage for the last 14 days"
    assert:
      - type: contains
        value: "Pro"
      - type: llm-rubric
        value: "Reports active seats and API request limits clearly without inventing metrics"
```

CI シークレットにプロバイダー API キーを登録し、PR や夜間ワークフローで `npx promptfoo eval --ci` を実行してください。

## 5. 人間とコーディングエージェントの共同保守向け設計

エージェントは Markdown のプロンプト/スキルと型付き TypeScript モジュールのみで構成され、ビジュアルキャンバスのエクスポートや独自グラフ DSL を一切持たないため、コーディングエージェント（Claude Code、Codex、Cursor、Pi）もエンジニアとまったく同じループで読み書き・リファクタリング・検証を行えます。

1. `SYSTEM.md`、`skills/<name>/SKILL.md`、または `src/tools/*.ts` を編集する。
2. `fastagent info --json` と `fastagent build --json` で型と設定を検証する。
3. `fastagent invoke --json "..."` で決定的にスモークテストする。
4. PR 作成やリリース前に `fastagent deploy check --json` を実行する。

## 次のステップ

- ビルド済みエージェントパッケージをバックエンドへ組み込む：[組み込みガイド](embedding.md)
- コンテナや待機時スリープ型クラウドサービスへ展開する：[デプロイガイド](deploy.md)
- 全 CLI フラグと終了コード：[CLI リファレンス](cli.md)
