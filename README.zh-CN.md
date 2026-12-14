<p align="center">
  <a href="https://github.com/fastagent-sh/fastagent"><img src="https://raw.githubusercontent.com/fastagent-sh/fastagent/main/assets/hero.png" alt="FastAgent: The open-source runtime for durable agents." width="860"></a>
</p>

<h1 align="center">用 TypeScript 交付持久化、生产级的 AI Agent。</h1>

<p align="center">
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/README.md">English</a> · <strong>简体中文</strong> · <a href="https://github.com/fastagent-sh/fastagent/blob/main/README.ja.md">日本語</a>
</p>

<p align="center">
  开箱内置 <strong>HITL（人类在环）</strong>、<strong>隔离沙箱</strong>、<strong>Agent Skills 与 MCP</strong> 及<strong>断点续传流</strong>。<br>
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
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/human-in-the-loop.md">HITL</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/sandboxes.md">沙箱隔离</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/protocols.md">AG-UI / A2A</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/embedding.md">嵌入应用</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/deploy.md">部署指南</a> ·
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/README.md">中文文档</a>
</p>

<p align="center">
  <img src="https://cdn.jsdelivr.net/gh/fastagent-sh/fastagent@main/assets/demo.svg" alt="Use fastagent invoke --last to reopen the session in a new process and add a rollback plan to release.md." width="860">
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

FastAgent 是专为线上后端应用与云服务打造的生产级 AI Agent（智能体）基础设施。将纯 `SYSTEM.md`、`AGENTS.md`、AAIF `skills/`、`.mcp.json` 与强类型 TypeScript 工具直接变为跨 **OpenAI、Anthropic、Gemini、DeepSeek、本地模型、任意技术栈与任意云端**的持久化服务：

| 生产级核心需求 | FastAgent 的内置解法 |
| --- | --- |
| **零状态机样板定义与工具编排** | 纯 `SYSTEM.md`、`AGENTS.md`、AAIF `skills/`、`.mcp.json` 与强类型 `defineTool()`，配合 **`codemode`** 在单轮内安全并发编排和过滤只读工具，支持任意主流或本地模型 |
| **持久化状态与自动 Scale to Zero** | 独立持久化状态层（内置 SQLite 与 PostgreSQL），具备单写一致性、`idempotencyKey` 幂等去重与崩溃恢复；无任务运行时自动缩容至 `$0` |
| **内置 HITL 暂停与治理** | 对敏感工具暂停等待人工审批（`requiresApproval`）或结构化输入（`api.requestInput()`），等待期同样 `$0` 空闲，唤醒前复核权限（`verifyApproval`）并接着执行 |
| **隔离沙箱，密钥永不进入沙箱** | 统一 **`SandboxProvider`** 隔离边界，支持本地 OS 沙箱、主流云端沙箱或自定义适配器；运行时密钥（`needs()`）绝不进入沙箱环境 |
| **无缝接入任意前端或后端** | 开放 HTTP/SSE **Agent API**（支持 **`?after=` 断点续传流**），零 Node 依赖协议适配器直出 **`useChat()`**、**`AG-UI 1.0`**（含 HITL 恢复）与 **`A2A 1.0`** |
| **无锁定部署到任意环境** | 支持**进程内嵌入**（`openAgent()`）、**HTTP 私有化自托管**（Docker / K8s / 内网）或**云端按需缩容至零**（Fly.io、Railway、Cloud Run、AWS Bedrock AgentCore），内置隐私安全的 **OpenTelemetry** 追踪 |

### 为多租户规模与低云成本而设计

- **直跑边缘与浏览器（约 57 kB gzipped）**：`@fastagent-sh/client` 零 Node.js 与云厂商 SDK 依赖，可直接运行在浏览器与边缘运行时。
- **毫秒级冷启动与高租户密度**：冷启动约 100 ms，每租户仅占约 0.3 MB 内存，一台小规格服务器即可在共享数据库连接池上服务数百个活跃租户（[基准测试 →](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/benchmarks.md)）。
- **只为活跃任务付费（空闲 `$0`）**：会话状态持久化在计算进程之外的存储层中，请求间隙与 HITL 暂停等待期间算力均自动缩容至零。
- **默认内置安全与运行时一致性保障**：自动化安全与一致性测试持续验证单写隔离、`.env*` 与子进程密钥边界、唤醒前 `verifyApproval` 以及防绕过 HITL 的 `codemode` 约束，覆盖所有支持的运行时 Harness。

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
  <img src="https://raw.githubusercontent.com/fastagent-sh/fastagent/main/assets/lifecycle.svg" alt="Build an agent directory into an npm package, then embed it in your app or serve it over HTTP using the same Agent API." width="860">
</p>

## 团队采用 FastAgent 的两种主要方式

### 方式 1：零侵入嵌入现有 Node/Bun 后端（`openAgent`）

完整保留自有用户鉴权、VPC 与共享数据库连接池（例如 PostgreSQL），支持在线密钥热轮换与运行时上下文 `layers` 叠加：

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

### 方式 2：无状态容器、Scale-to-Zero 云托管与隔离沙箱

```bash
# 无状态 Kubernetes / Cloud Run / ECS 容器（外置共享数据库存储，无需 /data 卷）
fastagent deploy init docker && fastagent deploy check

# Fly.io / Railway 空闲缩容容器，通过 POST /v1/invoke 按需唤醒
fastagent deploy init fly

# 本地 OS 沙箱或可插拔云端沙箱（e2b, vercel, modal, opensandbox, cloudflare）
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

所有调用方共享唯一契约 [Agent API](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/agent-api.md)；共享服务层在可插拔的运行时 Harness 之上统一执行 HITL 治理、`codemode`、上下文 `layers`、隐私安全的 OpenTelemetry 追踪与 `SandboxProvider` 隔离：

```text
调用方 (@fastagent-sh/client · openAgent · CLI · ui-stream · AG-UI 1.0 · A2A 1.0 · AgentCore SigV4)
                                           │  Agent API (/v1)
┌──────────────────────────────────────────▼──────────────────────────────────────────┐
│ 统一共享服务层 (@fastagent-sh/fastagent)                                            │
│  构建与 Layers · needs() 与 updateSecrets() · HITL (verifyApproval) · codemode      │
│  可插拔 SandboxProvider (off | 本地 OS | 云端沙箱 | 自定义适配器)                   │
└─────────────────────┬─────────────────────────────────────────┬─────────────────────┘
                      │ (懒加载)                                │ (可选懒加载)
          ┌───────────▼───────────┐                 ┌───────────▼───────────┐
          │ pi-durable (默认)     │                 │ @fastagent-sh/        │
          │ 单写持久化状态        │                 │ harness-dsh           │
          │ (SQLite / PostgreSQL) │                 │ 单写持久化状态        │
          └───────────────────────┘                 └───────────────────────┘
```

## 选型对比

FastAgent 与 `@ai-sdk/react` 等前端库互补，专注做好持久化服务端运行时层（见[完整选型对比](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/overview.md#选型对比)）：

| 当你在评估… | FastAgent 的定位与互补方式 |
| --- | --- |
| **Vercel AI SDK（`ai` / `useChat`）** | **直接互补。** 前端继续用 `@ai-sdk/react` `useChat()`，在 BFF 路由接入 `@fastagent-sh/client/ui-stream`，即可获得持久化会话、崩溃恢复、`$0` 空闲 HITL 暂停与隔离沙箱，无需自建状态层。 |
| **工作流图框架（LangGraph 等）** | **零 Graph DSL。** 直接用 Markdown（`SYSTEM.md`、`skills/`）与 `defineTool()` 编写 Agent，无需手写状态机节点与 checkpointer 样板。 |
| **封闭云端 Agent 托管平台** | **开放可迁移。** 同一份构建产物可进程内嵌入、跑在自有 Docker/K8s/Fly.io/Railway，或部署到 AWS Bedrock AgentCore，模型可自由切换 OpenAI、Anthropic、Gemini、DeepSeek 或本地 vLLM/Ollama。 |
| **本地 CLI Coding Agent** | **服务端多调用方运行时。** 面向 HTTP/SSE API、多租户共享后端、Webhook 幂等与 CI 门禁，而非个人笔记本终端交互。 |

## 生产级示例

从 [`examples/`](https://github.com/fastagent-sh/fastagent/tree/main/examples) 直接克隆完整项目：

| 示例项目 | 运行拓扑 | 关键特性 |
| --- | --- | --- |
| [**多租户 SaaS Copilot**](https://github.com/fastagent-sh/fastagent/tree/main/examples/saas-copilot) | 进程内嵌入（Hono + Web UI + PostgreSQL） | 共享 `openPostgresDatabase()`、`verifyApproval`、零构建交互式 Web UI、`useChat()`（`ui-stream`）与 `AG-UI 1.0`、可续传 SSE |
| [**GitHub 仓库协作 Agent**](https://github.com/fastagent-sh/fastagent/tree/main/examples/github-repo-agent) | 自托管 + GitHub Actions | `@fastagent` Issue/PR 持久对话、CI 失败日志诊断、每周积压 Issue 巡检、维护者审批写回 |
| [**24/7 X 增长运营 Agent（Duang）**](https://github.com/fastagent-sh/fastagent/tree/main/examples/x-growth-agent) | 云端 Cron + Duang 实时数据 | 按次监测 X 实时动态与 `codemode` 并发扫描、事实核验起草、`$0` 休眠编辑审批发布、宿主零裸露 X 密钥 |

## 软件包与文档导航

| 包名 | 职责 | 运行时基线 |
| --- | --- | --- |
| [`create-fastagent`](https://github.com/fastagent-sh/fastagent/blob/main/packages/create-fastagent/README.md) | 单命令项目脚手架（`npm create fastagent@latest`） | Node ≥ 22.22 或 Bun ≥ 1.4.4 |
| [`@fastagent-sh/fastagent`](https://www.npmjs.com/package/@fastagent-sh/fastagent) | 核心运行时、`openAgent`、`defineTool`、`defineOpenAICompatibleProvider`、`openPostgresDatabase`、CLI、`./harness`、`./agentcore` 与 `./sandboxes/{e2b,vercel,modal,opensandbox,cloudflare}` | Node ≥ 22.22（推荐 24/26 LTS）或 Bun ≥ 1.4.4 |
| [`@fastagent-sh/client`](https://github.com/fastagent-sh/fastagent/blob/main/packages/client/README.md) | 零 Node 依赖客户端（`connectAgent`、`./auth`、`./agentcore`）与协议适配器（`./ui-stream`、`./ag-ui`、`./a2a`） | Node 22+、浏览器、边缘运行时、Deno、Bun（ES2024） |
| [`@fastagent-sh/harness-dsh`](https://github.com/fastagent-sh/fastagent/blob/main/packages/harness-dsh/README.md) | 可选 DeepSeek Harness（`@deepseek-ai/dsh`）适配器，具备 100% Agent API、HITL、`codemode` 与 `SandboxProvider` 对等支持 | Node ≥ 22.22（推荐 24/26 LTS）或 Bun ≥ 1.4.4 |

**中文文档（[docs/zh-CN/](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/README.md)）：**
[产品概览](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/overview.md) · [快速上手](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/quickstart.md) · [Coding Agent 指南](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/ai-start.md) · [提示词与技能](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/prompts-and-skills.md) · [工具与 Codemode](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/tools.md) · [模型与提供商](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/models.md) · [MCP](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/mcp.md) · [会话与存储](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/sessions-and-storage.md) · [HITL（人类在环）](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/human-in-the-loop.md) · [沙箱隔离](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/sandboxes.md) · [密钥与上下文层](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/secrets.md) · [配置指南](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/configuration.md) · [打包与 CI](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/packaging-and-ci.md) · [嵌入指南](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/embedding.md) · [前端与多智能体协议](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/protocols.md) · [部署指南](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/deploy.md) · [基准测试](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/benchmarks.md) · [可观测性](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/observability.md) · [远端与客户端](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/remotes.md) · [技术架构](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/architecture.md) · [Agent API](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/agent-api.md) · [CLI 参考](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/cli.md) · [API 参考](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/api-reference.md) · [错误码](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/errors.md) · [故障排查](https://github.com/fastagent-sh/fastagent/blob/main/docs/zh-CN/troubleshooting.md)

## 贡献与开源协议

欢迎贡献——详见 [CONTRIBUTING.md](https://github.com/fastagent-sh/fastagent/blob/main/CONTRIBUTING.md) 与 [SECURITY.md](https://github.com/fastagent-sh/fastagent/blob/main/SECURITY.md)。基于 [MIT](https://github.com/fastagent-sh/fastagent/blob/main/LICENSE) 协议开源。
