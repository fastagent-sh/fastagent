---
title: 会话、记忆与持久化存储
description: "本地零配置 SQLite，生产直连自有 PostgreSQL（Neon、Supabase、AWS RDS、Cloud SQL），具备单写一致性、会话分叉与压缩能力。"
status: current
---

# 会话、记忆与持久化存储

[← 文档总览](README.md) · [English](../sessions-and-storage.md) · **简体中文** · [日本語](../ja/sessions-and-storage.md)

**本地零配置 SQLite；生产直连你自己的任意 PostgreSQL（BYODB）。**

FastAgent 将每一轮对话、工具结果、审批中断与 Pi Durable `codemode` 状态都存储在计算进程之外——直接写入本地 SQLite 或你现有的 PostgreSQL 数据库，无需额外运维第二套数据库，也无数据锁定。无论进程崩溃、滚动发布还是 `$0` 闲置挂起，会话历史都会自动完整保留。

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

## SQLite 与 PostgreSQL 选型

| 存储引擎 | 适用场景 | 配置方式 |
| --- | --- | --- |
| **SQLite WAL** *（默认）* | 本地开发、CI 测试、单副本 VPS 或挂载 `/data` 卷的 Fly.io | 自动存放在 `<root>/.state/`（独占单写锁） |
| **共享 PostgreSQL** | 无状态容器（Kubernetes / Cloud Run / ECS）、多租户 SaaS 嵌入、零本地磁盘 | 设置 `FASTAGENT_DATABASE_URL` + `FASTAGENT_NAME`，或传入 `openPostgresDatabase()` |

> [!NOTE]
> 多租户宿主可在单个 `openPostgresDatabase()` 连接池上复用数百个活跃租户实例（每租户约 0.3 MB 内存），批量续约并在滚动发布时平滑交接单写所有权，不中断进行中的对话。

## 直连自有 PostgreSQL（Neon、Supabase、AWS RDS）

FastAgent 基于标准 `pg` 连接池（`FASTAGENT_DATABASE_URL`），天然开箱兼容 **Neon**、**Supabase**、**AWS RDS / Aurora**、**Google Cloud SQL**、**Railway Postgres** 与自建 PostgreSQL——直接与现有业务库共存，零额外状态中间件：

```bash
# 兼容任意标准 PostgreSQL 连接串（Neon、Supabase、RDS、Railway、自建）
export FASTAGENT_DATABASE_URL="postgres://user:pass@ep-cool-branch.us-east-2.aws.neon.tech/neondb?sslmode=require"
export FASTAGENT_NAME="support-agent"
npx @fastagent-sh/fastagent start ./dist
```

针对 **AWS RDS / Aurora IAM 动态令牌认证**，`openPostgresDatabase()` 原生支持异步 `password` 回调：

```ts
import { openPostgresDatabase } from "@fastagent-sh/fastagent";

const db = openPostgresDatabase({
  url: process.env.DATABASE_URL!,
  password: async () => process.env.RDS_IAM_TOKEN ?? "",
});
```

## 调用方命名会话（`conversation`）

在 Webhook、Slack 线程或工单系统集成中，可直接向 `agent.invoke()` 传入业务主键作为 `conversation`，无需自行维护会话 ID 映射表：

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

FastAgent 会自动复用 `"ticket:SUP-4821"` 对应的持久会话，首次访问时自动创建。

## 会话分叉与上下文压缩

- **历史分叉（`forkFrom`）：** 调用 `agent.sessions.create({ forkFrom: { sessionId, entryId } })` 可从任意历史节点分叉出新会话；分叉点之前的条目保留原 ID，Pi Durable `codemode` 键值状态也会精确还原到该时间点。
- **上下文压缩（`sessions.compact`）：** 对长会话执行压缩并附带可选保留指令（如“保留全部未关闭 PR 编号与待审批项”），写入持久化的 `compaction` 记录以释放上下文窗口。

## 优雅停机

在收到 `SIGTERM` 时依次调用 `await agent.close()` 与 `await db.close()`，确保在途轮次优雅排空并立即释放单写锁供新副本接管。

## 下一步

- 在现有后端中嵌入多租户 Agent：[嵌入指南](embedding.md)。
- 了解单写一致性与崩溃恢复原理：[技术架构](architecture.md)。
- 配置无状态 PostgreSQL 容器部署：[部署指南](deploy.md)。
