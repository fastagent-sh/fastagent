---
title: セッション・メモリ・ストレージ
description: "ローカルでは設定不要の SQLite、本番では Bring Your Own PostgreSQL（Neon、Supabase、AWS RDS、Cloud SQL）でシングルライター整合性とフォークを実現する。"
status: current
---

# セッション・メモリ・ストレージ

[← ドキュメント](README.md) · [English](../sessions-and-storage.md) · [简体中文](../zh-CN/sessions-and-storage.md) · **日本語**

**ローカルでは設定不要の SQLite。本番では Bring Your Own PostgreSQL。**

FastAgent はすべての会話ターン、ツール結果、承認割り込み、Pi Durable `codemode` スクラッチパッドをコンピュートプロセスの外、つまり自身の SQLite ファイルまたは既存の PostgreSQL データベースに保存します。別の専用 DB もベンダーロックインも不要で、セッションはクラッシュ・デプロイ・待機 `$0` のコンテナ停止をまたいで自動的に生き残ります。

```ts
import { openAgent, openPostgresDatabase } from "@fastagent-sh/fastagent";
import supportAgent from "@acme/support-agent";

const db = openPostgresDatabase({ url: process.env.DATABASE_URL! }, { max: 20 });

const agent = await openAgent(supportAgent, {
  name: "tenant-acme",
  database: db,
  secrets: { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY! },
});
```

## SQLite と PostgreSQL の使い分け

| ストレージ | 適用シーン | 設定方法 |
| --- | --- | --- |
| **SQLite WAL** *（デフォルト）* | ローカル開発、CI テスト、単一レプリカ VPS、`/data` ボリューム付き Fly.io | `<root>/.state/` 配下に自動生成（`EXCLUSIVE` シングルライターロック） |
| **共有 PostgreSQL** | ステートレスコンテナ（Kubernetes / Cloud Run / ECS）、マルチテナント SaaS 組み込み、ローカルディスクなし | `FASTAGENT_DATABASE_URL` + `FASTAGENT_NAME` を設定、または `openPostgresDatabase()` を渡す |

> [!NOTE]
> マルチテナントホストは単一の `openPostgresDatabase()` プール上で数百のアクティブテナントインスタンス（1 テナントあたり約 0.3 MB メモリ）を多重化できます。アクティブインスタンスは 1 回のクエリでリース更新をまとめ、ローリングデプロイ時も実行中ターンを落とさずに所有権を安全に引き継ぎます。

## Bring Your Own PostgreSQL（Neon、Supabase、AWS RDS）

FastAgent は標準の `pg` プール（`FASTAGENT_DATABASE_URL`）で接続するため、**Neon**、**Supabase**、**AWS RDS / Aurora**、**Google Cloud SQL**、**Railway Postgres**、セルフホスト PostgreSQL ですぐ動作します。既存のアプリ DB を共有でき、追加の状態管理サービスを運用する必要はありません。

```bash
# 標準の PostgreSQL 接続文字列であればどれでも動作（Neon、Supabase、RDS、Railway、セルフホスト）
export FASTAGENT_DATABASE_URL="postgres://user:pass@ep-cool-branch.us-east-2.aws.neon.tech/neondb?sslmode=require"
export FASTAGENT_NAME="support-agent"
npx @fastagent-sh/fastagent start ./dist
```

**AWS RDS / Aurora IAM 認証**（短命なローテーション・トークン）を使う場合は、`openPostgresDatabase()` に非同期 `password` コールバックを渡します。

```ts
import { openPostgresDatabase } from "@fastagent-sh/fastagent";

const db = openPostgresDatabase({
  url: process.env.DATABASE_URL!,
  password: async () => process.env.RDS_IAM_TOKEN ?? "",
});
```

## 呼び出し元指定の会話キー（`conversation`）

Webhook、Slack スレッド、サポートチケットなどでは、FastAgent のセッション ID を自前で管理する代わりに安定した `conversation` 文字列を `agent.invoke()` へ渡せます。

```ts
const reply = await agent.invoke(
  {
    conversation: "ticket:SUP-4821",
    content: "Summarize customer refund eligibility.",
    idempotencyKey: "webhook:evt_9912",
  },
  { wait: 120 },
);
```

FastAgent は `"ticket:SUP-4821"` に紐づく既存セッションを自動再利用し、初回のみ自動で新規作成します。

## フォークとコンテキストコンパクション

- **分岐（`forkFrom`）：** `agent.sessions.create({ forkFrom: { sessionId, entryId } })` を呼ぶと、過去の任意エントリから会話を分岐できます。分岐点までのエントリは元の ID を保持し、Pi Durable `codemode` の key-value 状態もその時点の状態へ正確に復元されます。
- **コンパクション（`sessions.compact`）：** 長くなった会話を任意の `instructions`（例：`"Preserve all open PR numbers and pending approvals"`）付きで要約圧縮し、永続 `compaction` エントリを書き込んでコンテキストウィンドウの空きを確保できます。

## クリーンシャットダウン

`SIGTERM` 受信時は必ず `await agent.close()`（組み込み時はさらに `await db.close()`）を呼び出し、実行中ターンをドレインして後続レプリカのためにシングルライターロックを即時解放してください。

## 次のステップ

- バックエンドへのマルチテナント組み込みは [組み込みガイド](embedding.md) を参照してください。
- シングルライターリースとクラッシュ復旧の仕組みは [技術アーキテクチャ](architecture.md) を確認してください。
- ステートレス PostgreSQL コンテナの構築は [デプロイガイド](deploy.md) を参照してください。
