<p align="center">
  <a href="https://github.com/fastagent-sh/fastagent"><img src="https://raw.githubusercontent.com/fastagent-sh/fastagent/main/assets/hero.png" alt="FastAgent — 用 TypeScript 交付持久化、生产级的 AI Agent。" width="860"></a>
</p>

<h3 align="center">用 TypeScript 交付持久化、生产级的 AI Agent。</h3>

<p align="center">
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  开箱内置<strong>人工审批</strong>、<strong>隔离沙箱</strong>、<strong>Agent Skills 与 MCP</strong> 及<strong>断点续传流</strong>。<br>
  支持嵌入自有应用、通过 HTTP 私有化服务任意技术栈，或在任意云端按需缩容至零。
</p>

<p align="center">
  <a href="https://github.com/fastagent-sh/fastagent/actions/workflows/ci.yml"><img src="https://github.com/fastagent-sh/fastagent/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://www.npmjs.com/package/@fastagent-sh/fastagent"><img src="https://img.shields.io/npm/v/@fastagent-sh/fastagent.svg" alt="npm version"></a>
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/LICENSE"><img src="https://img.shields.io/npm/l/@fastagent-sh/fastagent.svg" alt="MIT License"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/node/v/@fastagent-sh/fastagent.svg" alt="Node version"></a>
  <a href="https://github.com/fastagent-sh/fastagent/stargazers"><img src="https://img.shields.io/github/stars/fastagent-sh/fastagent?style=social" alt="GitHub stars"></a>
  <a href="https://x.com/kid7st"><img src="https://img.shields.io/badge/follow-%40kid7st-000?logo=x" alt="follow @kid7st"></a>
</p>

<p align="center">
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/quickstart.md"><strong>快速上手</strong></a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/ai-start.md">Coding Agent 指南</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/human-in-the-loop.md">人类在环审批</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/sandboxes.md">沙箱隔离</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/protocols.md">AG-UI / A2A</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/embedding.md">嵌入应用</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/deploy.md">部署指南</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/README.md">中文文档</a>
</p>

<p align="center">
  <img src="https://cdn.jsdelivr.net/gh/fastagent-sh/fastagent@main/assets/demo.svg" alt="FastAgent 工作流：用 Markdown 与 TypeScript 创建，本地持久化调试，安全构建部署，并接入任意前端或后端。" width="860">
</p>

## 5 分钟快速上手

环境要求：**Node ≥ 22.22**（推荐 Node 24/26 LTS）或 **Bun ≥ 1.4.4**。前端与边缘函数调用端**仅需安装 `npm i @fastagent-sh/client`**（压缩包约 57 kB，零 Node.js 依赖）。

```bash
npm create fastagent@latest my-agent   # 或：pnpm create fastagent@latest / bun create fastagent
cd my-agent
npx @fastagent-sh/fastagent login      # 登录模型提供商（或配置 .env / 本地 Ollama）
npm run dev                            # 启动带热重载的本地 Agent API 服务 (:8787)
```

**交给 Claude Code、Codex、Cursor 或 Pi 自动开发？** 直接复制下面这句提示词，让 Coding Agent 按完整门禁搭建并验证项目：

```text
Read https://raw.githubusercontent.com/fastagent-sh/fastagent/main/docs/ai-start.md and build a FastAgent in this directory.
```

## 为什么选择 FastAgent？

FastAgent 是专为线上后端应用与云服务打造的生产级 Agent 基础设施。将纯 `SYSTEM.md`、`AGENTS.md`、AAIF `skills/`、`.mcp.json` 与强类型 TypeScript 工具直接变为跨**任意模型、任意技术栈与任意云端**的持久化服务：

| 生产级核心需求 | FastAgent 的内置解法 |
| --- | --- |
| **零状态机样板定义与大规模工具编排** | 纯 `SYSTEM.md`、`AGENTS.md`、AAIF `skills/`、`.mcp.json` 与强类型 `defineTool()` + QuickJS-WASM **`codemode`** 单轮并发编排大批量工具，支持任意主流/自托管模型 |
| **持久化状态与自动 Scale to Zero** | 会话状态持久化至 SQLite 或 PostgreSQL，内置单写租约锁、`idempotencyKey` 幂等去重与崩溃恢复；无任务运行时自动缩容至 `$0` |
| **高危操作安全审批与断点恢复** | 对敏感工具暂停等待人工审批（`requiresApproval`）或结构化输入（`api.requestInput()`），等待期同样 `$0` 空闲，唤醒前复核权限（`verifyApproval`）并接着执行 |
| **一行切换任意沙箱，密钥永不进入沙箱** | 统一 **`SandboxProvider`** 覆盖本地 OS 沙箱（Seatbelt / Bubblewrap / Landlock）与 5 大云端沙箱（`E2B`、`Vercel`、`Modal`、`OpenSandbox`、`Cloudflare`）；API 密钥留在运行时内（`needs()`），不注入沙箱环境 |
| **无缝接入任意前端或后端** | 开放 HTTP/SSE **Agent API**（支持 **`?after=` 断点续传重放**），零 Node 依赖直出 **`useChat()`**、**`AG-UI 1.0`**（含审批恢复）与 **`A2A 1.0`** |
| **无锁定部署到任意环境** | 支持**进程内嵌入**（`openAgent()`）、**HTTP 私有化自托管**（Docker / K8s / 内网）或**云端按需缩容至零**（Fly.io、Railway、Cloud Run、AWS Bedrock AgentCore），内置 **OpenTelemetry** 追踪 |

### 为多租户规模与低云成本而设计

- **直跑边缘与浏览器（约 57 kB gzipped）**：`@fastagent-sh/client` 零 Node.js 与云厂商 SDK 依赖，可直接运行在浏览器与 Cloudflare Workers。
- **单机高租户密度（约 0.5 MB RSS / 租户）**：离线基准实测 `openAgent()` 冷启动约 290 ms（`npm run bench -- --budget`），单条 PostgreSQL 心跳 SQL 可合并续租多达 **500 个活跃租户**。
- **只为活跃任务付费（空闲 `$0`）**：状态持久化在 SQLite 或 PostgreSQL，在请求间隙与等待人工审批期间算力均自动缩容至零。
- **自动化安全与一致性门禁**：7 项定向 CI 变异检查（`npm run test:mutations`）持续校验租约锁、沙箱 `.env*` 排除、密钥隔离、唤醒前 `verifyApproval` 与 `codemode` 护栏，覆盖 `pi-durable` 与 `@fastagent-sh/harness-dsh`。

## 用 Markdown 与 TypeScript 编写，部署到任意环境

```text
my-agent/
├── fastagent.config.ts   # 模型、沙箱、codemode、自定义网关、MCP 服务器
├── SYSTEM.md             # 系统提示词（每轮热加载）
├── AGENTS.md             # 常驻运行规则
├── skills/               # AAIF Agent Skills (skills/<name>/SKILL.md)
└── src/tools/            # 强类型工具 (defineTool, requiresApproval, api.requestInput, needs())
```

```ts
// src/tools/issue-refund.ts
import { defineTool, needs } from "@fastagent-sh/fastagent";

export default needs(["STRIPE_SECRET_KEY"], ({ STRIPE_SECRET_KEY }) =>
  defineTool({
    name: "issue_refund",
    description: "Refund a customer charge in cents.",
    parameters: {
      type: "object",
      properties: { chargeId: { type: "string" }, amountCents: { type: "integer", minimum: 1 } },
      required: ["chargeId", "amountCents"],
      additionalProperties: false,
    } as const,
    requiresApproval: ({ chargeId, amountCents }) =>
      amountCents > 2_500
        ? {
            summary: `Approve $${(amountCents / 100).toFixed(2)} refund on ${chargeId}`,
            includeArgs: true,
            policy: { ruleId: "high-refund", ruleVersion: "v1", requiredRole: "billing-lead" },
          }
        : false,
    async execute({ chargeId, amountCents }) {
      return `Refunded ${amountCents}c on ${chargeId} (key loaded: ${STRIPE_SECRET_KEY.length > 0})`;
    },
  }),
);
```

在发布前打包为标准 npm 包（`dist/`）并运行密钥防泄漏检查：

```bash
npm exec -- fastagent info --json
npm exec -- fastagent build --json          # 执行 tsc，输出含 SHA-256 指纹与 peerDependencies 的 dist/
npm exec -- fastagent deploy check --json   # 若 .env*、.fastagent/ 或 .state/ 可能泄漏则阻断构建
```

<p align="center">
  <img src="https://raw.githubusercontent.com/fastagent-sh/fastagent/main/assets/lifecycle.svg" alt="FastAgent 工作流：用 Markdown 与 TypeScript 编写、构建与测试标准 npm 包、并支持嵌入应用、HTTP 自托管或云端缩容至零。" width="860">
</p>

## 团队采用 FastAgent 的两种主要方式

### 方式 1：零侵入嵌入现有 Node/Bun 与 PostgreSQL 后端（`openAgent`）

完整保留自有用户鉴权、VPC 与 `pg` 连接池，支持 500 租户批量续租、在线密钥热轮换与工作空间 `layers` 叠加：

```ts
import { baseEnv, openAgent, openPostgresDatabase } from "@fastagent-sh/fastagent";
import billingAgent from "@acme/billing-agent"; // 由 `fastagent build` 生成

const db = openPostgresDatabase({ url: process.env.DATABASE_URL! }, { max: 20 });

const agent = await openAgent(billingAgent, {
  name: "tenant-acme", // codingTools: false 或远程云沙箱下无需本地 root 目录
  database: db,
  secrets: { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY!, STRIPE_SECRET_KEY: vault.read("stripe") },
  env: baseEnv(process.env),
  codemode: true,
  layers: [{ id: "workspace:acme-vip", instructions: "VIP SLA: escalate refunds > $500." }],
  verifyApproval: ({ responder, policy }) =>
    responder === "user:billing-lead" || !policy?.requiredRole
      ? { ok: true }
      : { ok: false, reason: "Requires billing-lead role", mode: "reject" },
});
```

### 方式 2：无状态 PG 容器、Scale-to-Zero 云托管与 MicroVM 沙箱

```bash
# 无状态 Kubernetes / Cloud Run / ECS 容器（FASTAGENT_DATABASE_URL，无需 /data 卷！）
fastagent deploy init docker && fastagent deploy check

# Fly.io / Railway 空闲缩容容器，通过 POST /v1/invoke 按需唤醒
fastagent deploy init fly

# 本地 OS 内核沙箱（Seatbelt / bwrap / Landlock）或 5 大云微虚拟机（e2b, vercel, modal, opensandbox, cloudflare）
fastagent dev --sandbox read-only
fastagent dev --sandbox e2b
```

需要强合规 AWS 隔离（HIPAA / SOC 2 / FedRAMP）？同一份 `dist/` 制品可通过 `@fastagent-sh/fastagent/agentcore` 直接运行在会话级 **Amazon Bedrock AgentCore** MicroVM 中，并由 `@fastagent-sh/client/agentcore` 通过 IAM SigV4 调用（见[部署指南 — 轨道 3](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/deploy.md#轨道-3amazon-bedrock-agentcore-微虚拟机)）。

### 一行代码接入前端组件与多智能体收件箱（`@fastagent-sh/client`）

```ts
import { connectAgent } from "@fastagent-sh/client";
import { uiMessageStreamHandler } from "@fastagent-sh/client/ui-stream"; // @ai-sdk/react useChat()
import { agUiHandler } from "@fastagent-sh/client/ag-ui"; // AG-UI 1.0（CopilotKit 与审批收件箱，原生支持 HITL 恢复）
import { a2aHandler } from "@fastagent-sh/client/a2a"; // AAIF A2A 1.0 JSON-RPC + Agent Card

const agent = connectAgent(process.env.AGENT_URL!, { apiKey: process.env.AGENT_API_KEY! });

// 在 Next.js / Hono / Cloudflare Worker 路由中直接导出（独立服务也可传 `--protocols all`）
export const POST = agUiHandler(agent);
```

## 架构速览

所有调用方共享唯一契约 [Agent API](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/agent-api.md)；共享服务层在双 Harness 之上统一执行 HITL 审批治理、`codemode`、`layers`、零内容 OTLP 追踪与 `SandboxProvider` 隔离：

```text
调用方 (@fastagent-sh/client · openAgent · CLI · ui-stream · AG-UI 1.0 · A2A 1.0 · AgentCore SigV4)
                                           │  Agent API (/v1)
┌──────────────────────────────────────────▼──────────────────────────────────────────┐
│ 统一共享服务层 (@fastagent-sh/fastagent)                                            │
│  构建与 Layers · needs() 与 updateSecrets() · HITL (verifyApproval) · codemode      │
│  正交 SandboxProvider (off | 本地 Seatbelt/bwrap/Landlock | 5 大云端微虚拟机)       │
└─────────────────────┬─────────────────────────────────────────┬─────────────────────┘
                      │ (懒加载)                                │ (可选懒加载)
          ┌───────────▼───────────┐                 ┌───────────▼───────────┐
          │ pi-durable (默认)     │                 │ @fastagent-sh/        │
          │ SQLite / PostgreSQL   │                 │ harness-dsh           │
          │ (带栅栏单写租约)      │                 │ SQLite / PostgreSQL   │
          └───────────────────────┘                 └───────────────────────┘
```

## 选型对比

FastAgent 与 `@ai-sdk/react` 等前端库互补，专注做好持久化服务端运行时层（见[完整选型对比](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/overview.md#选型对比)）：

| 当你在评估… | FastAgent 的定位与互补方式 |
| --- | --- |
| **Vercel AI SDK（`ai` / `useChat`）** | **直接互补。** 前端继续用 `@ai-sdk/react` `useChat()`，在 BFF 路由接入 `@fastagent-sh/client/ui-stream`，即可获得 PostgreSQL 持久化、崩溃恢复、`$0` 休眠审批与沙箱隔离，无需自建状态层。 |
| **工作流图框架（LangGraph 等）** | **零 Graph DSL。** 直接用 Markdown（`SYSTEM.md`、`skills/`）与 `defineTool()` 编写 Agent，无需手写状态机节点与 checkpointer 样板。 |
| **封闭云端 Agent 托管平台** | **开放可迁移。** 同一份构建产物可进程内嵌入、跑在自有 Docker/K8s/Fly.io/Railway，或部署到 AWS Bedrock AgentCore，模型可自由切换至任意云端或本地 vLLM/Ollama。 |
| **本地 CLI Coding Agent** | **服务端多调用方运行时。** 面向 HTTP/SSE API、多租户 Postgres 连接池、Webhook 幂等与 CI 门禁，而非个人笔记本终端交互。 |

## 生产级示例

从 [`examples/`](https://github.com/fastagent-sh/fastagent/tree/main/examples) 直接克隆完整项目：

| 示例项目 | 运行拓扑 | 关键特性 |
| --- | --- | --- |
| [**多租户 SaaS Copilot**](https://github.com/fastagent-sh/fastagent/tree/main/examples/saas-copilot) | 进程内嵌入（Hono + PostgreSQL） | 共享 `openPostgresDatabase()`、`verifyApproval`、`useChat()`（`ui-stream`）与 `AG-UI 1.0`、可续传 SSE |
| [**按需唤醒 AI SRE**](https://github.com/fastagent-sh/fastagent/tree/main/examples/incident-triage-agent) | Fly.io + 告警 Webhook | `codemode` 并发诊断、`$0` 休眠 `requiresApproval` 回滚门禁、运行中 `steer` |
| [**沙箱化 PR 审查 Agent**](https://github.com/fastagent-sh/fastagent/tree/main/examples/pr-review-agent) | 自托管 + GitHub Actions | 只读 OS 沙箱、按 PR 映射 `conversation`、幂等重试 |
| [**深度调研与每日简报**](https://github.com/fastagent-sh/fastagent/tree/main/examples/deep-research-agent) | 自托管 + 外部 Cron | `codemode` 多源扇出裁剪、`/daily-brief` 模板、防崩溃长程运行 |

## 软件包与文档导航

| 包名 | 职责 | 运行时基线 |
| --- | --- | --- |
| [`create-fastagent`](https://github.com/fastagent-sh/fastagent/blob/main/packages/create-fastagent/README.md) | 单命令项目脚手架（`npm create fastagent@latest`） | Node ≥ 22.22 或 Bun ≥ 1.4.4 |
| [`@fastagent-sh/fastagent`](https://www.npmjs.com/package/@fastagent-sh/fastagent) | 核心运行时、`openAgent`、`defineTool`、`defineOpenAICompatibleProvider`、`openPostgresDatabase`、CLI、`./harness`、`./agentcore` 与 `./sandboxes/{e2b,vercel,modal,opensandbox,cloudflare}` | Node ≥ 22.22（推荐 24/26 LTS）或 Bun ≥ 1.4.4 |
| [`@fastagent-sh/client`](https://github.com/fastagent-sh/fastagent/blob/main/packages/client/README.md) | 零 Node 依赖客户端（`connectAgent`、`./auth`、`./agentcore`）与无状态协议投影（`./ui-stream`、`./ag-ui`、`./a2a`） | Node 22+、浏览器、边缘运行时、Deno、Bun（ES2024） |
| [`@fastagent-sh/harness-dsh`](https://github.com/fastagent-sh/fastagent/blob/main/packages/harness-dsh/README.md) | 可选 DeepSeek Harness（`@deepseek-ai/dsh`）适配器，具备 100% Agent API、HITL、`codemode` 与 `SandboxProvider` 对等支持 | Node ≥ 22.22（推荐 24/26 LTS）或 Bun ≥ 1.4.4 |

**中文文档（[docs/zh-CN/](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/README.md)）：**
[产品概览](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/overview.md) · [快速上手](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/quickstart.md) · [Coding Agent 指南](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/ai-start.md) · [人类在环治理](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/human-in-the-loop.md) · [沙箱隔离](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/sandboxes.md) · [配置指南](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/configuration.md) · [MCP](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/mcp.md) · [打包与 CI](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/packaging-and-ci.md) · [嵌入指南](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/embedding.md) · [前端与多智能体协议](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/protocols.md) · [部署指南](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/deploy.md) · [远端与客户端](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/remotes.md) · [技术架构](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/architecture.md) · [Agent API](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/agent-api.md) · [CLI 参考](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/cli.md) · [API 参考](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/api-reference.md) · [故障排查](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/troubleshooting.md)

## 贡献与开源协议

欢迎贡献——详见 [CONTRIBUTING.md](https://github.com/fastagent-sh/fastagent/blob/main/CONTRIBUTING.md) 与 [SECURITY.md](https://github.com/fastagent-sh/fastagent/blob/main/SECURITY.md)。基于 [MIT](https://github.com/fastagent-sh/fastagent/blob/main/LICENSE) 协议开源。
