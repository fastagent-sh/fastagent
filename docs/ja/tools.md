---
title: ツールとツールバッチ実行（Codemode）
description: "defineTool() による型付き TypeScript ツール、JSON Schema / Zod v4 バリデーション、出力上限、オプトインの QuickJS-WASM codemode バッチ実行を解説。"
status: current
---

# ツールとツールバッチ実行（Codemode）

[← ドキュメント](README.md) · [English](../tools.md) · [简体中文](../zh-CN/tools.md) · **日本語**

`src/tools/` 配下で `defineTool()` 定義をデフォルトエクスポートするすべての TypeScript ファイルは、開発・ビルド・実行時に自動検出されます。手動登録は不要です。

```ts
// src/tools/lookup-order.ts
import { defineTool } from "@fastagent-sh/fastagent";

export default defineTool({
  name: "lookup_order",
  description: "Fetch order status and shipping details by order ID.",
  parameters: {
    type: "object",
    properties: {
      orderId: { type: "string" },
    },
    required: ["orderId"],
    additionalProperties: false,
  } as const,
  execute: async ({ orderId }) => {
    const res = await fetch(`https://api.example.com/orders/${encodeURIComponent(orderId)}`);
    if (!res.ok) throw new Error(`Order lookup failed (${res.status})`);
    return res.json();
  },
});
```

## スキーマバリデーション（JSON Schema または Zod v4）

`parameters` にはリテラル JSON Schema（完全な TypeScript 型推論のため `as const` を付与）または任意の Standard JSON Schema v1 対応ライブラリ（**Zod v4**、Valibot、ArkType、Effect Schema）を指定できます。不正なモデル引数は `execute()` 実行前に拒否されます。

> [!TIP]
> ツール内でシークレットが必要な場合は、`process.env` を直接読むのではなく [`needs()`](secrets.md) で `defineTool()` をラップしてください。認証情報を隔離しつつ再起動なしでライブローテーションできます。

## 組み込みコーディングツール

デフォルト（`codingTools: true`）では、設定した[サンドボックス](sandboxes.md)内に隔離された `read`、`write`、`edit`、`bash` が公開されます。

```ts
// fastagent.config.ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-opus-5-5",
  codingTools: false, // 純粋な API / SaaS Copilot ではファイル・シェルツールを無効化
});
```

読み取り専用サブセットだけを公開したい場合は `codingTools: ["read"]` を指定します。`codingTools: true` を使う場合は、`sandbox: "workspace"`（ローカル OS）または `sandbox: "e2b"`（クラウド MicroVM）と組み合わせてください。

## 1 ターン・ツールバッチ実行（`codemode`）

[Pi `piCodemode` · DSH `dshPtc`](../tools.md#single-turn-tool-batching-codemode)

```ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  harness: "pi-durable",
  piCodemode: ["lookup_order"],
});
```

## 次のステップ

- 状態変更ツールに人間承認ゲートを追加するには [Human-in-the-Loop（HITL）ガバナンス](human-in-the-loop.md) を参照してください。
- ツール単位の安全なシークレット宣言は [シークレットとコンテキストレイヤー](secrets.md) を確認してください。
- 外部ツールサーバーとの接続は [MCP サーバー](mcp.md) を参照してください。
