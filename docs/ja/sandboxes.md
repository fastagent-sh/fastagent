---
title: サンドボックスと分離
description: "差し替え可能な SandboxProvider 契約により、コンテナ境界・ローカル OS サンドボックス・組み込みクラウド・カスタムプロバイダーを通じて read/write/edit/bash を全ハーネス共通仕様で隔離する。"
status: current
---

# サンドボックスと分離

[← ドキュメント](README.md) · [English](../sandboxes.md) · [简体中文](../zh-CN/sandboxes.md) · **日本語**

FastAgent はツール実行の隔離をエージェントループから切り離し、単一の差し替え可能契約 **`SandboxProvider`** に統一しています。すべてのサンドボックスモード、組み込みクラウドアダプター、カスタムプロバイダーは、プロンプト・スキル・呼び出し元コードを変更せずに `pi-durable` と `@fastagent-sh/harness-dsh` で同一に動作します。

## 1. 適切な隔離姿勢を選ぶ

| ワークロード | 推奨設定 | 強制境界 |
| --- | --- | --- |
| **単一テナントコンテナ / 隔離 VM**（Docker、Fly.io、Railway、AWS AgentCore、K8s `agent-sandbox`） | `sandbox: "off"` *（デフォルト）* | コンテナ / VM 境界。FastAgent 側でも子プロセスからホスト `process.env` を除去し、`.state`、`.fastagent`、`.env*` を保護。 |
| **マルチテナント組み込み SaaS Copilot**（任意シェル・ファイルアクセス不要） | `codingTools: false` | `read`、`write`、`edit`、`bash` を完全に無効化。カスタム `defineTool` が `sessionIdOf()` でテナントスコープを強制。 |
| **ローカル開発・単一ホスト隔離**（macOS / Linux） | `sandbox: "workspace"` または `"read-only"` | `realpath` 正規化パス隔離 + OS カーネルシェルサンドボックス（macOS は `sandbox-exec` Seatbelt、Linux は `bwrap` または `landlock-run`）。利用不可時は起動拒否。 |
| **マルチテナント・クラウドコーディング / シェルエージェント**（信頼できないコード実行） | `sandbox: "e2b"` / `"vercel"` / `"modal"` / `"opensandbox"` / `"cloudflare"`（または `:read-only`） | インスタンスごとの使い捨てリモート隔離サンドボックス。ホストシークレットや `.env*` はサンドボックスへ一切入らない。 |

優先順位（高い順）：

```text
--sandbox / openAgent({ sandbox }) > FASTAGENT_SANDBOX > sandbox in fastagent.config.ts > "off"
```

## 2. ローカル OS カーネルサンドボックス（`workspace` と `read-only`）

クラウドアカウントなしで macOS / Linux 上に隔離実行できます。

```bash
fastagent dev --sandbox workspace
fastagent invoke "Audit dependencies for CVEs" --sandbox read-only
```

- **`workspace`：** `workdir` 内の読み書きを許可しつつシンボリックリンク脱出（`..`）を阻止し、`.state`・`.fastagent`・`.env` を保護、`skills/`（および実行時 `--layer` スキルディレクトリ）を読み取り専用マウントして macOS `sandbox-exec` または Linux `bubblewrap`（`bwrap`）/ `landlock-run` 内で `bash` を実行します。
- **`read-only`：** `read` と読み取り専用 `bash` 検査のみ許可し、`write`、`edit`、ファイルシステム書き込みを拒否します。
- **フェイルクローズ起動：** FastAgent は起動時に OS サンドボックスの利用可否を非同期プローブします。`bwrap` 用の user namespace や `landlock-run` がない非特権 Linux コンテナ内では無隔離で走らせず、1 行の `SandboxError` で明示失敗します。その場合はコンテナ隔離に委ねる `sandbox: "off"` か、クラウド `SandboxProvider` を使用してください。

## 3. クラウド MicroVM サンドボックス（`@fastagent-sh/fastagent/sandboxes/*`）

5 つの組み込みクラウドサンドボックスアダプターはすべて `@fastagent-sh/fastagent` のゼロランタイム依存サブパスとして提供され、ベンダー SDK は任意の `peerDependencies` です。**利用する SDK のみ** インストールしてください。

| プロバイダー指定 | サブパス | 任意ピアパッケージ | プロバイダーシークレット |
| --- | --- | --- | --- |
| `"e2b"` / `"e2b:read-only"` | `@fastagent-sh/fastagent/sandboxes/e2b` | `e2b@^2.0.0` | `E2B_API_KEY` |
| `"vercel"` / `"vercel:read-only"` | `@fastagent-sh/fastagent/sandboxes/vercel` | `@vercel/sandbox@^5.0.0` | `VERCEL_OIDC_TOKEN` *（または `VERCEL_TOKEN` + `VERCEL_TEAM_ID` + `VERCEL_PROJECT_ID`）* |
| `"modal"` / `"modal:read-only"` | `@fastagent-sh/fastagent/sandboxes/modal` | `modal@^0.12.0` | `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET` *（任意 `MODAL_ENVIRONMENT`）* |
| `"opensandbox"` / `"opensandbox:read-only"` | `@fastagent-sh/fastagent/sandboxes/opensandbox` | `@alibaba-group/opensandbox@^1.3.0` | `OPEN_SANDBOX_API_KEY`, `OPEN_SANDBOX_DOMAIN` |
| `"cloudflare"` / `"cloudflare:read-only"` | `@fastagent-sh/fastagent/sandboxes/cloudflare` | `@cloudflare/sandbox@^1.0.0` *（Worker 側のみ）* | `CLOUDFLARE_SANDBOX_URL`, `CLOUDFLARE_SANDBOX_TOKEN` |

### 宣言的設定または CLI

```bash
npm install e2b
# .env に E2B_API_KEY を設定して実行:
fastagent dev --sandbox e2b
fastagent invoke "Run the test suite and summarize failures" --sandbox e2b:read-only
```

または `fastagent.config.ts` で指定します。

```ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-opus-5-5",
  sandbox: {
    provider: "e2b",
    mode: "workspace", // または "read-only"
    options: {
      template: "base",
      timeoutMs: 300_000,
    },
  },
});
```

### プログラムからの組み込み（`openAgent`）

```ts
import { baseEnv, openAgent } from "@fastagent-sh/fastagent";
import { createE2bSandboxProvider } from "@fastagent-sh/fastagent/sandboxes/e2b";
import coder from "@acme/coding-agent";

const agent = await openAgent(coder, {
  name: "tenant-acme",
  database: sharedPg, // 共有 DB + リモートサンドボックスならローカル `root` ディレクトリ不要
  secrets: {
    ANTHROPIC_API_KEY: vault.read("anthropic"),
  },
  env: baseEnv(process.env),
  sandbox: createE2bSandboxProvider({
    apiKey: vault.read("e2b-platform-key"), // またはテナント別に `secrets` へ E2B_API_KEY を渡す
    template: "base",
    timeoutMs: 300_000,
  }),
});
```

### Cloudflare Sandbox 1.0 Worker ゲートウェイ

認証付き Cloudflare Worker ゲートウェイ経由で Node / Bun FastAgent ホストを Cloudflare Sandbox コンテナへ接続できます（Node / Bun ホスト側に `@cloudflare/sandbox` 依存は不要）。

```ts
// Cloudflare Worker エントリーポイント（@cloudflare/sandbox をインストール）
import { cloudflareSandboxWorkerHandler } from "@fastagent-sh/fastagent/sandboxes/cloudflare";

export default {
  fetch: (request: Request, env: Env) =>
    cloudflareSandboxWorkerHandler({
      apiKey: env.SANDBOX_GATEWAY_TOKEN,
      getSandbox: ({ sessionId }) => {
        const id = env.SANDBOX_DO.idFromName(sessionId);
        return { id: sessionId, container: env.SANDBOX_DO.get(id) };
      },
    })(request),
};
```

`.env` または `openAgent({ secrets })` に `CLOUDFLARE_SANDBOX_URL` と `CLOUDFLARE_SANDBOX_TOKEN` を設定し、`sandbox: "cloudflare"` を指定します（Worker 内に同居する場合は HTTP ホップなしで `createCloudflareSandboxProvider` へ `createContainer` を直接渡せます）。

## 4. ランタイムとサンドボックスのシークレット分離

すべてのリモート `SandboxProvider` は 3 つのマルチテナント・シークレット境界を強制します。
1. **`.env*`・状態ファイルを一切ステージングしない：** ワークスペースステージング（既定 `syncWorkspace: true`）は `.env`、`.env.*`（`.env.example` を除く）、`.fastagent/`、`.state/`、`.git/`、`node_modules/` を無条件に除外してコピーします。
2. **ランタイムキーはサンドボックスコマンドへ入らない：** プロバイダー認証情報（`E2B_API_KEY`、`VERCEL_OIDC_TOKEN`、`MODAL_TOKEN_SECRET`、`CLOUDFLARE_SANDBOX_TOKEN`、モデル API キー、`FASTAGENT_DATABASE_URL`）はホスト側 SDK 呼び出しの認証のみに使われ、リモート `bash` の `exec` 環境へは **一切注入されません**。
3. **明示的なマルチテナント認証情報（ホストフォールバックなし）：** `openAgent()` および CLI では、クラウドプロバイダーは明示的な `options`（共有プラットフォームキー）または `openAgent({ secrets })` / `.env`（テナント BYOK）からのみ認証情報を読み取ります。どちらも指定されない場合、テナントをまたいでホストの `process.env` や `~/.modal.toml` を暗黙読み込みせず、`SandboxError("unavailable")` で起動を拒否します。

## 5. 永続ワークスペース同期フック（`hydrate` & `flush`）

使い捨てコンテナやローカル作業ディレクトリをオブジェクトストレージ（S3 / R2 / GCS）と組み合わせる場合は、`openAgent()` へ `workspace` フックを渡します。

```ts
const agent = await openAgent(coder, {
  root: "/tmp/workspaces/tenant-acme",
  name: "tenant-acme",
  database: sharedPg,
  secrets: { ANTHROPIC_API_KEY: key },
  workspace: {
    async hydrate({ name, workdir }) {
      await s3SyncDown(`s3://agent-workspaces/${name}/`, workdir);
    },
    async flush({ name, workdir }) {
      await s3SyncUp(workdir, `s3://agent-workspaces/${name}/`);
    },
  },
});
```

- `hydrate` はシングルライターストレージロック/リースを取得した **後**、ターン再開前に一度だけ実行されます。
- `flush` はアクティブターンがアイドルへ落ち着いた後、さらにクリーンな `agent.close()` の所有権解放前にもう一度実行されます。
- **古いライターからの保護：** 停止したプロセスがシングルライターリースを失った場合、`flush` は自動的にスキップされるため、古いコンテナが新しいインスタンスのワークスペースを上書きすることはありません。

## 6. カスタム `SandboxProvider` を構築する

`@fastagent-sh/fastagent/harness` を使って社内の Kubernetes プール、Daytona、Firecracker フリートをラップできます。

```ts
import {
  type SandboxProvider,
  collectStageableFiles,
  createRemotePathRouter,
  formatPosixCommand,
} from "@fastagent-sh/fastagent/harness";

export const customPoolProvider: SandboxProvider = {
  name: "acme-pool",
  secretNames: ["ACME_POOL_TOKEN"],
  async open(ctx) {
    const remoteWorkdir = "/workspace";
    const router = createRemotePathRouter({
      hostWorkdir: ctx.workdir,
      remoteWorkdir,
      mode: ctx.mode,
      ...(ctx.protectedPaths === undefined ? {} : { hostProtectedPaths: ctx.protectedPaths }),
    });
    const files = await collectStageableFiles(ctx.workdir, remoteWorkdir);
    // ctx.secrets?.ACME_POOL_TOKEN を使って VM を確保し、`files` をステージングして、
    // パス検証を `router` へ委譲し、シェル引数を `formatPosixCommand(...)` で整形する `SandboxSession` を返す
    return session;
  },
};
```

## 次のステップ

- `needs()` によるツール・プロバイダー認証情報の分離は [シークレットとコンテキストレイヤー](secrets.md) を参照してください。
- 秒単位課金クラウドサンドボックスと全体 MicroVM の TCO 比較は [ベンチマークとコストモデル](benchmarks.md) を確認してください。
- ローカル `bwrap` / `sandbox-exec` やクラウド認証エラーの対処は [トラブルシューティング](troubleshooting.md) を参照してください。
