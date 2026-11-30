---
title: 技术架构
description: "FastAgent 如何将提示词、技能与工具转化为持久化、隔离、云中立的服务：系统分层、单一 Agent API 契约、服务端多 Harness、存储租约隔离、安全边界与包清单。"
status: current
---

# 技术架构

在生产环境中可靠运行 AI Agent，需要解决五个核心工程难题：

1. **调用方与运行时解耦**：更换模型、Harness 或宿主机时，应用、CLI 与远程客户端代码零改动。
2. **避免任务丢失或重复执行**：扛住进程崩溃、发布重启、客户端断连与空闲休眠唤醒。
3. **防止密钥和宿主机状态泄漏进构建产物或 Agent 子进程。**
4. **约束工具执行权限**：在 Agent 运行 Shell 命令或访问文件时强制施加隔离边界。
5. **保持客户端轻量且云中立**：边缘函数、浏览器与业务后端不引入未使用的运行时或云厂商 SDK。

FastAgent 围绕这五项要求划分为清晰的分层架构：

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ Callers & Clients                                                          │
│  fastagent CLI · Your App (openAgent) · @fastagent-sh/client (HTTP/SSE)    │
│  Webhooks / Cron / Edge Workers · Remote Web / Mobile / Native Clients     │
└──────────────────────────────────┬─────────────────────────────────────────┘
                                   │  One Contract: Agent API
                                   │  (In-process / HTTP /v1)
┌──────────────────────────────────▼─────────────────────────────────────────┐
│ Unified Serving Layer (@fastagent-sh/fastagent)                            │
│  Build & Definition · needs() Secrets · Model & Durable Auth Store         │
│  MCP Clients · POST /v1/invoke Conversations · OTLP Tracing · HTTP Server  │
└───────────────────┬────────────────────────────────────┬───────────────────┘
                    │ (lazy)                             │ (optional, lazy)
┌───────────────────▼──────────────────┐ ┌───────────────▼───────────────────┐
│ Harness: pi-durable (default)        │ │ Harness: @fastagent-sh/harness-dsh│
│  Durable loop · Crash recovery       │ │  @deepseek-ai/dsh · OS Sandbox    │
│  SQLite (EXCLUSIVE) / PostgreSQL     │ │  SQLite / PostgreSQL              │
│  (shared fenced leases)              │ │  (shared fenced leases)           │
└──────────────────────────────────────┘ └───────────────────────────────────┘
```

## 1. 统一契约：Agent API

与 FastAgent 实例的每一次交互——进程内嵌入、HTTP/SSE、CLI `invoke` 或远程客户端应用——全部经由 `@fastagent-sh/client` 中以 Schema 定义的单一契约：

- **服务端、客户端与文档零漂移：** 请求/响应 Schema、SSE 帧格式、错误码与 `GET /v1/openapi.json` 全部派生自同一套 Effect Schema 定义。
- **不向调用方泄漏 Harness 类型：** 切换模型、数据库或 Harness 不会改变任何调用方代码。
- **端到端可靠性：** 幂等键、断点续传游标（`after` / `Last-Event-ID`）、显式终态与单次调用 `POST /v1/invoke` 均是契约的一等公民。

完整规范见 [Agent API](agent-api.md)。

## 2. 统一服务层与服务端多 Harness

FastAgent 将全部平台能力（含正交的 `SandboxProvider` 层）集中在统一服务层，仅把 Agent 执行循环与会话事件日志存储委托给所选 `HarnessProvider`：

| 能力 | 统一服务层 | Harness 专属 |
| --- | --- | --- |
| 提示词（`AGENTS.md`、`SYSTEM.md`）、技能、模板、`fastagent.config.ts`、`fastagent build` | ✓ | — |
| 可移植工具（`defineTool` / Standard JSON Schema v1）、`needs()` 密钥、`.mcp.json` 与 MCP 服务器 | ✓ | — |
| `pi-ai` 模型提供商与分层/持久化凭证（`/v1/auth/*`） | ✓ | — |
| 正交 `SandboxProvider`（`workspace`、`read-only`、`off`；本地 OS 沙箱或可插拔远端沙箱） | ✓ | — |
| 调用方命名对话映射（`POST /v1/invoke`） | ✓ | — |
| HTTP 服务器（`/health`、`/v1/*`）与 OpenTelemetry OTLP 追踪 | ✓ | — |
| Agent 执行循环与会话/消息事件日志 | — | `pi-durable` 或 `dsh` |

由于 `pi-durable` 与 `dsh` 使用各自独立的表命名空间保存会话事件日志，同时共享持久化凭证和命名对话映射，你可以在同一份存储上测试或切换 Harness 而不会破坏已有会话。

## 3. 持久化、单写者租约隔离与崩溃恢复

每条已接收的消息在向调用方返回确认前均已落盘。如果进程崩溃、重启，或被空闲休眠平台回收，下一个启动的进程会自动恢复未完成的消息（被中断的工具调用会如实上报，除非明确安全，否则不会盲目重放）。

为防止脑裂执行（两个进程同时恢复同一个会话），**同一时刻只有一个进程拥有一个实例的存储写权限**：

- **本地 SQLite（默认，按需懒加载）：** 实例数据存放在 `<root>/.state/`（`agent.sqlite`、`credentials.sqlite`、`conversations.sqlite`）。`node:sqlite` 仅在真正打开本地 SQLite 文件时按需加载，以 WAL + `EXCLUSIVE` 锁模式运行；第二个打开者会短暂等待优雅重启，超时则显式失败。
- **共享 PostgreSQL：** 配置 `FASTAGENT_DATABASE_URL` 或 `openAgent({ database })` 后，所有表按实例 `name` 分区（必填，无默认值）。活跃写进程持有带过期时间的租约并在提交时写入隔离令牌（fencing token）；若进程卡顿丢失租约，后续提交会被隔离拒绝，并在接替进程接管前干净关闭（`agent.closed` 触发）。
- **多实例共享连接池：** 单进程托管大量实例时，用 `openPostgresDatabase()` 打开一个连接池并传给每个 `openAgent()`。Schema 迁移仅执行一次，租约续期自动按最多 500 实例合并为单次查询，关闭单个实例只释放该实例租约，不会关闭共享连接池。

## 4. 安全与隔离边界

FastAgent 在四个独立边界隔离不可信输入、密钥与运行时状态：

1. **制品与运行环境分离：** 编译产物（`dist/`）与容器镜像只包含 Agent 定义，绝不包含 `~/.pi/agent`、`.secrets/`、`.env*` 或 `.state/`。`needs()` 声明的必填密钥在打开时校验；`fastagent deploy check` 会自动拦截任何本地密钥或状态泄漏。
2. **受控的子进程环境：** `bash` 命令、技能脚本与 stdio MCP 服务器绝不继承宿主机的原始 `process.env`，仅接收显式的基础环境（`baseEnv(process.env)` 或 `openAgent({ env })`）、Agent 自身的 `node_modules/.bin` 路径以及声明的密钥。
3. **正交工具与沙箱隔离（`Harness × Sandbox × Cloud`）：**
   - **容器优先默认姿态（`sandbox: "off"`）：** 在 Docker、Fly.io、Railway、AWS AgentCore MicroVM 或 Kubernetes `agent-sandbox` 中开箱即丝滑运行，不强加嵌套沙箱；同时依然默认清洗子进程 `process.env` 并保护 `.state` / `.fastagent`。
   - **跨 `pi-durable` 与 `dsh` 显式开启本地 OS 沙箱：** 在任一 Harness 上设置 `sandbox: "workspace"` 或 `"read-only"`，统一强制规范化 `realpath` 路径限制、只读 `skills/` 目录及内核级 `bash` 隔离（macOS `sandbox-exec`、Linux `bwrap` 或可选 `landlock-run`，通过进程级缓存的异步非阻塞探测校验），不可用时 fail closed。
   - **可插拔远端 `SandboxProvider`：** 向 `openAgent()` 传入自定义或云端 `sandboxProvider`（未传 `sandbox` 时自动默认 `"workspace"`），即可将 `read`/`write`/`edit`/`bash` 卸载至远端容器或 MicroVM 池且不泄漏宿主机密钥。
   - **纯工具多租户嵌入：** 共享进程的 SaaS 助手可设置 `codingTools: false`，配合自定义工具与后端路由会话鉴权。
4. **精确的空闲休眠探活（`agent.busy()`）：** 每个实例实时追踪自身未结束的消息轮次与活跃远程认证流程，使托管平台在活跃时保持存活、在空闲时安全休眠。

## 5. 零内容泄漏的可观测性

配置 `OTEL_EXPORTER_OTLP_ENDPOINT` 或 `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` 后，所有 Harness 均通过 OTLP/HTTP JSON 导出 OpenTelemetry 追踪：
- 记录消息受理、执行轮次、工具调用与模型调用，附带 Token 用量、成本、OpenTelemetry GenAI 属性（`gen_ai.*`）。
- 跨进程重启透传 W3C `traceparent`，确保恢复后的工作仍挂在同一条 Trace 下。
- 绝不在追踪 Span 中记录提示词正文、模型回复或工具参数。
- 收集端不可达时仅打印警告并丢弃批次，绝不拖慢或中断 Agent 执行。

## 6. 包清单与依赖边界

FastAgent 以 8 个版本号锁定、依赖树彼此独立的 npm 包发布，按角色按需安装：

| 包 | 何时安装 | 依赖体量 |
| --- | --- | --- |
| [`create-fastagent`](api-reference.md) | 单命令项目初始化脚手架（`npm create fastagent@latest`） | 轻量 CLI，委托给 `@fastagent-sh/fastagent/run-cli` |
| [`@fastagent-sh/fastagent`](api-reference.md) | 编写、运行（`dev`/`start`/`invoke`）、打包（`build`）或在 Node/Bun 中嵌入 Agent | 云运行时、`HarnessProvider` 与 `SandboxProvider` SDK、本地 OS 沙箱、CLI、HTTP 服务；零 `@deepseek-ai/*` 或云 SDK |
| [`@fastagent-sh/client`](api-reference.md) | 从 Node、Bun、Deno、浏览器或边缘函数调用 HTTP FastAgent 服务 | 仅依赖 `effect`；零 Node API、零运行时或云依赖 |
| [`@fastagent-sh/harness-dsh`](api-reference.md) | 选用实验性 DeepSeek Harness 执行循环（`--harness dsh`） | `@deepseek-ai/dsh` 服务端适配器；由 `@fastagent-sh/fastagent` 懒加载 |
| [`@fastagent-sh/agentcore`](api-reference.md) | 在 AWS Bedrock AgentCore MicroVM 中运行编译制品并对接 PostgreSQL | `@fastagent-sh/client` + `effect`；零 AWS SDK 或 CDK 依赖 |
| [`@fastagent-sh/client-agentcore`](api-reference.md) | 通过 AWS IAM SigV4 调用 AgentCore 部署实例 | `@fastagent-sh/client` + `@aws-sdk/client-bedrock-agentcore`；零 Node/服务端依赖 |
| [`@fastagent-sh/e2b`](api-reference.md) | 将编码工具卸载至 E2B Firecracker MicroVM | 零运行时依赖；`@fastagent-sh/fastagent` 与 `e2b` 为 `peerDependencies` |
| [`@fastagent-sh/vercel-sandbox`](api-reference.md) | 将编码工具卸载至 Vercel Sandbox Linux MicroVM | 零运行时依赖；`@fastagent-sh/fastagent` 与 `@vercel/sandbox` 为 `peerDependencies` |

### 运行时兼容矩阵

| 包分层 | 包含包 | 编译目标 | 运行时基线 | 说明 |
| --- | --- | --- | --- | --- |
| **客户端 SDK** | `@fastagent-sh/client`、`@fastagent-sh/client-agentcore` | ES2024 ESM | Node 22+、Web Baseline 浏览器、Cloudflare Workers、Vercel Edge、Bun | 不锁定 `engines`，零 Node API 依赖；公开入口返回标准 `Promise` / `AsyncIterable`。 |
| **服务端运行时、CLI 与云适配** | `create-fastagent`、`@fastagent-sh/fastagent`、`@fastagent-sh/harness-dsh`、`@fastagent-sh/agentcore`、`@fastagent-sh/e2b`、`@fastagent-sh/vercel-sandbox` | ES2024 ESM | Node ≥ 22.22.0（推荐 Node 24/26 LTS）或 Bun ≥ 1.4.4 | `node:sqlite` 仅在打开本地 SQLite 存储时按需加载；纯 PostgreSQL 云端部署无需加载 `node:sqlite`。 |
