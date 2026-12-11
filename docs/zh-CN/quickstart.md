---
title: 快速上手
description: "5 分钟从零创建、登录、编写带 HITL（人类在环）门禁的强类型工具，并编译运行生产级 FastAgent 服务。"
status: current
---

# 快速上手

[← 文档总览](README.md) · [English](../quickstart.md) · **简体中文** · [日本語](../ja/quickstart.md)

只需 5 分钟，你将完成 Agent 脚手架初始化、模型登录、添加带 HITL（人类在环）门禁的强类型 TypeScript 工具、本地热重载运行以及生产包编译。

**环境要求：** Node ≥ 22.22（推荐 Node 24/26 LTS）或 Bun ≥ 1.4.4。

> [!NOTE]
> **仅从前端或边缘函数调用远端 Agent？** 只需安装 **`npm i @fastagent-sh/client`**（零 Node.js 依赖；切勿在调用端安装 `@fastagent-sh/fastagent`）。

## 1. 创建或接管 Agent 目录

```bash
npm create fastagent@latest my-agent
# 或：pnpm create fastagent@latest my-agent
# 或：bun create fastagent my-agent
cd my-agent
```

已有包含 `AGENTS.md`、`SYSTEM.md`、`skills/` 或 `.mcp.json` 的目录？直接在该目录执行 `npm create fastagent@latest`（或在现有应用内执行 `npm create fastagent@latest agents/support`），即可原位保留原有文件并补齐项目配置。

> [!TIP]
> 在项目目录内通过 `npx @fastagent-sh/fastagent <cmd>`、`pnpm exec fastagent <cmd>` 调用，或全局安装 `npm i -g @fastagent-sh/fastagent`（会自动转发到项目本地版本）。切勿运行 `npx fastagent`（同名无关包）。

## 2. 登录模型提供商并配置默认模型

完成一次登录，支持 OpenAI、Anthropic、Gemini、DeepSeek 等主流模型提供商（或在 `.env` 中配置对应 API Key，也可通过 [`defineOpenAICompatibleProvider`](configuration.md#自定义模型与自托管兼容网关) 零成本直连本地 Ollama / vLLM）：

```bash
npx @fastagent-sh/fastagent login
```

在 `fastagent.config.ts` 中设置默认 `model`（可用 `npx @fastagent-sh/fastagent models` 搜索支持的 `provider/modelId`）：

```ts
// fastagent.config.ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-opus-5-5",
  codingTools: false, // 需要操作工作区文件时设为 `true` 或 `["read", "bash"]`
});
```

发送第一条持久化消息：

```bash
npx @fastagent-sh/fastagent invoke "Summarize SYSTEM.md in one sentence"
```

## 3. 添加带 HITL 审批门禁的强类型工具

新建 `src/tools/send-credit.ts`。`src/tools/` 下的文件会自动发现加载，`defineTool` 同时兼容 `pi-durable` 与 `dsh`，支持 JSON Schema（`as const`）或任意 Standard JSON Schema v1（Zod v4、Valibot、ArkType、Effect Schema）：

```ts
// src/tools/send-credit.ts
import { defineTool } from "@fastagent-sh/fastagent";

export default defineTool({
  name: "send_credit",
  description: "Grant promotional account credit in USD to a customer.",
  parameters: {
    type: "object",
    properties: {
      email: { type: "string" },
      usd: { type: "number", minimum: 1 },
    },
    required: ["email", "usd"],
    additionalProperties: false,
  } as const,
  requiresApproval: ({ email, usd }) =>
    usd > 25 ? { summary: `Approve $${usd} credit for ${email}`, includeArgs: true } : false,
  async execute({ email, usd }) {
    return `Credited $${usd} to ${email}`;
  },
});
```

触发一笔超过 `$25` 的额度发放：

```bash
npx @fastagent-sh/fastagent invoke --conversation demo "Grant $50 credit to ada@example.com using send_credit"
```

由于 `$50 > $25`，`invoke` 会将轮次持久化挂起（`$0` 算力休眠，退出码 `2`）并在 `stderr` 打印精确的恢复命令：

```text
[tool] send_credit
[interrupt] send_credit: Approve $50 credit for ada@example.com (int_1692a9c7-...)
[fastagent] paused (awaiting_approval): next: fastagent interrupt approve int_1692a9c7-... --session hWbCjihdLPg.3
```

执行批准命令即可唤醒并完成该轮次（未全局安装 `fastagent` 时前加 `npx @fastagent-sh/fastagent`）：

```bash
npx @fastagent-sh/fastagent interrupt list
npx @fastagent-sh/fastagent interrupt approve <int_id> --session <ses_id>
# stdout -> Approved and credited $50 to ada@example.com.
```

## 4. 本地热重载开发（`dev`）

```bash
npm run dev
```

`fastagent dev` 在 `http://127.0.0.1:8787` 启动本地 [Agent API](agent-api.md) 服务：
- 修改 `SYSTEM.md`、`AGENTS.md`、`skills/`、`prompts/` 和 `.env` 均无需重启即可实时生效（`.env` 通过 `updateSecrets()` 原地热更新密钥）；
- 修改 `src/`、`fastagent.config.ts`、`.mcp.json` 或 `package.json` 会在当前活跃轮次结束后平滑重启；
- 在 `.env` 中设置 `FASTAGENT_API_KEY`（可配合 `--protocols all`），即可直接用 `@fastagent-sh/client`、`useChat()` 或 `AG-UI 1.0` 前端联调。

## 5. 生产编译与启动

```bash
npm run build                                    # 类型检查并构建标准 npm 包至 dist/
npx @fastagent-sh/fastagent start                # 以生产模式启动编译后的 dist/ 制品
```

## 下一步

- **用纯文件编写提示词、规则与渐进式 Skills：** [提示词、规则与 Agent Skills](prompts-and-skills.md)
- **编写更多强类型工具或开启单轮 `codemode`：** [工具与单轮工具批处理（Codemode）](tools.md)
- **配置模型、本地 Ollama/vLLM 与密钥隔离：** [模型与提供商](models.md) · [密钥与运行时上下文层](secrets.md)
- **在本地 OS 或云端沙箱中隔离工具：** [沙箱与执行隔离](sandboxes.md)
- **接入 React `useChat()`、`AG-UI 1.0` 或 `A2A 1.0`：** [前端与多智能体协议](protocols.md)
- **嵌入 Node/Bun 后端或部署容器 / AgentCore：** [嵌入指南](embedding.md) · [部署指南](deploy.md)
