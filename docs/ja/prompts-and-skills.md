---
title: プロンプト・ルール・Agent Skills
description: "プレーンファイルで FastAgent の振る舞いを記述する: ホットリロード対応の SYSTEM.md と AGENTS.md、段階ロードの AAIF skills/、再利用可能なスラッシュプロンプトテンプレート。"
status: current
---

# プロンプト・ルール・Agent Skills

[← ドキュメント](README.md) · [English](../prompts-and-skills.md) · [简体中文](../zh-CN/prompts-and-skills.md) · **日本語**

FastAgent はエージェントへの指示を TypeScript ツールと同じ Git 管理下のプレーンな Markdown ファイルに保ちます。データベース上でプロンプトを編集したり、独自のワークフローグラフ DSL を書いたりする必要はありません。

```text
my-agent/
├── SYSTEM.md                  # コアシステムプロンプト（毎ターン再読み込み）
├── AGENTS.md                  # 常駐運用ルール（AAIF オープン標準）
├── skills/
│   └── refund-policy/
│       └── SKILL.md           # オンデマンドまたは /skill:refund-policy で読み込む段階的スキル
└── prompts/
    └── daily-brief.md         # /daily-brief で呼び出す再利用可能なスラッシュテンプレート
```

## `SYSTEM.md` と `AGENTS.md`

- **`SYSTEM.md`** はエージェントの役割、トーン、制約境界を定義します。
- **`AGENTS.md`** は常駐運用ルールやリポジトリ指示のためのオープンな AAIF 規約に従っており、Claude Code、Codex、Cursor、Pi などのコーディングエージェントが既に理解するファイル形式そのものです。

> [!TIP]
> `fastagent dev` の実行中は、`SYSTEM.md`、`AGENTS.md`、`skills/`、`prompts/` の変更が **サーバー再起動なし** で次のターンから即時反映されます。

## 段階的 Agent Skills（`skills/`）

タスク固有のプレイブックを `skills/<name>/SKILL.md` に配置し、適用条件を YAML フロントマターに記述します。

```markdown
---
name: refund-policy
description: Use when evaluating customer refund or credit requests.
---

# Refund Policy

1. Verify order status with `lookup_order` before proposing any credit.
2. Credits above $25 require manager approval via `send_credit`.
3. Never issue duplicate refunds on already-refunded charges.
```

初期システムプロンプトに入るのはスキル名と短い説明文だけなので、数十個のスキルがあってもトークン負荷は最小限に抑えられます。タスクが一致するとモデルが必要に応じて `SKILL.md` 全文を読み込みます（呼び出し元から `/skill:refund-policy` で明示指定も可能です）。

## スラッシュプロンプトテンプレート（`prompts/`）

Webhook、Cron ジョブ、CLI、チャット UI から繰り返し呼び出したい定型運用ワークフローは `prompts/<name>.md` として作成します。

```bash
# CLI や Cron から prompts/daily-brief.md を呼び出す
npx @fastagent-sh/fastagent invoke --conversation daily-brief "/daily-brief"
```

## テナント別の上書き（`layers`）

1 つのコンパイル済みエージェントパッケージを全顧客で共有しつつ、実行時に [`layers`](secrets.md#実行時コンテキストレイヤーlayers)（`instructions` と `hideSkills`）でワークスペース固有ルールを重ねたり特定スキルを非表示にしたりできます。テナントごとの再ビルドは不要です。

> [!NOTE]
> `fastagent build` は `SYSTEM.md`、`AGENTS.md`、`skills/`、`prompts/` をバージョン付き `dist/` npm パッケージに同梱するため、プロンプト変更も通常の TypeScript コードと同様に Git と CI でロールフォワード・ロールバックできます。

## 次のステップ

- 型付き TypeScript ツールと 1 ターンバッチ実行は [ツールとツールバッチ実行（Codemode）](tools.md) を参照してください。
- 外部ツールサーバーとの連携は [MCP サーバー](mcp.md) を確認してください。
- パッケージ化とリリースゲートは [パッケージング・配布・CI/CD](packaging-and-ci.md) を参照してください。
