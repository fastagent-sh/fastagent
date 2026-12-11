---
title: シークレットとコンテキストレイヤー
description: "needs() でツールやプロバイダーのシークレットを分離し、updateSecrets() で認証情報をライブローテーション、テナント別の実行時コンテキストレイヤーを重ねる。"
status: current
---

# シークレットとコンテキストレイヤー

[← ドキュメント](README.md) · [English](../secrets.md) · [简体中文](../zh-CN/secrets.md) · **日本語**

FastAgent は、Git 管理下の **イミュータブルなエージェントコード**（`SYSTEM.md`、`AGENTS.md`、`skills/`、`src/tools/`、`fastagent.config.ts`）と、起動時に注入またはライブローテーションされる **実行時シークレットおよびテナント別オーバーレイ** を明確に分離します。

## `needs()` でツール単位のシークレットを宣言

シークレットを読むツールやカスタムモデルプロバイダーは必ず `needs()` でラップします。必須シークレットが欠落している場合、起動時に即座に失敗し、宣言元のファイル名を明示します。

```ts
// src/tools/list-issues.ts
import { defineTool, needs } from "@fastagent-sh/fastagent";

export default needs(
  ["LINEAR_API_KEY", { name: "LINEAR_TEAM", optional: true }],
  ({ LINEAR_API_KEY, LINEAR_TEAM }) =>
    defineTool({
      name: "list_issues",
      description: "List active Linear issues.",
      parameters: { type: "object", properties: {} } as const,
      execute: async () => {
        const res = await fetch("https://api.linear.app/graphql", {
          method: "POST",
          headers: {
            Authorization: LINEAR_API_KEY,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            query: `{ issues(filter: { team: { key: { eq: "${LINEAR_TEAM ?? "ENG"}" } } }) { nodes { id title } } }`,
          }),
        });
        return res.json();
      },
    }),
);
```

> [!WARNING]
> `.env` ファイルを `dist/` やコンテナイメージに同梱しないでください。CI で `fastagent deploy check` を実行し、シークレットファイルや未宣言の環境変数が検出されたらビルドを失敗させてください。

## シークレットのライブローテーション（`updateSecrets`）

組み込みホスト（`openAgent()`）では、シークレットボールトが認証情報をローテーションしたタイミングで `await agent.updateSecrets(nextSecrets)` を呼び出せます。FastAgent は **ストレージロックを解放せず、アクティブな SSE ストリームも切断せずに**、`needs()` ツール、モデルプロバイダーキー、HTTP MCP ヘッダー、および変更のあった `stdio` MCP サーバーをアトミックに更新します。

## ローカル `.env` と本番ホストの違い

- **ローカル開発（`fastagent dev`）：** プロジェクトディレクトリの `.env` を自動読み込みします。
- **本番環境（`openAgent()` または `FASTAGENT_DEPLOYED=1`）：** ローカルの `.env`、`.fastagent/`、`~/.fastagent` は一切読み込みません。`openAgent({ secrets })` またはコンテナ環境変数で明示的に渡します。
- **サンドボックス内ツール：** 子プロセス（`bash`、スキル、`stdio` MCP、クラウドサンドボックス）はホストの `process.env` を一切継承しません。

## 実行時コンテキストレイヤー（`layers`）

テナントごとに別イメージをビルドし直すことなく、単一のコンパイル済み npm 成果物の上に、組織・チーム・ワークスペース単位の指示、スキル、モデルデフォルト、MCP サーバーを実行時に重ねられます。

```json
// ./workspace-eng/layer.json
{
  "id": "team:eng",
  "label": "Engineering Workspace",
  "instructions": ["Include commit SHAs in every root-cause summary."],
  "hideSkills": ["legacy-playbook"],
  "defaults": {
    "model": "anthropic/claude-opus-5-5",
    "maxSteps": 30
  }
}
```

レイヤーは `--layer ./workspace-eng`、`FASTAGENT_LAYERS`、または `openAgent({ layers })` で渡します。マージ順序は **広域から狭域（broadest-to-narrowest）** です（`instructions` は順に追記、`skills`・`mcpServers`・`defaults` は最も狭い指定が優先）。`agent.info().layers` を呼ぶと、シークレット値や指示本文を露出せずにサニタイズ済みのレイヤー構成を確認できます。

## 次のステップ

- ホストとサンドボックスの分離境界は [サンドボックスと分離](sandboxes.md) を確認してください。
- シークレット漏洩を防ぐリリースゲートは [パッケージング・配布・CI/CD](packaging-and-ci.md) を参照してください。
- MCP の `${VAR}` 展開は [MCP サーバー](mcp.md) を参照してください。
