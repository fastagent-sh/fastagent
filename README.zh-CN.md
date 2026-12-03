<p align="center">
  <a href="https://github.com/fastagent-sh/fastagent"><img src="https://raw.githubusercontent.com/fastagent-sh/fastagent/main/assets/hero.png" alt="FastAgent — 构建持久化 AI Agent 的 TypeScript 框架。" width="860"></a>
</p>

<h3 align="center">构建持久化 AI Agent 的 TypeScript 框架。</h3>

<p align="center">
  <a href="https://github.com/fastagent-sh/fastagent/blob/main/README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  与 Coding Agent 协同开发，按标准 npm 包交付——零侵入嵌入 <strong>Node/Bun 与 Postgres</strong>，或以 <strong><code>$0</code> 休眠部署至任意云端</strong>。<br>
  开箱内置防崩溃会话、<strong><code>$0</code> 休眠人工审批</strong>、<strong>QuickJS-WASM <code>codemode</code></strong> 与<strong>本地 OS / 云端 MicroVM 沙箱</strong>。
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
  <img src="https://cdn.jsdelivr.net/gh/fastagent-sh/fastagent@main/assets/demo.svg" alt="FastAgent 工作流：用 Markdown 与 TypeScript 编写，本地持久化运行，以 $0 算力休眠等待人工审批，并部署至任意宿主。" width="860">
</p>

## 为什么选择 FastAgent？

就像 **AI Agent 领域的 Next.js / Hono**——直接用 Git 里的开放标准文件组织代码，让人类工程师与 Coding Agent（Claude Code、Codex、Cursor、Pi）无缝协同开发、类型检查、打包并上线。可视化画布与私有图 DSL 破坏了 Git/PR 审查闭环，而裸调 LLM SDK 则需要耗费数周手写崩溃恢复、人工审批状态机、SSE 断线续传、密钥防泄漏与命令沙箱。

| 生产落地痛点 | FastAgent 开箱内建能力 |
| --- | --- |
| 图 DSL 难以被 Coding Agent 编写与 Code Review | **零 DSL：** 纯 `SYSTEM.md`、`AGENTS.md`、AAIF `skills/`、`.mcp.json`、强类型 TS 工具与 `--json` CLI |
| 发版、崩溃或页面刷新导致长任务丢失 | **单写持久化会话**（SQLite / PostgreSQL）+ **可续传 SSE（`after` 游标）** |
| 高危写操作等待人工确认时白烧容器算力 | **`$0` 算力休眠的 HITL 审批与 `api.requestInput`** + **`verifyApproval` 唤醒二次重检** |
| 多跳 MCP / API 只读查询浪费 N+1 轮模型往返 | **可选 QuickJS-WASM `codemode`：** 单轮并发扇出与本地裁剪，严禁绕过审批门禁 |
| 现有后端已有完备鉴权与 PostgreSQL 数据库 | **零侵入 Node/Bun 嵌入**（`openAgent()` + 单查询合并 500 租户续租的 `openPostgresDatabase()`） |
| Shell 与文件工具存在宿主机密钥泄漏风险 | **子进程环境清洗**、**`deploy check`**、**本地 OS 内核沙箱**与 **5 大云端 MicroVM 适配器** |

## 5 分钟快速上手

环境要求：**Node ≥ 22.22**（推荐 Node 24/26 LTS）或 **Bun ≥ 1.4.4**。前端与边缘函数调用端**仅需安装 `npm i @fastagent-sh/client`**（零 Node.js 依赖）。

```bash
npm create fastagent@latest my-agent   # 或：pnpm create fastagent@latest / bun create fastagent
cd my-agent
npx @fastagent-sh/fastagent login      # 登录模型提供商（或在 .env 中设置 API Key）
npm run dev                            # 启动带热重载的本地 Agent API 服务 (:8787)
```

**使用 Coding Agent 开发？** 直接把下面这句话发给 Claude Code、Codex、Cursor 或 Pi：

> Read https://raw.githubusercontent.com/fastagent-sh/fastagent/main/docs/ai-start.md and build an agent in this directory.

## 用 Markdown 与 TypeScript 编写，按 SemVer npm 包发布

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

在 CI 中执行确定性门禁并编译为不可变 SemVer ESM 包（`dist/`）：

```bash
npm exec -- fastagent info --json
npm exec -- fastagent build --json          # 执行 tsc，输出含 SHA-256 指纹与 peerDependencies 的 dist/
npm exec -- fastagent deploy check --json   # 若 .env*、.fastagent/ 或 .state/ 可能泄漏则阻断构建
```

<p align="center">
  <img src="https://raw.githubusercontent.com/fastagent-sh/fastagent/main/assets/lifecycle.svg" alt="FastAgent 软件工程生命周期：编写、编译门禁、嵌入或按需缩容部署。" width="860">
</p>

## 两大核心切入点与零改写扩展路径

### 切入点 1：零侵入嵌入现有 Node/Bun 与 PostgreSQL 后端（`openAgent`）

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

### 切入点 2：无状态 PG 容器、Scale-to-Zero 云托管与 MicroVM 沙箱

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
import { agUiHandler } from "@fastagent-sh/client/ag-ui"; // AG-UI 1.0（CopilotKit / kage，原生支持 HITL 恢复）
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
