---
title: 沙箱与执行隔离
description: "通过正交 SandboxProvider 在 pi-durable 与 dsh 上统一约束 read、write、edit 和 bash：支持容器边界、本地 OS 内核沙箱与 5 大云微虚拟机（E2B、Vercel、Modal、OpenSandbox、Cloudflare）。"
status: current
---

# 沙箱与执行隔离

FastAgent 通过正交的 **`SandboxProvider`** 契约将工具执行隔离与推理循环彻底解耦。所有沙箱模式与云端微虚拟机适配器在 `pi-durable` 和 `@fastagent-sh/harness-dsh` 上行为 100% 一致，切换时无需改动提示词、技能或调用方代码。

## 1. 选择合适的隔离姿态

| 业务场景 | 推荐配置 | 隔离边界 |
| --- | --- | --- |
| **单租户容器 / MicroVM**（Docker、Fly.io、Railway、AWS AgentCore、K8s `agent-sandbox`） | `sandbox: "off"` *（默认）* | 以容器/VM 自身为隔离边界；仍清洗子进程 `process.env` 并保护 `.state`、`.fastagent` 与 `.env*`。 |
| **多租户内嵌 SaaS 助手**（无需任意 Shell / 文件访问） | `codingTools: false` | 彻底移除 `read`、`write`、`edit`、`bash`；自定义 `defineTool` 通过 `sessionIdOf()` 做租户鉴权。 |
| **本地开发或单机内核限制**（macOS / Linux） | `sandbox: "workspace"` 或 `"read-only"` | 规范化 `realpath` 路径限制 + OS 内核沙箱（macOS `sandbox-exec` Seatbelt；Linux `bwrap` 或 `landlock-run`），不可用时默认拒绝启动（fail-closed）。 |
| **多租户云端编码 / Shell Agent**（执行不可信代码） | `sandbox: "e2b"` / `"vercel"` / `"modal"` / `"opensandbox"` / `"cloudflare"` / `"sandboxplease"`（或 `:read-only`） | 按实例分配远程 Firecracker MicroVM 或隔离容器；宿主机密钥与 `.env*` 绝不进入沙箱。 |

优先级（从高到低）：

```text
--sandbox / openAgent({ sandbox }) > FASTAGENT_SANDBOX > fastagent.config.ts 中的 sandbox > "off"
```

## 2. 本地 OS 内核沙箱（`workspace` 与 `read-only`）

无需任何云账号即可在 macOS 或 Linux 上开启内核级限制：

```bash
fastagent dev --sandbox workspace
fastagent invoke "Audit dependencies for CVEs" --sandbox read-only
```

- **`workspace`：** 允许读写 `workdir` 内文件，拦截符号链接越界（`..`），保护 `.state`、`.fastagent`、`.env`，以只读方式挂载 `skills/`（及运行时 `--layer` 技能目录），并在 `sandbox-exec` / `bwrap` / `landlock-run` 中运行 `bash`。
- **`read-only`：** 允许 `read` 与只读 `bash` 检查，拒绝 `write`、`edit` 及一切文件写入。
- **Fail-closed 启动探测：** 在缺少用户命名空间的非特权 Linux 容器（无可用 `bwrap` 且未安装 `landlock-run`）中启用本地 OS 沙箱时，启动会直接返回清晰的单行 `SandboxError` 而绝不裸奔——容器内应使用默认 `sandbox: "off"` 或云端 `SandboxProvider`。

## 3. 云端 MicroVM 沙箱（`@fastagent-sh/fastagent/sandboxes/*`）

内置的 6 个云端沙箱适配器均作为零运行时依赖子入口发布，厂商 SDK 均为可选 `peerDependencies`——只需按需安装所选厂商包：

| 配置标识 | 子路径入口 | 可选 Peer 依赖 | 控制面密钥变量 |
| --- | --- | --- | --- |
| `"e2b"` / `"e2b:read-only"` | `@fastagent-sh/fastagent/sandboxes/e2b` | `e2b@^2.0.0` | `E2B_API_KEY` |
| `"vercel"` / `"vercel:read-only"` | `@fastagent-sh/fastagent/sandboxes/vercel` | `@vercel/sandbox@^5.0.0` | `VERCEL_OIDC_TOKEN` *（或 `VERCEL_TOKEN` + `VERCEL_TEAM_ID` + `VERCEL_PROJECT_ID`）* |
| `"modal"` / `"modal:read-only"` | `@fastagent-sh/fastagent/sandboxes/modal` | `modal@^0.12.0` | `MODAL_TOKEN_ID`、`MODAL_TOKEN_SECRET` *（可选 `MODAL_ENVIRONMENT`）* |
| `"opensandbox"` / `"opensandbox:read-only"` | `@fastagent-sh/fastagent/sandboxes/opensandbox` | `@alibaba-group/opensandbox@^1.3.0` | `OPEN_SANDBOX_API_KEY`、`OPEN_SANDBOX_DOMAIN` |
| `"sandboxplease"` / `"sandboxplease:read-only"` | `@fastagent-sh/fastagent/sandboxes/sandboxplease` | `sandboxplease@^0.5.0` | `SANDBOXPLEASE_API_KEY`（可选 `SANDBOXPLEASE_BASE_URL`） |
| `"cloudflare"` / `"cloudflare:read-only"` | `@fastagent-sh/fastagent/sandboxes/cloudflare` | `@cloudflare/sandbox@^1.0.0` *（仅 Worker 端需要）* | `CLOUDFLARE_SANDBOX_URL`、`CLOUDFLARE_SANDBOX_TOKEN` |

### CLI 或声明式配置

```bash
npm install e2b
# 在 .env 中设置 E2B_API_KEY 后运行：
fastagent dev --sandbox e2b
fastagent invoke "Run tests and summarize failures" --sandbox e2b:read-only
```

```ts
// fastagent.config.ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-sonnet-4-6",
  sandbox: {
    provider: "e2b",
    mode: "workspace",
    options: { template: "base", timeoutMs: 300_000 },
  },
});
```

### 嵌入模式编程调用（`openAgent`）

```ts
import { baseEnv, openAgent } from "@fastagent-sh/fastagent";
import { createE2bSandboxProvider } from "@fastagent-sh/fastagent/sandboxes/e2b";
import coder from "@acme/coding-agent";

const agent = await openAgent(coder, {
  name: "tenant-acme",
  database: sharedPg, // 纯 PostgreSQL + 远程云沙箱无需传本地 `root` 目录！
  secrets: { ANTHROPIC_API_KEY: vault.read("anthropic") },
  env: baseEnv(process.env),
  sandbox: createE2bSandboxProvider({
    apiKey: vault.read("e2b-platform-key"), // 或按租户在 secrets 中传入 E2B_API_KEY
    template: "base",
    timeoutMs: 300_000,
  }),
});
```

### Cloudflare Sandbox 1.0 Worker 网关

Node/Bun 宿主可通过带鉴权的 Cloudflare Worker HTTP 网关驱动 Cloudflare Sandbox 容器（Node/Bun 端无需安装 `@cloudflare/sandbox`）：

```ts
// Cloudflare Worker 入口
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

在 `.env` 或 `openAgent({ secrets })` 中配置 `CLOUDFLARE_SANDBOX_URL` 与 `CLOUDFLARE_SANDBOX_TOKEN`，并指定 `sandbox: "cloudflare"` 即可。

### SandboxPlease

SandboxPlease 通过一个 API Key 在多个上游提供商（E2B、Blaxel、Fly.io Sprites、Northflank、Tensorlake、onshore.sh 等，以及使用自有密钥的 Daytona 与 Modal）上启动沙箱。`sandbox`、`size`、`template` 与路由偏好 `provider` 原样传给 `sandboxes.create`：

```ts
import { createSandboxPleaseSandboxProvider } from "@fastagent-sh/fastagent/sandboxes/sandboxplease";

const sandbox = createSandboxPleaseSandboxProvider({
  size: "small",
  provider: { only: ["e2b"], allow_fallbacks: false },
  timeoutMs: 600_000,
});
```

该 SDK 没有 stat、mkdir、remove、rename 接口，因此适配器在沙箱内执行 `stat`、`find`、`mkdir`、`rm` 与 `mv`（镜像需包含 GNU coreutils 与 findutils，默认基础镜像已具备）。被中止的 `exec` 会立即返回，但远端命令会继续运行，直到其 `timeoutMs`（向上取整到秒）到期或会话关闭并销毁沙箱。

## 4. 控制面与数据面密钥严格隔离

所有远程 `SandboxProvider` 均强制执行三层多租户防泄漏边界：
1. **同步工作区自动剔除敏感文件：** `syncWorkspace: true`（默认）上传初始工作区时，无条件排除 `.env`、`.env.*`（保留 `.env.example`）、`.fastagent/`、`.state/`、`.git/` 与 `node_modules/`。
2. **控制面凭据绝不进入沙箱进程：** `E2B_API_KEY`、`VERCEL_OIDC_TOKEN`、`MODAL_TOKEN_SECRET`、模型密钥及数据库 URL 仅用于宿主机控制面 API 调用，**绝不**注入远程 `bash` `exec` 环境变量。
3. **多租户默认拒绝宿主机环境回退：** 在 `openAgent()` 与 CLI 下，云沙箱仅从显式 `options`（平台共享密钥）或 `openAgent({ secrets })` / `.env`（租户 BYOK）读取凭据；缺失时立即抛出 `SandboxError("unavailable")`，绝不静默回退读取宿主机全局 `process.env` 或 `~/.modal.toml`。

## 5. 工作区持久化生命周期钩子（`hydrate` 与 `flush`）

将临时容器目录与对象存储（S3 / R2 / GCS）同步时，可在 `openAgent()` 中配置单写租约保护下的 `workspace` 钩子：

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

- `hydrate` 在成功获取 SQLite/PostgreSQL 单写租约后、恢复未完成轮次前执行一次。
- `flush` 在活跃轮次归于空闲后及正常 `agent.close()` 释放租约前执行；一旦进程丢失 PostgreSQL 单写租约（`leaseFenceBroken`），`flush` 会被自动拦截跳过，杜绝僵尸实例覆盖新实例的文件。

## 6. 自定义 `SandboxProvider`

通过 `@fastagent-sh/fastagent/harness` 导出的 `createRemotePathRouter`、`collectStageableFiles` 与 `formatPosixCommand`，可快速接入自研 K8s 沙箱池、Daytona 或内部 Firecracker 集群：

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
    // 使用 ctx.secrets?.ACME_POOL_TOKEN 申请微虚拟机并上传 `files`，
    // 返回基于 `router` 与 `formatPosixCommand(...)` 的 `SandboxSession`。
    return session;
  },
};
```
