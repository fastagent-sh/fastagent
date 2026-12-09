---
title: 配置指南
description: "配置 fastagent.config.ts、模型、自定义 OpenAI 兼容网关、codemode 工具聚合、运行时上下文层（layer.json）、密钥（needs 与 updateSecrets）、SQLite/PostgreSQL 与 OTLP 追踪。"
status: current
---

# 配置指南

> [!TIP]
> 想快速查阅单项专题？可直接跳转到[模型与提供商](models.md)、[工具与单轮工具批处理（Codemode）](tools.md)、[密钥与运行时上下文层](secrets.md)、[会话、记忆与持久化存储](sessions-and-storage.md)或[可观测性与 OpenTelemetry](observability.md)。

FastAgent 将提交到 Git 的**不可变 Agent 定义**（`fastagent.config.ts`、`SYSTEM.md`、`AGENTS.md`、`skills/`、`.mcp.json`、`src/tools/`）与运行时注入的**环境密钥、叠加层和存储**严格分离。

| 配置项 | 存放位置 |
| --- | --- |
| 常驻指令、技能、斜杠模板 | `AGENTS.md`、`SYSTEM.md`、`skills/`、`prompts/` |
| 可移植 TypeScript 工具 | `src/tools/`（`defineTool`、`needs()`） |
| MCP 工具服务器 | `.mcp.json` / `mcp.json` 或 `fastagent.config.ts`（`mcpServers`） |
| 默认模型、Harness、沙箱、`codingTools`、`codemode`、自定义提供商 | `fastagent.config.ts` |
| 运行时组织 / 工作空间叠加层 | `--layer` / `FASTAGENT_LAYERS`（`layer.json` / 目录）或 `openAgent({ layers })` |
| 密钥、数据库、HTTP API Key、OTLP 追踪 | `.env`、CLI 参数、`FASTAGENT_*` / `OTEL_*` 环境变量或 `openAgent()` 选项 |

## Agent 默认配置（`fastagent.config.ts`）

所有字段均为可选，未知字段会在启动时立即报错。切勿在此硬编码密钥——请使用 [`needs()`](#在代码中声明密钥)。

```ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-sonnet-4-6",
  thinkingLevel: "high",
  harness: "pi-durable",
  sandbox: "off",
  codingTools: true,
  codemode: false,
  maxSteps: 40,
  starters: ["Summarize today's open incidents"],
});
```

| 字段 | 默认值 | 控制内容 |
| --- | --- | --- |
| `model` | 无 | 默认 `provider/modelId`（见[模型选择](#模型选择)） |
| `thinkingLevel` | Harness 默认 | 推理强度：`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max` |
| `harness` | `"pi-durable"` | `"pi-durable"` 或 `"dsh"`（需安装 `@fastagent-sh/harness-dsh`） |
| `sandbox` | `"off"` | `"off"`、`"workspace"`、`"read-only"`、`"e2b"`、`"vercel:read-only"`、`{ provider, mode, options }` 或 `SandboxProvider`（见[沙箱与执行隔离](sandboxes.md)） |
| `codingTools` | `true` | 内置 `read`（`pi-durable` 上通过 `pi-images` 自动缩放并转换含 BMP 在内的图片）、`write`、`edit`、`bash`：`true`、`false` 或子集如 `["read"]` |
| `codemode` | `false` | QuickJS-WASM 工具聚合（`true`、`false` 或 `CodemodeOptions`；见 [`codemode` 工具聚合](#codemode-工具聚合)） |
| `maxSteps` | 无限制 | 单条消息允许的最大模型步数（超限以 `incomplete` 结束） |
| `starters` | 无 | 最多 6 条开场提示词（每条 ≤ 200 字符），暴露在 `info().starters` |
| `providers` | `[]` | 自定义模型网关（`defineOpenAICompatibleProvider(...)`，可用 `needs()` 包裹） |
| `mcpServers` | 无 | [MCP 工具服务器](mcp.md)声明 |

## 模型选择

优先级（从高到低）：

```text
--model / openAgent({ model }) > FASTAGENT_MODEL > 运行时 layers defaults.model > fastagent.config.ts 中的 model
```

运行 `fastagent models [search]` 查看可用模型标识。

### 自定义模型与自托管兼容网关

通过 `@fastagent-sh/fastagent` 导出的 `defineOpenAICompatibleProvider` 接入 vLLM、Ollama、LiteLLM 或内部网关（无需直接依赖 `@earendil-works/pi-ai`）：

```ts
import { defineAgent, defineOpenAICompatibleProvider, needs } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "vllm/deepseek-v3",
  providers: [
    needs(["VLLM_API_KEY"], ({ VLLM_API_KEY }) =>
      defineOpenAICompatibleProvider({
        id: "vllm",
        name: "Internal vLLM",
        baseUrl: "https://vllm.internal.example.com/v1",
        apiKey: VLLM_API_KEY, // 本机免鉴权 Ollama/vLLM 可省略 apiKey 与 needs()
        models: [
          {
            id: "deepseek-v3",
            name: "DeepSeek V3",
            reasoning: true,
            contextWindow: 131072,
            maxTokens: 8192,
          },
        ],
      }),
    ),
  ],
});
```

## Harness 与沙箱选择

优先级（从高到低）：

```text
--harness > FASTAGENT_HARNESS > fastagent.config.ts 中的 harness > "pi-durable"
--sandbox > FASTAGENT_SANDBOX > fastagent.config.ts 中的 sandbox > "off"
```

`pi-durable` 与 `dsh` 通过 `SandboxProvider` 执行完全一致的隔离规则，并在同一 SQLite / PostgreSQL 存储中使用相互隔离的会话命名空间，同时共享持久化凭据、中断记录、`codemode` 存储与会话映射。详细隔离方案见[沙箱与执行隔离](sandboxes.md)。

## `codemode` 工具聚合

当 Agent 需要跨多个只读工具或 MCP 服务器并发扇出查询并过滤结果时，开启 `codemode` 会在 **`pi-durable` 与 `dsh` 上注册完全一致的 QuickJS-WASM `codemode` 工具**（懒加载；默认关闭时零冷启动与内存损耗）：

```ts
export default defineAgent({
  model: "anthropic/claude-sonnet-4-6",
  codemode: {
    timeoutMs: 60_000, // 单次脚本硬超时上限（默认 60_000 ms）
    memoryLimitBytes: 64 * 1024 * 1024, // QuickJS 堆内存上限（默认 64 MiB）
    maxOutputTokens: 10_000, // 输出中间截断预算（默认 10_000）
    inlineBudget: 3_000, // 系统提示词内联 TS 声明预算（默认 3_000）
  },
});
```

- **单轮并发与本地过滤：** 模型编写一段 `async` JS（沙箱内无 Node API、文件系统、网络、环境变量与计时器），用 `Promise.all` 并发调用工具并在 WASM 内存里裁剪 JSON，仅将精简摘要送回上下文。
- **Okapi BM25 与 `$ref` 检索：** 内置 `ALL_TOOLS`、`await searchTools(query, { limit?, namespace? })`（自动展开嵌套 `$defs`/`$ref` 字段）、`await describeTool(name)` 与 `await describeNamespace(mcpServer)`。
- **跨重启与分支精确一致的 `store(key, value)` / `load(key)`：** 按需懒持久化至 SQLite（`codemode.sqlite`）或 PostgreSQL（`fastagent_codemode_store`），并在 `sessions.create({ forkFrom })` 时精确重建到指定历史 `entryId` 的时间点快照。
- **严格的 HITL 与会话权限隔离：** 带 [`requiresApproval`](human-in-the-loop.md) 的工具、调用 `api.requestInput()` 的工具、递归 `tools.codemode()` 以及 `session.tools` 白名单外的工具在 QuickJS 内一律硬拒绝，确保写操作始终走顶层审批门禁。
- **嵌套截断显式告警：** 当脚本内调用的非结构化工具触发输出截断（`outputLimits` 或 `details.truncated`）时，外层 `codemode` 结果会附带截断警告（不改变脚本返回值，且不受外层输出预算裁剪影响）。

## 运行时上下文层（`layers`）

无需重编 `dist/` 制品，即可在运行时按**从宽到窄**顺序（先 `FASTAGENT_LAYERS`，再依次叠加 `--layer <path>` 或 `openAgent({ layers })`）叠加组织与工作空间上下文：

- **`instructions`：** 按顺序追加在产物 `SYSTEM.md` 与 `AGENTS.md` 之后（`<context_layer id="...">`）。
- **`skills` 与 `mcpServers`：** 同名项采用就近覆盖（后层覆盖前层与产物定义）。
- **`hideSkills`：** 将指定技能从模型发现、`/skill:<name>` 与 `read_skill` 中隐藏。
- **`defaults`（`model`、`thinkingLevel`、`maxSteps`）：** 就近覆盖 `fastagent.config.ts`（显式 `--model` / `FASTAGENT_MODEL` 优先级仍最高）。
- **脱敏溯源：** `GET /v1/agent`（`agent.info().layers`）返回层元数据摘要，绝不暴露密钥值或指令原文。

### 目录层结构（`--layer ./workspace-eng` 与 `layer.json`）

层目录可包含 `SYSTEM.md`、`AGENTS.md`、`skills/<name>/SKILL.md`、`.mcp.json` / `mcp.json` 及可选的 `layer.json` 清单：

```json
{
  "id": "workspace:eng",
  "label": "Engineering Workspace",
  "instructions": ["Prefer concise root-cause summaries with commit SHAs."],
  "hideSkills": ["legacy-playbook"],
  "defaults": {
    "model": "anthropic/claude-sonnet-4-6",
    "thinkingLevel": "high",
    "maxSteps": 30
  },
  "mcpServers": {
    "sentry": {
      "type": "http",
      "url": "https://mcp.sentry.example.com/mcp",
      "headers": { "Authorization": "Bearer ${SENTRY_TOKEN}" }
    }
  }
}
```

*（`--layer <file.json>` 也可直接指向包含单个 `ContextLayer` 对象或数组的 JSON 文件，支持内联 `skills: [{ name, description, content }]`。）*

```bash
FASTAGENT_LAYERS=/etc/layers/org-acme fastagent start --layer ./layers/workspace-eng
```

## 可移植工具（`src/tools/`）与技能（`skills/`）

- **`src/tools/`：** 按默认导出自动加载 `defineTool`（支持 JSON Schema `as const` 或 Zod v4 / Valibot / ArkType / Effect Schema）。可配置 `requiresApproval` 或 `await api.requestInput({ prompt, schema })` 实现[持久化 HITL 门禁](human-in-the-loop.md)，通过 `await sessionIdOf(api, context)` 获取当前会话 ID。
- **`skills/<name>/SKILL.md`：** 严格校验 AAIF `Agent Skills` 规范；当 `codingTools: false` 禁用 `read` 时，自动挂载受限的 `read_skill` 工具以实现零宿主机路径暴露的渐进式技能加载。

## 认证与密钥

模型提供商凭据解析顺序：
1. **实例持久化凭据**（`/v1/auth/*` 或 `fastagent login --remote`，存于 `credentials.sqlite` 或 PostgreSQL `fastagent_credentials`；设置长度 ≥ 16 的 `FASTAGENT_CREDENTIALS_KEY` 开启 `AES-256-GCM` 静态加密）。
2. **项目认证文件**（`.fastagent/auth.json`，仅本地 CLI）。
3. **环境变量 / `secrets`**（`ANTHROPIC_API_KEY`、`OPENAI_API_KEY` 等）。
4. **全局认证文件**（`~/.fastagent/auth.json`，仅本地 CLI）。

`openAgent()` 与生产部署容器（`FASTAGENT_DEPLOYED=1`）绝不读取本地 `.env`、`.fastagent/` 或 `~/.fastagent`。

### 在代码中声明密钥

将读取密钥的工具或自定义提供商包裹在 `needs()` 中：

```ts
import { defineTool, needs } from "@fastagent-sh/fastagent";

export default needs(
  ["LINEAR_API_KEY", { name: "LINEAR_TEAM", optional: true }],
  ({ LINEAR_API_KEY, LINEAR_TEAM }) =>
    defineTool({
      name: "list_issues",
      description: "List active Linear issues.",
      parameters: { type: "object", properties: {} } as const,
      execute: async () => fetchIssues(LINEAR_API_KEY, LINEAR_TEAM ?? "ENG"),
    }),
);
```

缺失必填密钥会在启动时立即报错并指明声明文件。嵌入模式下调用 **`await agent.updateSecrets(nextSecrets)`** 可在不释放数据库租约、不断开活跃 SSE 流的前提下原子热轮换密钥。

## HTTP 服务与 API Key

设置 `FASTAGENT_API_KEY`（支持 `new,old` 逗号分隔平滑轮换）以挂载 `/v1`（`Authorization: Bearer <key>`）；传入 `--protocols all`（`FASTAGENT_PROTOCOLS=all`）可同步挂载 `/v1/ui-stream`、`/v1/ag-ui`、`/v1/a2a` 与公开的 `/.well-known/agent-card.json`（见[前端与多智能体协议](protocols.md)）。

## 存储：SQLite 与 PostgreSQL

### 本地 SQLite（默认）

默认保存在 `<root>/.state/` 下（`EXCLUSIVE` 独占锁 + WAL 模式）。

### 使用 PostgreSQL 存储会话

设置 `FASTAGENT_DATABASE_URL`（或 `openAgent({ database })`）与显式实例名 `FASTAGENT_NAME`：

```bash
FASTAGENT_DATABASE_URL='postgres://user:pass@db.internal:5432/agents?sslmode=require' \
FASTAGENT_NAME=support-prod \
fastagent start
```

单写带限期租约防止多副本并发写入冲突；多租户宿主通过 `openPostgresDatabase()`（见[嵌入指南](embedding.md#在单一-postgresql-连接池上托管多实例)）共享单一连接池，单次查询最多批量续期 500 个租户租约。

## 日志与 OpenTelemetry 追踪

设置 `FASTAGENT_LOG_LEVEL`（`debug` | `info` | `warn` | `error`）。配置 `OTEL_EXPORTER_OTLP_ENDPOINT`（或 `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`）即可为双 Harness 导出带 `gen_ai.*` Token/费用属性与跨重启 W3C `traceparent` 传播的 OTLP/HTTP JSON 追踪——**绝不**包含提示词、模型回答、工具入参或 `codemode` 脚本正文。
