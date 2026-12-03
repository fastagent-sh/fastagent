---
title: 产品概览
description: "用 TypeScript 交付持久化、生产级的 AI Agent：开箱内置人工审批、隔离沙箱、Agent Skills 与 MCP 及断点续传流——支持嵌入自有应用、通过 HTTP 私有化服务任意技术栈，或在任意云端按需缩容至零。"
status: current
---

# 产品概览

**用 TypeScript 交付持久化、生产级的 AI Agent。**

开箱内置人工审批、隔离沙箱、Agent Skills 与 MCP 及断点续传流。支持嵌入自有应用、通过 HTTP 私有化服务任意技术栈，或在任意云端按需缩容至零。

FastAgent 是**服务端生产级 Agent 基础设施**——专为交付真实线上后端与云服务设计，**而非**玩具级 Demo 循环、本地命令行 Coding Agent 或桌面聊天客户端。不同于绑定单一模型与公有云的黑盒托管平台，也无需编写繁琐的状态机图（Graph DSL）或维护额外消息队列，FastAgent 将符合开放标准的目录（`SYSTEM.md`、`AGENTS.md`、`skills/`、`.mcp.json`、强类型 TypeScript 工具）编译为确定性生产服务，并在统一契约 [Agent API](agent-api.md) 背后提供跨任意技术栈与任意云端的单写安全运行时。

## 两条即开即用的生产切入路径

1. **Coding Agent 写目录，5 分钟变持久化生产服务（Zero DSL）。** 纯 Markdown 指令、AAIF `Agent Skills`、`.mcp.json` 与 `defineTool` 经 `fastagent build` 编译为版本化 ESM 包，自带确定性 `--json` CI 门禁（`fastagent deploy check`）、崩溃自动恢复、幂等 `POST /v1/invoke` Webhook、`$0` 算力休眠的[人类在环审批](human-in-the-loop.md)、可选 QuickJS-WASM [`codemode`](configuration.md#codemode-工具聚合) 并发裁剪，以及[本地 OS 或云端 MicroVM 沙箱](sandboxes.md)。
2. **零侵入嵌入现有 Node/Bun 与 PostgreSQL 后端（`openAgent()`）。** 直接挂载进 Next.js、Hono、Express 或 Fastify，复用现有用户鉴权、VPC 与 `pg` 连接池（`openPostgresDatabase()` 单次查询合并续租多达 500 个租户租约并支持滚动发布空闲让渡）——无需维护独立 Python 服务，无需引入第二套会话数据库。

## Agent 目录结构

包含 AAIF 开放标准 `AGENTS.md`、`skills/<name>/SKILL.md` 或 `.mcp.json` 的任意目录均可直接运行和打包；按需添加 `fastagent.config.ts` 与 `src/tools/`：

```text
my-agent/
├── AGENTS.md             # AAIF 开放标准常驻规则（每条消息实时重读）
├── SYSTEM.md             # 可选系统提示词（每条消息实时重读）
├── .mcp.json             # 可选 AAIF MCP 服务器声明（stdio 或 Streamable HTTP，支持 ${VAR} 密钥）
├── fastagent.config.ts   # 可选 defineAgent({ model, harness, sandbox, codingTools, codemode, providers, mcpServers, starters })
├── package.json          # 编译 fastagent.config.ts 或 src/tools/ 时需要
├── skills/               # 可选 AAIF Agent Skills（skills/<name>/SKILL.md），按需渐进加载或通过 /skill:<name> 调用
├── prompts/              # 可选提示词模板（prompts/<name>.md），通过 /<name> 调用
├── src/tools/            # 可选强类型工具（defineTool、requiresApproval、api.requestInput、needs()）
├── .env                  # Git 忽略的本地密钥（绝不进入 dist/ 与容器镜像）
└── .fastagent/           # Git 忽略的本地运行实例目录（dev/、start/）
```

## 四轴正交架构（`契约 × Harness × 沙箱 × 宿主`）

任意切换任一维度，Agent 源码与调用方代码均零改动：

| 维度 | 内置选项 | 核心保障 |
| --- | --- | --- |
| **1. 通信契约** | [Agent API](agent-api.md)（`@fastagent-sh/client`）+ 无状态 [`ui-stream`、`AG-UI 1.0`、`A2A 1.0`](protocols.md) | 零 Node 依赖客户端；幂等发送、SSE 游标续传（`after`）、原生 HITL 中断与恢复 |
| **2. 运行时 Harness** | `pi-durable` *（默认）* 或 `@fastagent-sh/harness-dsh`（`--harness dsh`） | 100% 通过一致性套件；独立表命名空间（`durable_*` vs `dsh_*`），共享凭据与会话映射 |
| **3. 执行沙箱** | `"off"` *（容器默认）*、`codingTools: false`、本地 OS（`workspace` / `read-only`）或 [5 大云端 MicroVM](sandboxes.md)（`e2b`、`vercel`、`modal`、`opensandbox`、`cloudflare`） | Fail-closed 内核限制；子进程环境清洗；`.env*` 与控制面凭据绝不进入沙箱 |
| **4. 状态与宿主** | 本地 SQLite 或共享 PostgreSQL；进程内 `openAgent()`、无状态 PG 容器、Fly.io / Railway 缩容或 [AWS Bedrock AgentCore](deploy.md#轨道-3amazon-bedrock-agentcore-微虚拟机) | 单写租约栅栏、`agent.updateSecrets()` 在线热轮换、运行时 [`layers`](configuration.md#运行时上下文层layers) 叠加、零内容 OTLP 追踪 |

## 生产拓扑选型矩阵

| 业务场景 | 推荐拓扑 | 选型理由 |
| --- | --- | --- |
| **B2B SaaS 产品内嵌助手** | `openAgent()` + 共享 `openPostgresDatabase()` + `codingTools: false` + [`ui-stream` / `AG-UI 1.0`](protocols.md) | 复用现有鉴权与 Postgres 池（单查询合并 500 租户心跳），零额外微服务 |
| **后台运维 / GTM / 深度调研 Agent** | Scale-to-Zero 容器（Fly.io / Railway）或无状态 PG 容器 + `POST /v1/invoke` + `codemode: true` + `requiresApproval` | 触发间隙与等待人工审批期间 `$0` 算力休眠；多跳只读查询在 QuickJS-WASM 内单轮聚合并过滤 |
| **多租户云端编码 / Shell 助手** | 免本地目录 `openAgent()` + PostgreSQL + 云端 `sandbox`（`"e2b"` / `"vercel"` / `"modal"`） | 将文件与命令卸载至租户级隔离 MicroVM，宿主机无状态、零密钥暴露 |
| **强合规企业负载**（HIPAA / SOC 2 / FedRAMP） | `@fastagent-sh/fastagent/agentcore` + `@fastagent-sh/client/agentcore`（SigV4）+ Aurora/RDS PostgreSQL | 基于 AWS IAM SigV4 的会话级专属 MicroVM 隔离，零业务代码重写 |

## 清晰的生态边界

FastAgent 坚守精简运行时窄腰定位：

| 职责领域 | 对接方式 |
| --- | --- |
| **聊天渠道与交互界面** | Slack、飞书、Telegram、React `useChat()` 以及跨云统一审批收件箱作为外部客户端通过 `@fastagent-sh/client` 或 [`AG-UI 1.0`](protocols.md) 接入，绝不塞入运行时内核。 |
| **外部商业数据与 SaaS 目录** | 通过 `.mcp.json` 或运行时 `layers` 对接远程渐进式 HTTP [MCP 网关](mcp.md)（如带作用域 Token 的 4 元工具目录服务），不在运行时内置第三方 OAuth 金库。 |
| **团队与工作空间（`Team -> Workspace`）继承** | 控制面将团队与工作空间的规则、技能、默认模型与 MCP 服务器算平为只读有序 [`layers`](configuration.md#运行时上下文层layers) 注入 `openAgent({ layers })`，内核不感知 Org/RBAC 表。 |
| **终端用户鉴权与计费** | 单个 FastAgent 实例代表一个信任域；宿主应用或云控制面负责用户身份认证、会话归属校验与计费。 |

## 选型对比

FastAgent 聚焦持久化服务端运行时层，而非前端组件库或封闭托管云：

| 工具类别 | 擅长领域 | 何时选择（或搭配）FastAgent |
| --- | --- | --- |
| **Vercel AI SDK（`ai` / `useChat`）** | 优秀的前端聊天 Hook 与流式传输原语 | **直接搭配使用：** 前端继续使用 `@ai-sdk/react` `useChat()`，后端通过 `@fastagent-sh/client/ui-stream` 对接 FastAgent，直接补齐 PostgreSQL 持久化、单写锁、`$0` 休眠审批、`codemode` 与隔离沙箱。 |
| **状态图 / 工作流框架（LangGraph 等）** | 显式 DAG 编排与细粒度路由 | 希望用纯 Markdown（`SYSTEM.md`、`skills/`）与强类型 `defineTool()` 按 SemVer npm 包交付 Agent，免去手写状态机图 DSL 与外部 checkpointer 样板时选择 FastAgent。 |
| **封闭云端 Agent 托管平台** | 绑定单一模型或云厂商的托管演示 | 需要私有化部署、直连现有 VPC/PostgreSQL、自由切换多模型或本地 vLLM/Ollama，以及在 Docker / Fly.io / AWS Bedrock AgentCore 间零改写迁移时选择 FastAgent。 |
| **本地 CLI Coding Agent** | 面向开发者的交互式终端助手 | 需要面向线上业务的无人值守服务端运行时（HTTP/SSE API、Webhook `Idempotency-Key` 幂等、RBAC `verifyApproval`、500 租户共享连接池）时选择 FastAgent。 |

## 下一步

- 5 分钟创建并体验审批门禁：[快速上手](quickstart.md)
- 让 Coding Agent 自动完成开发与门禁校验：[Agent 开发指南](ai-start.md)
- 配置 `$0` 休眠人工审批与 `verifyApproval`：[人类在环治理（HITL）](human-in-the-loop.md)
- 嵌入 Node/Bun 后端或部署至容器与 AgentCore：[嵌入指南](embedding.md) · [部署指南](deploy.md)
