---
title: クイックスタート
description: "5 分でゼロから HITL 承認付きの永続 FastAgent サービスを構築し、npm パッケージとしてコンパイルする。"
status: current
---

# クイックスタート

[← ドキュメント](README.md) · [English](../quickstart.md) · [简体中文](../zh-CN/quickstart.md) · **日本語**

5 分でエージェントをスキャフォールドし、モデルプロバイダーへサインインし、Human-in-the-Loop（HITL）承認付きの型付き TypeScript ツールを追加してローカルでライブリロード実行し、本番用の `dist/` 成果物までビルドします。

**前提条件：** Node ≥ 22.22（Node 24/26 LTS 推奨）または Bun ≥ 1.4.4。

> [!NOTE]
> **デプロイ済みエージェントを UI や Edge ルートから呼び出すだけの場合**は、**`npm i @fastagent-sh/client` のみ** をインストールしてください（Node.js 依存ゼロ。呼び出し元には `@fastagent-sh/fastagent` を入れないでください）。

## 1. エージェントフォルダを作成（または既存フォルダを取り込む）

```bash
npm create fastagent@latest my-agent
# または: pnpm create fastagent@latest my-agent
# または: bun create fastagent my-agent
cd my-agent
```

すでに `AGENTS.md`、`SYSTEM.md`、`skills/`、`.mcp.json` がある場合は、そのフォルダ内で `npm create fastagent@latest`（モノレポ内なら `npm create fastagent@latest agents/support`）を実行すると、既存ファイルを上書きせずにそのまま取り込めます。

> [!TIP]
> エージェントプロジェクト内では `npx @fastagent-sh/fastagent <cmd>` または `pnpm exec fastagent <cmd>` を使うか、`npm i -g @fastagent-sh/fastagent` をグローバルインストールしてください（グローバル版は各プロジェクトのローカル版へ自動転送されます）。`npx fastagent` は無関係な別パッケージのため実行しないでください。

## 2. 認証情報とデフォルトモデルを設定

Anthropic、OpenAI、Gemini、DeepSeek などの対応プロバイダーへ対話的にサインインします（あるいは `.env` に API キーを設定するか、[モデルとプロバイダー](models.md) に従ってローカル Ollama / vLLM を指定します）。

```bash
npx @fastagent-sh/fastagent login
```

`fastagent.config.ts` でデフォルトの `model` を設定します（利用可能な `provider/modelId` 一覧は `npx @fastagent-sh/fastagent models` で確認できます）。

```ts
// fastagent.config.ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-opus-5-5",
  codingTools: false, // エージェントがファイルを扱う場合は `true` または `["read", "bash"]` を指定
});
```

最初の永続ターンを実行して動作確認します。

```bash
npx @fastagent-sh/fastagent invoke "Summarize SYSTEM.md in one sentence"
```

## 3. HITL 承認付きの型付きツールを追加

`src/tools/send-credit.ts` を作成します。`src/tools/` 配下のファイルは自動検出されるため手動登録は不要です。`parameters` には JSON Schema（`as const`）または Zod v4 を指定できます（[ツールと Codemode](tools.md)）。

```ts
// src/tools/send-credit.ts
import { defineTool } from "@fastagent-sh/fastagent";

export default defineTool({
  name: "send_credit",
  description: "Grant promotional account credit in USD to a customer.",
  parameters: {
    type: "object",
    properties: {
      email: { type: "string" },
      usd: { type: "number", minimum: 1 },
    },
    required: ["email", "usd"],
    additionalProperties: false,
  } as const,
  requiresApproval: ({ email, usd }) =>
    usd > 25 ? { summary: `Approve $${usd} credit for ${email}`, includeArgs: true } : false,
  async execute({ email, usd }) {
    return `Credited $${usd} to ${email}`;
  },
});
```

`$25` を超えるクレジット付与を実行します。

```bash
npx @fastagent-sh/fastagent invoke --conversation demo "Grant $50 credit to ada@example.com using send_credit"
```

`$50 > $25` のため、`invoke` はターンを永続的に一時停止し（`exit 2`、待機時コンピュート `$0`）、正確な再開コマンドを `stderr` へ出力します。

```text
[tool] send_credit
[interrupt] send_credit: Approve $50 credit for ada@example.com (int_1692a9c7-...)
[fastagent] paused (awaiting_approval): next: fastagent interrupt approve int_1692a9c7-... --session hWbCjihdLPg.3
```

承認を実行するとターンが再開され、処理が完了します（`fastagent` をグローバルインストールしていない場合は先頭に `npx @fastagent-sh/fastagent` を付けてください）。

```bash
npx @fastagent-sh/fastagent interrupt list
npx @fastagent-sh/fastagent interrupt approve <int_id> --session <ses_id>
# stdout -> Approved and credited $50 to ada@example.com.
```

## 4. `dev` でローカル反復開発

```bash
npm run dev
```

`fastagent dev` は [Agent API](agent-api.md) を `http://127.0.0.1:8787` で起動します。
- `SYSTEM.md`、`AGENTS.md`、`skills/`、`prompts/`、`.env` の編集は再起動なしで即時反映されます（`.env` は `updateSecrets()` によりシークレットをインプレース更新）。
- `src/`、`fastagent.config.ts`、`.mcp.json`、`package.json` の編集は実行中ターンの完了後に安全に再起動されます。
- `.env` に `FASTAGENT_API_KEY` を設定し（必要に応じて `--protocols all` を指定）、`@fastagent-sh/client`、`useChat()`、`AG-UI 1.0` UI から直接接続できます。

## 5. 本番向けにコンパイルして検証

```bash
npm run build                                    # 型チェックと標準 npm パッケージ dist/ のビルド
npx @fastagent-sh/fastagent start                # コンパイル済み dist/ を本番モードで起動
```

## 次のステップ

- **プロンプト・ルール・段階的スキルの記述：** [プロンプト・ルール・Agent Skills](prompts-and-skills.md)
- **ツールの追加と 1 ターン `codemode` の有効化：** [ツールとツールバッチ実行（Codemode）](tools.md)
- **モデル・ローカル Ollama/vLLM・シークレット設定：** [モデルとプロバイダー](models.md) · [シークレットとコンテキストレイヤー](secrets.md)
- **OS / クラウドサンドボックスによるシェル・ファイル隔離：** [サンドボックスと分離](sandboxes.md)
- **React `useChat()`、`AG-UI 1.0`、`A2A 1.0` の接続：** [フロントエンド・マルチエージェントプロトコル](protocols.md)
- **Node/Bun 組み込み・コンテナデプロイ：** [組み込みガイド](embedding.md) · [デプロイガイド](deploy.md)
