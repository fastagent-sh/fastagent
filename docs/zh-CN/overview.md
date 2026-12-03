---
title: 产品概览
description: "构建持久化 AI Agent 的 TypeScript 框架：与 Coding Agent 协同开发，按标准 npm 包交付——零侵入嵌入 Node/Bun 与 Postgres，或以 $0 休眠部署至任意云端。"
status: current
---

# 产品概览

**构建持久化 AI Agent 的 TypeScript 框架。**

与 Coding Agent 协同开发，按标准 npm 包交付——零侵入嵌入 Node/Bun 与 Postgres，或以 `$0` 休眠部署至任意云端。

就像 **AI Agent 领域的 Next.js / Hono**。现代团队同时依靠**人类工程师与 Coding Agent**（Claude Code、Codex、Cursor、Pi）构建 Agent。可视化低代码画布和私有图 DSL 会割裂 Git/PR 协作，而直接裸写底层 LLM SDK 又迫使团队耗费数周手搓崩溃恢复、SSE 断线续传、人工审批状态机、密钥防泄漏与命令沙箱。

FastAgent 将符合开放标准的文件夹（`SYSTEM.md`、`AGENTS.md`、`skills/`、`.mcp.json`、强类型 TypeScript 工具）通过 `fastagent build` 编译为不可变的 SemVer npm 软件包，并在单一契约 [Agent API](agent-api.md) 背后提供单写安全的生产运行时——可直接嵌入现有 Node/Bun 与 PostgreSQL 后端，也可在任意云平台上实现空闲 `$0` 缩容部署。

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
| **聊天渠道与交互界面** | Slack、飞书、Telegram、React `useChat()` 以及跨云统一审批收件箱（`kage`）作为外部客户端通过 `@fastagent-sh/client` 或 [`AG-UI 1.0`](protocols.md) 接入，绝不塞入运行时内核。 |
| **外部商业数据与 SaaS 目录** | 通过 `.mcp.json` 或运行时 `layers` 对接远程渐进式 HTTP [MCP 网关](mcp.md)（如带作用域 Token 的 4 元工具目录服务），不在运行时内置第三方 OAuth 金库。 |
| **团队与工作空间（`Team -> Workspace`）继承** | 控制面将团队与工作空间的规则、技能、默认模型与 MCP 服务器算平为只读有序 [`layers`](configuration.md#运行时上下文层layers) 注入 `openAgent({ layers })`，内核不感知 Org/RBAC 表。 |
| **终端用户鉴权与计费** | 单个 FastAgent 实例代表一个信任域；宿主应用或云控制面负责用户身份认证、会话归属校验与计费。 |

## 下一步

- 5 分钟创建并体验审批门禁：[快速上手](quickstart.md)
- 让 Coding Agent 自动完成开发与门禁校验：[Agent 开发指南](ai-start.md)
- 配置 `$0` 休眠人工审批与 `verifyApproval`：[人类在环治理（HITL）](human-in-the-loop.md)
- 嵌入 Node/Bun 后端或部署至容器与 AgentCore：[嵌入指南](embedding.md) · [部署指南](deploy.md)
