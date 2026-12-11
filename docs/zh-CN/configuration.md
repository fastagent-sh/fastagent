---
title: 配置指南
description: "查阅 fastagent.config.ts 全字段、配置优先级、环境变量与 HTTP 服务设置，以及模型、Codemode、密钥、存储与追踪专题指南入口。"
status: current
---

# 配置指南

[← 文档总览](README.md) · [English](../configuration.md) · **简体中文** · [日本語](../ja/configuration.md)

> [!TIP]
> 想按专题快速上手？可直接跳转至[提示词、规则与 Agent Skills](prompts-and-skills.md)、[工具与 Codemode](tools.md)、[模型与提供商](models.md)、[密钥与运行时上下文层](secrets.md)、[会话、记忆与持久化存储](sessions-and-storage.md)或[可观测性与 OpenTelemetry](observability.md)。

FastAgent 将提交到 Git 的**不可变 Agent 定义**（`fastagent.config.ts`、`SYSTEM.md`、`AGENTS.md`、`skills/`、`.mcp.json`、`src/tools/`）与运行时注入的**环境密钥、叠加层和存储**严格分离。

| 配置项 | 存放位置 | 专题指南 |
| --- | --- | --- |
| 常驻指令、技能、斜杠模板 | `AGENTS.md`、`SYSTEM.md`、`skills/`、`prompts/` | [提示词、规则与 Skills](prompts-and-skills.md) |
| 强类型 TypeScript 工具与单轮批处理 | `src/tools/`（`defineTool`）、`codemode` | [工具与 Codemode](tools.md) |
| 外部 MCP 工具服务器 | `.mcp.json` / `mcp.json` 或 `mcpServers` | [MCP 服务器](mcp.md) |
| 模型、引擎、沙箱、自定义网关 | `fastagent.config.ts` | [模型与提供商](models.md) · [沙箱](sandboxes.md) |
| 密钥、上下文层、存储、OTLP 追踪 | `.env`、CLI 参数、`FASTAGENT_*` / `OTEL_*`、`openAgent()` | [密钥与上下文层](secrets.md) · [存储](sessions-and-storage.md) |

## Agent 默认配置（`fastagent.config.ts`）

所有字段均可选，传入未知字段会在启动时立即报错。切勿在配置文件中硬编码密钥——涉及密钥的模型提供商或工具请使用 [`needs()`](secrets.md) 包装。

```ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-opus-5-5",
  thinkingLevel: "high",
  harness: "pi-durable",
  sandbox: "off",
  codingTools: true,
  codemode: false,
  maxSteps: 40,
  starters: ["Summarize today's open incidents"],
});
```

| 字段 | 默认值 | 作用 |
| --- | --- | --- |
| `model` | 无 | 默认 `provider/modelId`（[模型与提供商](models.md)） |
| `thinkingLevel` | 随引擎默认 | 推理强度：`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max` |
| `harness` | `"pi-durable"` | `"pi-durable"` 或 `"dsh"`（需安装 `@fastagent-sh/harness-dsh`） |
| `sandbox` | `"off"` | `"off"`、`"workspace"`、`"read-only"`、`"e2b"`、`"vercel:read-only"`、`{ provider, mode, options }` 或自定义 `SandboxProvider`（[沙箱](sandboxes.md)） |
| `codingTools` | `true` | 内置 `read`、`write`、`edit`、`bash`：`true`、`false` 或子集如 `["read"]` |
| `codemode` | `false` | QuickJS-WASM 单轮批处理（`true`、`false` 或 `CodemodeOptions`，详见[工具与 Codemode](tools.md)） |
| `maxSteps` | 无上限 | 单轮消息最大模型步骤（工具轮次）上限，超出后返回 `incomplete` |
| `starters` | 无 | 最多 6 条示例引导词（每条 ≤ 200 字符），通过 `info().starters` 暴露 |
| `providers` | `[]` | 自定义 OpenAI 兼容网关（`defineOpenAICompatibleProvider()`，可配合 `needs()`） |
| `mcpServers` | 无 | 接入的 [MCP 工具服务器](mcp.md) |

## 模型选择

优先级（从高到低）：

```text
--model / openAgent({ model }) > FASTAGENT_MODEL > 运行时上下文层 defaults.model > fastagent.config.ts
```

### 自定义模型与自托管兼容网关

在 `fastagent.config.ts` 中使用 `defineOpenAICompatibleProvider()` 接入 vLLM、Ollama、LiteLLM 或私有 OpenAI 兼容端点，完整示例见[模型与提供商](models.md)。

## Harness 与沙箱选择

```text
--harness > FASTAGENT_HARNESS > fastagent.config.ts 中的 harness > "pi-durable"
--sandbox > FASTAGENT_SANDBOX > fastagent.config.ts 中的 sandbox > "off"
```

`pi-durable` 与 `@fastagent-sh/harness-dsh` 通过统一 `SandboxProvider` 执行完全一致的隔离边界，并共享持久化凭据、中断状态、`codemode` 存储与会话映射，详见[沙箱与执行隔离](sandboxes.md)。

## `codemode` 工具聚合

开启 `codemode: true`（或传入 `{ timeoutMs, memoryLimitBytes, maxOutputTokens, inlineBudget }`）会按需加载受隔离的 QuickJS-WASM 批处理工具，在单轮内并发调用只读工具与 MCP，同时对 `requiresApproval` 工具默认拒绝执行。完整用法见[工具与单轮工具批处理（Codemode）](tools.md)。

## 运行时上下文层（`layers`）

通过 `--layer <path>`、`FASTAGENT_LAYERS` 或 `openAgent({ layers })` 在运行时为编译产物叠加组织、团队或工作区级 `instructions`、`skills`、`hideSkills`、`defaults` 与 `mcpServers`（从宽到窄合并），详见[密钥与运行时上下文层](secrets.md)。

## 认证与密钥

### 在代码中声明密钥

用 `needs([...], (secrets) => ...)` 包装所有依赖密钥的工具与自定义网关，确保缺失必填密钥时启动即报错，并支持通过 `await agent.updateSecrets(nextSecrets)` 在线无重启轮换。详见[密钥与运行时上下文层](secrets.md)。

## HTTP 服务与 API Key

```text
port   dev: --port > 8787              start: --port > PORT > 8787
bind   dev: --bind > 127.0.0.1         start: --bind > 0.0.0.0
auth   --key > FASTAGENT_API_KEY       （支持逗号分隔多 Key 零停机轮换）
```

- `fastagent dev` 在未设置 `FASTAGENT_API_KEY` 时会自动在 `.fastagent/dev/api-key` 生成本地密钥。
- `fastagent start` 未提供密钥时不会暴露 `/v1/*`（仅响应 `GET /health`）。
- 设置 `FASTAGENT_PROTOCOLS=all`（或 `--protocols ui-stream,ag-ui,a2a`）可在服务端直接挂载协议路由。

## 存储：SQLite 与 PostgreSQL

- **本地 SQLite（默认）：** 存放在 `<root>/.state/`，采用独占单写 WAL 模式。
- **共享 PostgreSQL：** 设置 `FASTAGENT_DATABASE_URL` + `FASTAGENT_NAME`（或向 `openAgent()` 传入 `openPostgresDatabase()`），适合无状态容器与高密度多租户共享池（每租户约 0.3 MB 内存）。

连接池、分叉、压缩与优雅停机详见[会话、记忆与持久化存储](sessions-and-storage.md)。

## 日志与 OpenTelemetry 追踪

配置 `FASTAGENT_LOG_LEVEL`（`debug` | `info` | `warn` | `error`）与 `OTEL_EXPORTER_OTLP_ENDPOINT` 即可导出隐私安全的 OTLP/HTTP GenAI 链路追踪与 W3C `traceparent` 关联，绝不外泄提示词、回复、工具参数或密钥。详见[可观测性与 OpenTelemetry](observability.md)。

## 下一步

- 查阅全部 CLI 命令与退出码：[CLI 参考](cli.md)。
- 查阅 4 个 npm 包与子入口导出：[API 参考](api-reference.md)。
- 配置生产容器与云端部署：[部署指南](deploy.md)。
