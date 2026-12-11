---
title: 嵌入指南
description: "在 Node 或 Bun 后端（Next.js、Hono、Express、Fastify）中直接嵌入编译后的 FastAgent，复用自有鉴权体系、多租户规则与数据库连接池。"
status: current
---

# 嵌入指南

[← 文档总览](README.md) · [English](../embedding.md) · **简体中文** · [日本語](../ja/embedding.md)

将编译后的 FastAgent 直接嵌入 Node（`≥ 22.22`）或 Bun（`≥ 1.4.4`）后端，在完整保留你自己的用户鉴权、VPC 与共享数据库的同时，开箱获得持久化会话、崩溃恢复、`$0` 空闲 HITL 暂停、`codemode` 与断线可续传事件流。

```bash
npm i @fastagent-sh/fastagent
```

先通过 `fastagent build` 将 Agent 编译为 SemVer ESM 软件包（见[打包、分发与 CI/CD](packaging-and-ci.md)），再在后端服务中直接导入。

## 选择嵌入模式

| 场景 | 推荐模式 |
| --- | --- |
| **在自有路由 / React 前端后接入** | 调用 `openAgent()`，配合 [`uiMessageStreamHandler` / `agUiHandler`](protocols.md) 或 `agent.messages.stream` 输出。 |
| **单进程托管多租户 BYOK / 隔离实例** | 用 `openPostgresDatabase()` 创建共享连接池，传给各租户的 `openAgent({ name, database })`。 |
| **在现有 Web 服务内挂载标准 `/v1` Agent API** | 调用 `const service = await agent.serve({ apiKeys, protocols: "all" })`，将 `service.fetch` 挂载到 Next.js、Hono、Express 或 Fastify。 |

## 1. 打开 Agent

```ts
import { baseEnv, openAgent } from "@fastagent-sh/fastagent";
import copilot from "@acme/saas-copilot"; // 由 `fastagent build` 编译生成

const agent = await openAgent(copilot, {
  root: "/var/lib/myapp/copilot",
  secrets: {
    ANTHROPIC_API_KEY: vault.read("anthropic"),
    LINEAR_API_KEY: vault.read("linear"),
  },
  env: baseEnv(process.env),
  codemode: true,
});

// 停机时排空 HTTP 端点并释放存储锁/租约
await agent.close();
```

`openAgent(definition, options)` 关键选项：

- **`root` *（绝对路径；使用共享数据库且无需本地磁盘工具时可省略）*：** 工作目录与本地 SQLite 根目录（`<root>/.state/`）。当配置了共享 PostgreSQL（`database` 或 `secrets.FASTAGENT_DATABASE_URL`）**且**满足 `codingTools: false` 或配置了远程[云端 `sandbox`](sandboxes.md)（未配本地 `workspace` 钩子）时，可完全省略 `root`。
- **`name`：** 实例标识名（使用共享 PostgreSQL 时必填）。
- **`secrets`：** `needs()`、MCP `${VAR}`、模型环境变量密钥、云沙箱厂商凭据及 `OTEL_*` 变量的唯一来源；`openAgent` **绝不**隐式读取宿主机 `process.env`、`.env`、`.fastagent/` 或 `~/.fastagent`。
- **`env`：** 子进程（`bash`、技能脚本、`stdio` MCP）的清洗基础环境，默认为空；传 `baseEnv(process.env)` 注入标准 `PATH`、`HOME`、语言区域与代理变量。
- **`model` / `harness` / `sandbox` / `codemode`：** 覆盖 `fastagent.config.ts` 中的对应配置。
- **`database`：** `{ url }` 或 `openPostgresDatabase(...)` 共享池句柄。
- **`layers`：** 按从宽到窄顺序叠加的只读[运行时上下文层](configuration.md#运行时上下文层layers)。
- **`verifyApproval`：** 唤醒 `awaiting_approval` 工具调用前的宿主权限校验钩子（见 [HITL（人类在环）治理](human-in-the-loop.md#5-唤醒前权限与策略二次重检verifyapproval)）。
- **`workspace`：** 受单写一致性保护的 `{ hydrate?(ctx), flush?(ctx) }` 对象存储同步钩子（见[沙箱与执行隔离](sandboxes.md#5-工作区持久化生命周期钩子hydrate-与-flush)）。

### 在单一 PostgreSQL 连接池上托管多实例

| 多租户模式 | 适用条件 | 接线方式 |
| --- | --- | --- |
| **共享密钥 SaaS 助手（单 `openAgent()`）** | 所有租户共享模型密钥、MCP 与工具定义（`codingTools: false`） | 每进程打开**一个** `openAgent()`，在路由层校验 `sessionId` 归属，工具内通过 `await sessionIdOf(api, context)` 识别租户。 |
| **BYOK / 租户级隔离 SaaS（每活跃租户一个 `openAgent()`）** | 租户自带密钥、专属 `layers` 或要求数据库实例级行隔离 | 用 `openPostgresDatabase()` 创建单一连接池，传给每个 `openAgent({ name, database, layers, secrets })`。 |

```ts
import { baseEnv, openAgent, openPostgresDatabase } from "@fastagent-sh/fastagent";
import copilot from "@acme/saas-copilot";

const db = openPostgresDatabase({ url: process.env.DATABASE_URL! }, { max: 20 });

const tenantA = await openAgent(copilot, {
  name: "tenant-acme", // codingTools: false 或远程云沙箱下无需本地 root！
  database: db,
  secrets: { ANTHROPIC_API_KEY: tenantSecrets.anthropic },
  env: baseEnv(process.env),
  layers: [{ id: "workspace:acme-sales", instructions: "Use ACME Sales terminology." }],
});

await tenantA.close(); // 仅释放 tenant-acme 的租约，保持共享 `db` 池打开
await db.close(); // 进程退出时关闭一次共享池
```

多租户连接池特性（完整缓存参考实现见 [`examples/saas-copilot/server.ts`](../../examples/saas-copilot/server.ts)）：
- **批量租约心跳：** 共享同一 `openPostgresDatabase()` 的数百个活跃租户（单周期最多 500 个）自动合并为单条批量数据库续期查询。
- **滚动发布零中断移交：** 滚动发布或多副本流量漂移时，空闲持有者（`!agent.busy()`）会在下一心跳主动移交所有权，而不中断活跃轮次。

## 2. 调用 Agent API 与生命周期管理

`LocalAgent` 实现完整 [Agent API](agent-api.md) 并提供生命周期控制方法：
- **`agent.ready()` / `service.ready()`：** 同步就绪标志（开始关闭瞬间即变为 `false`）。
- **`agent.busy()`：** 仅当存在运行中轮次或活跃登录流时为 `true`（空闲或挂起在 `awaiting_approval` / `input_required` 时均为 `false`）。
- **`await agent.updateSecrets(nextSecrets)`：** 在不释放租约、不断开 SSE 流的情况下原子热轮换密钥。
- **`agent.closed` / `await agent.close()`：** 优雅停机与租约丢失通知。

前端流式协议适配器见[前端与多智能体协议](protocols.md)；卸载编码工具至云端或自定义沙箱见[沙箱与执行隔离](sandboxes.md)。

## 3. 在 Web 框架中挂载 `service.fetch`

```ts
const service = await agent.serve({
  apiKeys: [process.env.AGENT_API_KEY!],
  remoteAuth: true,
  protocols: "all",
});
const { fetch: handler } = service;
```

请务必在任何 JSON body parser **之前**注册挂载，确保 `service.fetch` 能读取原始请求流：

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

// Express（在 express.json() 之前挂载）
import { getRequestListener } from "@hono/node-server";
const listener = getRequestListener(handler, { overrideGlobalObjects: false });
app.use("/agent", listener);

// Fastify（在独立插件作用域内保持请求流未读并接管响应）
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

## 下一步

- 基于嵌入句柄接入 `useChat()`、`AG-UI 1.0` 或 `A2A 1.0`：[前端与多智能体协议](protocols.md)
- 对挂起的 HITL 工具调用实施审批人 RBAC 校验：[HITL（人类在环）治理](human-in-the-loop.md)
- 查看多租户 PostgreSQL 连接池与 500 租户基准：[会话、记忆与存储](sessions-and-storage.md) · [基准测试与成本模型](benchmarks.md)
