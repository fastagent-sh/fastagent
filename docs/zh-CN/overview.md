---
title: 产品概览
description: "用 TypeScript 交付持久化、生产级的 AI Agent：开箱内置 HITL（人类在环）、隔离沙箱、Agent Skills 与 MCP 及断点续传流——支持嵌入自有应用、通过 HTTP 私有化服务任意技术栈，或在任意云端按需缩容至零。"
status: current
---

# 产品概览

[← 文档总览](README.md) · [English](../overview.md) · **简体中文** · [日本語](../ja/overview.md)

**用 TypeScript 交付持久化、生产级的 AI Agent。**

开箱内置 HITL（人类在环）、隔离沙箱、Agent Skills 与 MCP 及断点续传流。支持嵌入自有应用、通过 HTTP 私有化服务任意技术栈，或在任意云端按需缩容至零。

FastAgent 是面向线上后端应用与云服务的**生产级 Agent 基础设施**。不同于绑定单一模型与公有云的封闭平台，也无需编写繁琐的状态机图（Graph DSL）或维护额外消息队列，FastAgent 将符合开放标准的目录（`SYSTEM.md`、`AGENTS.md`、`skills/`、`.mcp.json`、强类型 TypeScript 工具）打包为持久化生产服务，并在统一契约 [Agent API](agent-api.md) 背后支持 **OpenAI、Anthropic、Gemini、DeepSeek 与本地模型**，以及任意技术栈与云端环境。

## 两条即开即用的生产切入路径

1. **Agent 目录 5 分钟变持久化生产服务（Zero DSL）。** 纯 Markdown 指令、AAIF `Agent Skills`、`.mcp.json` 与 `defineTool` 经 `fastagent build` 编译为版本化 npm 包，自带确定性 `--json` CI 门禁（`fastagent deploy check`）、崩溃自动恢复、幂等 `POST /v1/invoke` Webhook、`$0` 空闲算力的 [HITL 暂停与治理](human-in-the-loop.md)、单轮安全批量编排 [`codemode`](configuration.md#codemode-工具聚合)，以及[本地与云端隔离沙箱](sandboxes.md)。
2. **零侵入嵌入现有 Node/Bun 后端（`openAgent()`）。** 直接挂载进 Next.js、Hono、Express 或 Fastify，复用现有用户鉴权、VPC 与共享数据库连接池（如 PostgreSQL），支持滚动发布平滑切换——无需维护独立 Python 服务，无需引入第二套会话存储，也不绑定单一云厂商。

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

## 四层解耦设计（每层可独立替换）

FastAgent 将通信协议、执行引擎、沙箱隔离与状态/托管解耦；替换任意一层时，Agent 源码与调用方代码均无需改动：

| 层级 | 设计契约 | 当前内置选项 |
| --- | --- | --- |
| **1. 通信契约** | 统一 HTTP/SSE 与进程内契约，提供幂等发送、断点续传流（`?after=`）与持久化 HITL 中断 | [Agent API](agent-api.md)（`@fastagent-sh/client`）+ 零 Node 依赖协议适配器（[`useChat`、`AG-UI 1.0`、`A2A 1.0`](protocols.md)） |
| **2. 运行时 Harness** | 可插拔的执行引擎层，100% 保持 Agent API、HITL、`codemode` 与沙箱行为一致 | `pi-durable` *（默认）* 或 `@fastagent-sh/harness-dsh`（`--harness dsh`） |
| **3. 执行沙箱** | 统一 `SandboxProvider` 隔离边界，约束工具执行且运行时密钥绝不进入沙箱 | `"off"`、`codingTools: false`、本地 OS（`workspace` / `read-only`）、[云端沙箱](sandboxes.md)（`e2b`、`vercel`、`modal`、`opensandbox`、`cloudflare`）或自定义 `SandboxProvider` |
| **4. 状态与宿主** | 独立持久化状态层与单写一致性保障，支持 `updateSecrets()` 在线轮换、上下文 [`layers`](configuration.md#运行时上下文层layers) 叠加与隐私安全的 OpenTelemetry 追踪 | 本地 SQLite 或共享 PostgreSQL；进程内 `openAgent()`、无状态容器、Fly.io / Railway 按需缩容或 [AWS Bedrock AgentCore](deploy.md#轨道-3amazon-bedrock-agentcore-微虚拟机) |

## 部署模式选型

| 业务场景 | 推荐组合 | 选型理由 |
| --- | --- | --- |
| **B2B SaaS 产品内嵌助手** | `openAgent()` + 共享持久化状态 + `codingTools: false` + [`ui-stream` / `AG-UI 1.0`](protocols.md) | 复用现有鉴权与数据库连接池，单进程服务多租户，零额外微服务 |
| **后台运维 / GTM / 深度调研 Agent** | 按需缩容或无状态容器 + `POST /v1/invoke` + `codemode: true` + `requiresApproval` | 触发间隙与 HITL 等待期间 `$0` 算力休眠；多跳只读查询在单轮内批量聚合过滤 |
| **多租户云端编码 / Shell 助手** | 无状态 `openAgent()` + 共享持久化状态 + 云端 `SandboxProvider`（`e2b` / `vercel` / `modal` 等） | 将 `read`/`write`/`edit`/`bash` 卸载至租户级隔离沙箱，无本地磁盘与宿主机密钥暴露 |
| **强合规企业负载**（HIPAA / SOC 2 / FedRAMP） | `@fastagent-sh/fastagent/agentcore` + `@fastagent-sh/client/agentcore`（SigV4）+ 共享持久化状态 | 基于 AWS IAM SigV4 的会话级隔离环境，零业务代码重写 |

## 清晰的生态边界

FastAgent 聚焦做好持久化服务端运行时层，不将上层业务职责混入内核：

| 职责领域 | 对接方式 |
| --- | --- |
| **聊天渠道与交互界面** | Slack、飞书、Telegram、React `useChat()` 以及跨云 HITL 收件箱作为外部客户端通过 `@fastagent-sh/client` 或 [`AG-UI 1.0`](protocols.md) 接入，绝不塞入运行时。 |
| **外部商业数据与 SaaS 目录** | 通过 `.mcp.json` 或运行时 `layers` 对接远程渐进式 HTTP [MCP 网关](mcp.md)，不在运行时内置第三方 OAuth 金库。 |
| **团队与工作空间（`Team -> Workspace`）继承** | 宿主后端将团队与工作空间的规则、技能、默认模型与 MCP 服务器整理为只读有序 [`layers`](configuration.md#运行时上下文层layers) 传入 `openAgent({ layers })`，运行时不耦合 Org/RBAC 表结构。 |
| **终端用户鉴权与计费** | 单个 FastAgent 实例代表一个信任域；宿主后端负责用户身份认证、会话归属校验与计费。 |

## 选型对比

FastAgent 聚焦持久化服务端运行时层，而非前端组件库或封闭托管云：

| 工具类别 | 擅长领域 | 何时选择（或搭配）FastAgent |
| --- | --- | --- |
| **Vercel AI SDK（`ai` / `useChat`）** | 优秀的前端聊天 Hook 与流式传输原语 | **直接搭配使用：** 前端继续使用 `@ai-sdk/react` `useChat()`，后端通过 `@fastagent-sh/client/ui-stream` 对接 FastAgent，直接补齐持久化会话、单写一致性、`$0` 空闲 HITL 暂停、`codemode` 与隔离沙箱。 |
| **状态图 / 工作流框架（LangGraph 等）** | 显式 DAG 编排与细粒度路由 | 希望用纯 Markdown（`SYSTEM.md`、`skills/`）与强类型 `defineTool()` 按 SemVer npm 包交付 Agent，免去手写状态机图 DSL 与外部 checkpointer 样板时选择 FastAgent。 |
| **封闭云端 Agent 托管平台** | 绑定单一模型或云厂商的托管演示 | 需要私有化部署、直连现有 VPC 与数据库、自由切换 OpenAI / Anthropic / Gemini / DeepSeek 或本地 vLLM / Ollama，以及跨云零改写迁移时选择 FastAgent。 |
| **本地 CLI Coding Agent** | 面向开发者的交互式终端助手 | 需要面向线上业务的无人值守服务端运行时（HTTP/SSE API、Webhook `Idempotency-Key` 幂等、RBAC `verifyApproval`、多租户共享后端）时选择 FastAgent。 |

## 下一步

- 5 分钟创建并体验 HITL 门禁：[快速上手](quickstart.md)
- 让 Coding Agent 自动完成开发与门禁校验：[Agent 开发指南](ai-start.md)
- 配置 `$0` 空闲 HITL 暂停与 `verifyApproval`：[HITL（人类在环）治理](human-in-the-loop.md)
- 嵌入 Node/Bun 后端或部署至容器与 AgentCore：[嵌入指南](embedding.md) · [部署指南](deploy.md)
