---
title: MCP サーバー
description: "ローカル stdio またはリモート Streamable HTTP MCP サーバーから外部ツールを接続し、シークレット展開・ライブローテーション・HITL 承認を適用する。"
status: current
---

# MCP サーバー

[← ドキュメント](README.md) · [English](../mcp.md) · [简体中文](../zh-CN/mcp.md) · **日本語**

`.mcp.json`、`fastagent.config.ts`、または実行時 [`layers`](secrets.md#実行時コンテキストレイヤーlayers) で、ローカル **stdio** やリモート **Streamable HTTP** の Model Context Protocol（MCP）サーバーから外部ツールを接続できます。検出されたツールは自動的に `mcp__<server>__<tool>` として公開されます。

```ts
// fastagent.config.ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-opus-5-5",
  codemode: true, // オプション: 読み取り専用 MCP 呼び出しを 1 ターンでバッチ実行
  mcpServers: {
    catalog: {
      type: "http", // "streamable-http" も指定可能
      url: "https://mcp.catalog.example.com/mcp",
      headers: {
        Authorization: "Bearer ${CATALOG_SCOPED_TOKEN}",
      },
      requiresApproval: ["send_outreach", "update_crm_record"],
    },
  },
});
```

## 1. リモート Streamable HTTP サーバー

- **HTTPS 必須・リダイレクト拒否：** ループバック以外の URL には `https://` が必須であり、リダイレクトは拒否されるため `Authorization` ヘッダーが別ホストへ漏洩することはありません。
- **シークレット展開とライブローテーション：** `${NAME}` プレースホルダーはインスタンスシークレット（ローカル `.env`、コンテナ環境変数、または `openAgent({ secrets })`）のみから解決されます。`await agent.updateSecrets(nextSecrets)` を呼ぶと接続を落とさずに HTTP MCP ヘッダーをインプレース更新できます（[シークレットとコンテキストレイヤー](secrets.md)）。
- **認証エラー：** HTTP `401` / `403` は起動時に `McpError("authorization_required")` として明示的に失敗します。

> [!NOTE]
> プロジェクトルートの `.mcp.json` / `mcp.json` は `fastagent build` で `dist/` へ同梱され、`fastagent deploy check` で監査されます。エディタのドットファイル（`.cursor/mcp.json`、`.vscode/mcp.json`）はコンテナ可搬性を保つため意図的に無視されます。

## 2. ローカルサーバー（`stdio`）

```ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "openai/gpt-6.2-sol",
  mcpServers: {
    filesystem: {
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "/srv/project"],
      env: { LOG_LEVEL: "info" },
      requiresApproval: ["write_file", "move_file"],
    },
  },
});
```

- シェルを介さずインスタンスの作業ディレクトリで起動され、サニタイズされた最小限のベース環境（`PATH`、`HOME`、temp、locale）と明示宣言された `env` のみを受け取ります。ホストの `process.env` シークレットは一切渡されません。
- `agent.updateSecrets()` の実行時は、解決後の `command`、`args`、または `env` が変化した `stdio` サーバーのみ再起動されます。

## 3. HITL 承認と `codemode` の連携

- **`requiresApproval`：** `requiresApproval: true`（そのサーバーの全ツール）または `requiresApproval: ["tool_a", "tool_b"]` を設定すると、`messages.resolve` で解決されるまで待機 `$0` でターンを一時停止します（[Human-in-the-Loop ガバナンス](human-in-the-loop.md)）。
- **`codemode` グルーピング：** [`codemode`](tools.md#1-ターンツールバッチ実行codemode) が有効な場合、読み取り専用 MCP ツールは `<server>` 配下へグループ化され（`await describeNamespace("catalog")`）、承認必須 MCP ツールはスクリプトから除外されてトップレベル呼び出しとして強制されます。

## 4. プロトコル対応・タイムアウト・スコープ

- **対応範囲：** 自動ネゴシエーション MCP プロトコル（ステートレスな `2026-07-28` とレガシー `initialize` サーバー。プローブを省く場合は `protocol: "2026-07-28"` で固定可能）、**stdio** または **Streamable HTTP** 経由でテキストまたは JSON を返すツール。
- **タイムアウト：** プロトコルプローブ `15 s`、初期接続 `30 s`、ツール呼び出し単位 `60 s`。`sessions.cancel` は MCP サーバーへキャンセルを転送し、クラッシュで中断された呼び出しは盲目的に再実行せず中断として扱います。
- **対象外：** 組み込み MCP OAuth ボールト、resources、prompts、sampling、elicitation、レガシー HTTP+SSE、ツール一覧のライブホットリロード。

## 次のステップ

- 読み取り専用 MCP 呼び出しを 1 ターンでバッチ実行するには [ツールとツールバッチ実行（Codemode）](tools.md) を参照してください。
- 変更系 MCP ツールに承認ゲートを付けるには [Human-in-the-Loop（HITL）ガバナンス](human-in-the-loop.md) を確認してください。
- `${VAR}` シークレット管理とライブローテーションは [シークレットとコンテキストレイヤー](secrets.md) を参照してください。
