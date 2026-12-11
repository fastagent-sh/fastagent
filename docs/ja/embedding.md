---
title: 組み込みガイド
description: "コンパイル済み FastAgent を Node / Bun バックエンド（Next.js、Hono、Express、Fastify）へプロセス内組み込みし、既存の認証・マルチテナント規則・DB 接続プールを共有する。"
status: current
---

# 組み込みガイド

[← ドキュメント](README.md) · [English](../embedding.md) · [简体中文](../zh-CN/embedding.md) · **日本語**

コンパイル済み FastAgent を Node（`≥ 22.22`）または Bun（`≥ 1.4.4`）のバックエンドへ直接組み込むことで、既存の認証・VPC・共有データベースをそのまま活かしながら、永続セッション、クラッシュ復旧、待機 `$0` の HITL 一時停止、`codemode`、再開可能ストリーミングをすぐ利用できます。

```bash
npm i @fastagent-sh/fastagent
```

まず `fastagent build` でエージェントを SemVer ESM パッケージへコンパイルし（[パッケージング・配布・CI/CD](packaging-and-ci.md)）、ホストバックエンドからインポートします。

## 組み込みパターンの選び方

| シナリオ | 推奨パターン |
| --- | --- |
| **独自認証配下のカスタム API ルートや React UI** | `openAgent()` を呼び出し、[`uiMessageStreamHandler` / `agUiHandler`](protocols.md) または `agent.messages.stream` でストリーミングする。 |
| **1 プロセスでのマルチテナント BYOK / 隔離 SaaS** | 単一の `openPostgresDatabase()` プールをテナント別 `openAgent({ name, database })` ハンドル間で共有する。 |
| **既存 Web サーバー内に完全な `/v1` Agent API をマウント** | `const service = await agent.serve({ apiKeys, protocols: "all" })` を呼び、Next.js / Hono / Express / Fastify に `service.fetch` をマウントする。 |

## 1. エージェントを開く

```ts
import { baseEnv, openAgent } from "@fastagent-sh/fastagent";
import copilot from "@acme/saas-copilot"; // `fastagent build` でビルド済み

const agent = await openAgent(copilot, {
  root: "/var/lib/myapp/copilot",
  secrets: {
    ANTHROPIC_API_KEY: vault.read("anthropic"),
    LINEAR_API_KEY: vault.read("linear"),
  },
  env: baseEnv(process.env),
  codemode: true,
});

// シャットダウン時: 公開中の HTTP エンドポイントをドレインし、ストレージロック/リースを解放
await agent.close();
```

`openAgent(definition, options)` の主要オプション：

- **`root` *（絶対パス。ローカルディスクツールなしで共有 DB を使う場合は省略可能）*：** 作業ディレクトリおよびローカル SQLite ルート（`<root>/.state/`）。共有 PostgreSQL（`database` または `secrets.FASTAGENT_DATABASE_URL`）を使い、**かつ** `codingTools: false` またはリモート[クラウド `sandbox`](sandboxes.md)（ローカル `workspace` フックなし）を構成している場合は `root` を完全に省略できます。
- **`name`：** インスタンス名（共有 PostgreSQL 利用時は必須）。
- **`secrets`：** `needs()`、MCP `${VAR}`、環境変数ベースのモデルキー、クラウドサンドボックスプロバイダーキー、`OTEL_*` 変数の唯一の供給元。`openAgent` はホストの `process.env`、`.env`、`.fastagent/`、`~/.fastagent` を暗黙に読み込みません。
- **`env`：** 子プロセス（`bash`、スキルスクリプト、`stdio` MCP）用のサニタイズ済みベース環境。デフォルトは `{}`。`PATH`、`HOME`、locale、プロキシ変数を渡す場合は `baseEnv(process.env)` を使用します。
- **`model` / `harness` / `sandbox` / `codemode`：** `fastagent.config.ts` に対する実行時上書き。
- **`database`：** `{ url }` または共有 `openPostgresDatabase(...)` ハンドル。
- **`layers`：** 成果物の上へ広域から狭域の順で重ねる読み取り専用[実行時コンテキストレイヤー](secrets.md#実行時コンテキストレイヤーlayers)（`instructions`、`skills`、`hideSkills`、`defaults`、`mcpServers`）。
- **`verifyApproval`：** 一時停止中の `awaiting_approval` 呼び出しを再開する前に実行されるホスト側の承認者権限コールバック（[HITL ガバナンス](human-in-the-loop.md#5-承認者権限と再開前再検証の強制verifyapproval)）。
- **`workspace`：** シングルライター所有権で保護されたオブジェクトストレージ同期フック `{ hydrate?(ctx), flush?(ctx) }`（[サンドボックスと分離](sandboxes.md#5-永続ワークスペース同期フックhydrate-flush)）。

### 1 つの PostgreSQL プール上で複数インスタンスをホストする

| マルチテナントパターン | 選択基準 | 構成方法 |
| --- | --- | --- |
| **共有キー型 SaaS Copilot（`openAgent()` 1 個）** | 全テナントがモデルキー・MCP サーバー・ツールを共有（`codingTools: false`） | プロセスごとに `openAgent()` を **1 つ** 開き、ルート側で `sessionId` 所有権を認可し、ツール内では `await sessionIdOf(api, context)` を参照する。 |
| **BYOK / テナント隔離 SaaS（アクティブテナントごとに `openAgent()` 1 個）** | テナント独自のモデル/MCP キー、カスタム `layers`、厳格な DB 行分離が必要 | 1 つの `openPostgresDatabase()` プールをテナント別 `openAgent({ name, database, layers, secrets })` ハンドルで共有する。 |

```ts
import { baseEnv, openAgent, openPostgresDatabase } from "@fastagent-sh/fastagent";
import copilot from "@acme/saas-copilot";

const db = openPostgresDatabase({ url: process.env.DATABASE_URL! }, { max: 20 });

const tenantA = await openAgent(copilot, {
  name: "tenant-acme", // codingTools: false またはリモートサンドボックス時はローカル `root` 不要
  database: db,
  secrets: { ANTHROPIC_API_KEY: tenantSecrets.anthropic },
  env: baseEnv(process.env),
  layers: [{ id: "workspace:acme-sales", instructions: "Use ACME Sales terminology." }],
});

await tenantA.close(); // tenant-acme のリースのみ解放し、共有 `db` プールは開いたまま維持
await db.close(); // プロセス終了時に一度だけクローズ
```

マルチテナントプールの保証（ホストキャッシュの参考実装は [`examples/saas-copilot/server.ts`](../../examples/saas-copilot/server.ts)）：
- **バッチ化されたリースハートビート：** 数百のアクティブテナントリースの更新（1 ティック最大 500 件）を単一バッチクエリで実行します。
- **無停止ローリング引き継ぎ：** ローリングデプロイやレプリカ切り替え時、アイドル状態の保持者（`!agent.busy()`）はリースタイムアウトを待たず次のティックで所有権を譲り、実行中ターンは中断されません。
- **ホストキャッシュチェックリスト：** テナント単位の並行 `openAgent()` 呼び出しを重複排除し、キャッシュヒット時は `agent.ready()` を同期チェック、`agent.closed` 完了時に退去、長時間アイドル（`!agent.busy()`）のハンドルは TTL/LRU で退去させてください。

## 2. Agent API とライブライフサイクルフック

`LocalAgent` は完全な [Agent API](agent-api.md)（`sessions`、`messages`、`invoke`、`invokeStream`）に加え、運用向けメソッドを提供します。

- **`agent.ready()` / `service.ready()`：** 同期レディネスフラグ（シャットダウン開始と同時に `false`）。
- **`agent.busy()`：** ターンまたはリモートログインフローが実際に動作している間のみ `true`（アイドル時および `awaiting_approval` / `input_required` 停止中は `false`）。
- **`await agent.updateSecrets(nextSecrets)`：** ストレージリースやアクティブな SSE ストリームを落とさずに、`needs()` ツール/プロバイダー、モデル環境キー、HTTP MCP ヘッダー、変更のあった `stdio` MCP プロセスをアトミックにローテーションします。
- **`agent.closed` / `await agent.close()`：** クリーンシャットダウンおよびリース喪失通知。

`@ai-sdk/react` `useChat()`、`AG-UI 1.0`、`A2A 1.0` クライアントへ直接ストリーミングするには、[`uiMessageStreamHandler`、`agUiHandler`、`a2aHandler`](protocols.md) で `agent` をラップします。`read`/`write`/`edit`/`bash` をクラウドサンドボックス（`E2B`、`Vercel`、`Modal`、`OpenSandbox`、`Cloudflare`、またはカスタム `SandboxProvider`）へ委譲するには `openAgent` へ `sandbox` を渡します（[サンドボックスと分離](sandboxes.md)）。

## 3. Web フレームワークへ `service.fetch` をマウントする

```ts
const service = await agent.serve({
  apiKeys: [process.env.AGENT_API_KEY!],
  remoteAuth: true, // オプション: /v1/auth/* を公開
  protocols: "all", // オプション: /v1/{ui-stream,ag-ui,a2a} + /.well-known/agent-card.json を公開
});
const { fetch: handler } = service;
```

`service.fetch` が未読のリクエストストリームを受け取れるよう、JSON ボディパーサーより **前** にマウントしてください。

```ts
// Hono
app.mount("/agent", handler);

// Next.js App Router (app/agent/[...path]/route.ts)
const toAgent = (req: Request) => {
  const url = new URL(req.url);
  url.pathname = url.pathname.slice("/agent".length);
  return handler(new Request(url, req));
};
export { toAgent as GET, toAgent as POST, toAgent as PATCH, toAgent as DELETE };

// Express（express.json() より前に登録）
import { getRequestListener } from "@hono/node-server";
const listener = getRequestListener(handler, { overrideGlobalObjects: false });
app.use("/agent", listener);

// Fastify（カプセル化されたプラグイン内でリクエストストリームを未読のまま保持）
await fastify.register(async (scope) => {
  scope.removeAllContentTypeParsers();
  scope.addContentTypeParser("*", (_req, payload, done) => done(null, payload));
  scope.all("/agent/*", (req, reply) => {
    reply.hijack();
    req.raw.url = req.raw.url!.slice("/agent".length);
    listener(req.raw, reply.raw);
  });
});
```

## 次のステップ

- 組み込みハンドル上で `useChat()`・`AG-UI 1.0`・`A2A 1.0` を接続するには [フロントエンド・マルチエージェントプロトコル](protocols.md) を参照してください。
- 一時停止中 HITL ツールの承認者 RBAC 検証は [Human-in-the-Loop（HITL）ガバナンス](human-in-the-loop.md) を確認してください。
- マルチテナント PostgreSQL プールと 500 テナント実測は [セッション・メモリ・ストレージ](sessions-and-storage.md) および [ベンチマークとコストモデル](benchmarks.md) を参照してください。
