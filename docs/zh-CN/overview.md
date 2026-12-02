---
title: 产品概览
description: "面向生产级 AI Agent 的 TypeScript 运行时：用 Markdown、Skills、强类型工具和 MCP 编写，打包为 npm 制品，嵌入 Node.js、Docker 自托管或部署到任意云。"
status: current
---

# 产品概览

**几分钟内，把文件夹里的 AI Agent 交付到生产环境。**

FastAgent 是面向嵌入式、后台运行和自托管 AI Agent 的开源 TypeScript & Node.js 运行时。使用 Markdown（`SYSTEM.md`、`AGENTS.md`、`skills/`）、强类型 TypeScript 工具（`defineTool`）与 MCP 服务器编写 Agent——天然适配工程师与 Coding Agent 共同维护。通过 `fastagent build` 编译为版本化 npm 制品后，即可直接嵌入 Next.js、Hono、Express 或 Fastify（保留原有鉴权与数据库）、使用 Docker 自托管，或部署到 Fly.io、Railway 与任意云平台，全部统一在同一个 Agent API 之下。

## FastAgent 解决的生产级问题

1. **直接嵌入现有应用，无需重写技术栈。** 通过 `openAgent()` 将 Agent 直接放入 Next.js、Hono、Express 或 Fastify，或将其标准 Fetch Handler 挂载到现有路由旁。应用完整保留自己的用户认证、租户模型与 PostgreSQL 数据库，无需单独维护一套 Python 服务。
2. **扛住崩溃、断连与重试的后台运行能力。** 已接收的消息在返回确认前即持久化到 SQLite 或 PostgreSQL，并具备单写者安全隔离。发布部署或进程重启后长任务自动恢复，SSE 流可从最后一条持久化记录（`after`）断点续传，重试的 Webhook 绝不重复执行（`Idempotency-Key`），空闲容器可自动休眠并按需唤醒（`POST /v1/invoke`）。
3. **超越提示词护栏的真实生产安全。** 密钥紧邻使用代码声明（`needs()`），支持运行中热轮换（`agent.updateSecrets()`），部署前由 `fastagent deploy check` 拦截镜像泄漏，且绝不透传到子 Shell 环境。可按需启用纯工具模式（`codingTools: false`）、本地 OS 沙箱（`--sandbox workspace|read-only`）、可插拔云端沙箱（`SandboxProvider`）或容器隔离，并通过 OpenTelemetry 导出不含提示词和回复正文的链路追踪。
4. **从本地笔记本迁移到任意基础设施，调用代码零修改。** 远端调用方**只需安装 `@fastagent-sh/client`**（零 Node.js 依赖），通过 [Agent API](agent-api.md) 或其无状态协议投影（`@fastagent-sh/client/ui-stream`、`/ag-ui`、`/a2a`）接入。你可以随时从本地 SQLite 迁往 Docker、Fly.io、Railway 或共享 PostgreSQL，或切换模型、沙箱与 Harness（`pi-durable` ↔ `dsh`），业务代码一行不用改。

## Agent 项目目录结构

任何包含 AAIF 开放标准 `AGENTS.md`、`skills/<name>/SKILL.md` 或 `.mcp.json` 的目录均可零配置直接运行与构建。需要强类型运行时配置或进程内 TypeScript 工具时，再按需添加 `fastagent.config.ts` 与 `src/tools/`：

```text
my-agent/
├── AGENTS.md             # AAIF 开放标准常驻指令（每条消息自动重新读取）
├── SYSTEM.md             # 可选的独立系统提示词（每条消息自动重新读取）
├── .mcp.json             # 可选的 AAIF MCP 服务器声明（支持 stdio、http / streamable-http 与 ${VAR} 密钥占位符）
├── fastagent.config.ts   # 可选的 defineAgent({ model, harness, sandbox, codingTools, providers, mcpServers, starters })
├── package.json          # 纯 Markdown/MCP Agent 可省略；包含 TypeScript 代码时必填
├── skills/               # 可选的 AAIF Agent Skills（skills/<name>/SKILL.md），支持渐进式按需加载与 /skill:<name> 调用
├── prompts/              # 可选的提示词模板（prompts/<name>.md），可通过 /<name> 调用
├── src/tools/            # 可选的进程内 TypeScript 工具（基于 defineTool 与 Standard JSON Schema v1）
├── .env                  # 已加入 .gitignore 的本地密钥（复制自 .env.example），绝不进入构建产物或镜像
└── .fastagent/           # 已加入 .gitignore 的本地运行时实例（dev/、start/）
```

源码层遵循开放标准（`AGENTS.md`、`Agent Skills`、`MCP`，以及 TypeScript 工具参数的 Standard JSON Schema v1）。`fastagent init` 会将该目录初始化为独立的 Git 仓库；修改提示词、`AGENTS.md`、Skills 与模板无需重启，在下一条消息即刻生效。面向 CI 门禁、容器部署与 Node.js 应用嵌入时，`fastagent build` 会将目录打包为标准的 SemVer ESM npm 制品（`dist/`）。

## 核心概念

| 概念 | 含义 |
| --- | --- |
| **Agent（定义）** | 由提示词、Skills、工具、Provider 与配置编译而成的不可变程序制品。 |
| **Instance（实例）** | Agent 的一个运行副本，拥有独立工作目录、密钥与持久化存储（SQLite 或 PostgreSQL）。 |
| **Session（会话）** | 实例内的一段持久化对话，保存历史记录、会话配置（`model`、`thinkingLevel`、`instructions`、`tools`）、用量统计与实时执行状态。 |
| **Conversation（命名对话）** | 传给 `POST /v1/invoke` 或 `fastagent invoke --conversation` 的调用方自定义名称（例如 `"pr-fastagent-1140"` 或 `"incident:inc-415"`），自动映射并复用对应会话。 |
| **Message（消息）** | 调用方向会话提交的一次请求。一旦接收，即使经历重启也会收敛到唯一终态（`completed`、`incomplete`、`failed` 或 `canceled`）。 |
| **Entry（记录条目）** | 会话历史中的一条持久化记录（`user`、`assistant`、`tool_result`、`compaction`）。 |
| **Tool（工具）** | 模型可调用的强类型动作——包括内置编码工具（`read`、`write`、`edit`、`bash`）、自定义 TypeScript 工具（`defineTool`）或 [MCP 服务器工具](mcp.md)。 |
| **Skill（技能）** | 位于 `skills/<name>/SKILL.md` 的可复用操作指令，可按需加载或通过 `/skill:<name>` 显式触发。 |
| **Remote（远程端点）** | 保存在 `~/.config/fastagent/remotes.json` 的线上 HTTP 部署地址，供 `fastagent --remote` 使用。 |

## 运行与部署方式

| 模式 | 使用方式 | 存储 |
| --- | --- | --- |
| **本地开发** | `fastagent dev`、`fastagent invoke` | 本地 SQLite（`.fastagent/dev/.state/`） |
| **应用内嵌入** | `openAgent(definition, { root, secrets, env })` | 本地 SQLite 或 PostgreSQL（独占或通过 `openPostgresDatabase` 共享连接池） |
| **容器自托管 / 托管云** | `fastagent deploy init docker\|compose\|fly\|railway` | 挂载卷 `/data` 或 `FASTAGENT_DATABASE_URL`（PostgreSQL） |

### 场景选型速查

| 产品场景 | 推荐拓扑 | 核心匹配原因 |
| --- | --- | --- |
| **B2B SaaS 侧边栏助手**（无需用户跑 `bash`） | 嵌入式 `openAgent()` + 共享 `openPostgresDatabase()`（`codingTools: false`） | 复用现有鉴权与 Postgres 连接池，自带池级批量续约与多副本空闲协作让渡 |
| **每用户云端工作站 / AI 员工**（需执行代码与 `bash`） | 按需休眠沙箱容器（`--sandbox workspace` 或自定义 `SandboxProvider`）+ 共享 PostgreSQL（`FASTAGENT_DATABASE_URL`） | 双 Harness（`pi-durable` / `dsh`）通用的隔离执行环境，会话状态与单写者租约保存在共享 PostgreSQL 中 |
| **低频后台自动化员工**（PR 审查、AI SRE、每日简报） | Fly.io / Railway 空闲休眠容器 + `POST /v1/invoke` + 可选本地 OS 沙箱（`--sandbox read-only`） | Webhook/定时触发间隙自动休眠到零、幂等防重试、限制 shell 与文件访问权限 |
| **企业多团队 Agent 平台** | 各团队用 `fastagent build` 发布版本化 npm 包，平台团队在单一 Node 宿主统一托管 | 通过 `peerDependencies` 共享运行时、统一鉴权与追踪、标准 SemVer 秒级回滚 |

## FastAgent 刻意留给外部应用的职责

| 职责 | 为什么放在 FastAgent 之外 |
| --- | --- |
| **聊天平台接入器** | Slack、Telegram、Discord 与 Web UI 属于 Agent API 的外部调用方，而非运行时插件。 |
| **终端用户鉴权与计费** | 一个 API Key 控制整个实例；你的业务应用完整保留用户登录、多租户与路由控制权。 |
| **多租户实例缓存与路由** | FastAgent 聚焦单实例数据面，提供 `openPostgresDatabase()`、池级批量续约、协作式空闲让渡与 `ready()` / `busy()` / `closed` 信号；宿主应用掌握租户密钥解析、粘性路由、活跃流计数与缓存驱逐策略（见[嵌入应用](embedding.md#在单进程中通过一个-postgresql-连接池托管多租户实例)）。 |
| **静态 DAG 工作流与定时调度器** | 由 Agent 自主决定工具调用步骤；定时任务与事件驱动工作通过外部调度器单次调用 `POST /v1/invoke` 触发（GitHub Actions、Cloud Scheduler、EventBridge、Webhook）。 |
| **固定形态的 UI** | 可基于 `@fastagent-sh/client`（`sessions.events` 与 `messages.stream`）自由构建任何 Web、移动端或原生客户端界面。 |

## 当前边界

- **单实例单写者：** 同一时刻只有一个进程拥有某个实例的存储写权限（通过 SQLite `EXCLUSIVE` 锁或 PostgreSQL 租约强制保障）。水平扩展应跨实例进行（例如按用户或租户拆分实例），而非让多个写进程同时挂载同一实例。在 PostgreSQL 下，滚动发版或流量漂移时，空闲实例会自动协作让渡租约给等待中的新副本，且绝不打断正在执行的对话步骤。
- **双 Harness 契约一致（`pi-durable` 与 `dsh`）：** `@fastagent-sh/harness-dsh` 已通过 100% `agent-api-conformance.ts` 一致性测试，具备 SQLite/PostgreSQL 单写者租约与统一 `SandboxProvider` 隔离（当前锁定上游 1.0 前版本的 `@deepseek-ai/dsh`）。

## 下一步

- 浏览生产级[示例项目](../../examples/README.md)（PR 审查、AI SRE 告警排查、多租户 SaaS Copilot、深度调研）。
- 跟随[快速上手](quickstart.md)在 5 分钟内搭建并运行第一个 Agent。
- 阅读[打包、分发与 CI/CD](packaging-and-ci.md)，了解如何编译版本化 npm 制品与设置 CI 门禁。
- 阅读[技术架构](architecture.md)，深入理解包边界、双 Harness、存储隔离与安全机制。
- 将[Agent 开发指南](ai-start.md)交给 Coding Agent 或亲自按步骤完成端到端构建与部署。
