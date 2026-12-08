---
title: 使用 FastAgent 开发 Agent
description: "面向 Claude Code、Codex、Cursor 与 Pi 的精简 Coding Agent 执行指引：定界、脚手架、文件约定、离线单测与确定性 CLI 验收门禁。"
status: current
---

# 使用 FastAgent 开发 Agent

本指南面向 **Coding Agent**（Claude Code、Codex、Cursor、Pi），提供使用 FastAgent 构建或迭代 Agent 项目的最小操作规范。保持改动精简，遵守下方边界，并在实现具体能力前按需阅读对应参考文档，不要猜测 API。

```text
明确边界 → 初始化 / 原位接管 → 编写文件 → 离线单测 → CLI 门禁 → 部署防泄漏检查
```

## 边界与硬性规则

- **先复用再新建：** 若当前目录已存在 `fastagent.config.ts`、`AGENTS.md` 或 `SYSTEM.md`，直接原位接管并编辑；严禁编造自定义框架胶水代码。
- **CLI 调用方式：** 始终使用 `npx @fastagent-sh/fastagent <cmd>` 或 `pnpm exec fastagent <cmd>`（切勿运行无关包 `npx fastagent`）。
- **密钥隔离：** 绝不要求用户在对话中粘贴 API Key，也绝不在 `SYSTEM.md`、`AGENTS.md`、`.mcp.json` 或 `src/` 中硬编码密钥；TypeScript 工具用 `needs([...], fn)`，MCP 用 `${VAR}` 占位符。
- **工具布局与 TS 约束：** 共享辅助函数放在 `lib/`，不要直接放进 `src/tools/`（该目录下每个文件都会被自动加载为工具）。相对路径导入保留 `.ts` 后缀，纯类型导入用 `import type`，仅使用可擦除 TypeScript 语法（不用 `enum`、`namespace` 或构造函数参数属性）。
- **调用端包边界：** 远端 UI、BFF 与边缘函数**只安装 `@fastagent-sh/client`**，绝不安装 `@fastagent-sh/fastagent`。
- **非阻塞验收：** 绝不等待交互式终端输入。CLI 退出码确定：`0` 通过，`1` 失败或缺少凭据，`2` 缺少参数或触发 HITL 暂停（`awaiting_approval` / `input_required`）。
- **按需查阅文档：** 实现可选能力前，先读对应参考文档。

## 参考文档（按需阅读）

远程读取本文件时，将相对链接解析至 `https://raw.githubusercontent.com/fastagent-sh/fastagent/main/docs/zh-CN/<file>`（英文原版位于 `docs/<file>`）：

- **模型、自定义网关、`codemode`、`needs()`、`layers`、共享存储与 OpenTelemetry：** [配置指南](configuration.md)
- **HITL（`requiresApproval`、`api.requestInput`、`verifyApproval`、`interrupt`）：** [HITL（人类在环）治理](human-in-the-loop.md)
- **沙箱隔离（`SandboxProvider`、`codingTools`、本地 OS、云端适配器、自定义实现）：** [沙箱与执行隔离](sandboxes.md)
- **MCP 服务器（`.mcp.json`、`stdio` / Streamable HTTP、`${VAR}` 密钥、`requiresApproval`）：** [MCP 服务器](mcp.md)
- **进程内嵌入（`openAgent`、Web 框架挂载）：** [嵌入指南](embedding.md)
- **前端与多智能体协议（`@fastagent-sh/client`、`useChat`、`AG-UI 1.0`、`A2A 1.0`、`--protocols all`）：** [前端与多智能体协议](protocols.md)
- **容器、Scale-to-Zero、AWS Bedrock AgentCore 与 CI 门禁：** [部署指南](deploy.md) · [打包、分发与 CI/CD](packaging-and-ci.md)
- **命令参数、退出码与排障：** [CLI 参考](cli.md) · [故障排查](troubleshooting.md)

## 1. 先定界，再映射到文件

动手写代码前，只向用户确认尚未明确的 5 项决策：
1. **目标与规则** — 系统提示词（`SYSTEM.md` / `AGENTS.md`）、可复用流程（`skills/<name>/SKILL.md`）、斜杠模板（`prompts/<name>.md`）。
2. **模型** — 支持 `OpenAI`、`Anthropic`、`Gemini`、`DeepSeek` 或通过 `defineOpenAICompatibleProvider` 接入本地 OpenAI 兼容网关（`Ollama`、`vLLM`）。
3. **工具与隔离** — 强类型工具写在 `src/tools/<name>.ts`（`defineTool`，支持 JSON Schema `as const` 或 Zod v4 等 Standard JSON Schema v1），外部 MCP 写在 `.mcp.json`；纯工具型设 `codingTools: false`，需文件/Shell 能力时配置 `sandbox: "read-only" | "workspace" | "<cloud>"`。
4. **HITL 与批处理** — 高危或不可逆操作加 `requiresApproval` 或 `api.requestInput()`；多跳只读查询开启 `codemode: true`（HITL 工具会自动保留在顶层调用）。
5. **接入形态** — 独立 HTTP 服务（`dev` / `start`，对接 `useChat` / `AG-UI 1.0` / `A2A 1.0` 时传 `--protocols all`）、进程内 `openAgent()` 嵌入，或容器 / Scale-to-Zero 部署。

| 关注点 | 路径 | 约定 |
| --- | --- | --- |
| 角色定位与边界 | `SYSTEM.md`、`AGENTS.md` | 每轮实时重读；严禁硬编码密钥 |
| 可复用业务流程 | `skills/<name>/SKILL.md` | AAIF frontmatter（`name` 与目录同名，`description` ≤ 1024 字符） |
| 斜杠提示词模板 | `prompts/<name>.md` | 消息以 `/<name>` 开头时展开 |
| 强类型工具 | `src/tools/<name>.ts` | 默认导出 `defineTool(...)`（需密钥时用 `needs([...], fn)` 包裹）；公共代码放 `lib/` |
| 外部 MCP | `.mcp.json` 或 `fastagent.config.ts` | 密钥用 `${VAR}` 占位符；写工具加 `requiresApproval` |
| 运行时配置 | `fastagent.config.ts` | 默认导出 `defineAgent({ model, harness, sandbox, codingTools, codemode, providers, mcpServers, starters })` |

## 2. 初始化或原位接管

```bash
npm create fastagent@latest my-agent -- --no-input
cd my-agent
# 或在已有目录原位接管（保留现有文件）：
# npx @fastagent-sh/fastagent init . --no-input

npm install --save-dev typescript @types/node
npm pkg set 'scripts.typecheck=tsc --noEmit' 'scripts.test=node --test test/*.test.ts'
```

**`tsconfig.json`**

```json
{
  "compilerOptions": {
    "target": "ES2025",
    "module": "NodeNext",
    "strict": true,
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "verbatimModuleSyntax": true,
    "erasableSyntaxOnly": true,
    "skipLibCheck": true,
    "types": ["node"]
  },
  "include": ["src/**/*.ts", "lib/**/*.ts", "test/**/*.ts", "fastagent.config.ts"]
}
```

## 3. 最小离线可验证基线与单测

以此最小结构作为起点（完全离线即可通过类型检查与单测；测试 `needs([...], fn)` 工具时先调用 `factory.build({ SECRET: "test" })`；自定义模型网关、`codemode`、`requiresApproval` 与 `api.requestInput` 示例见[配置指南](configuration.md)和 [HITL（人类在环）治理](human-in-the-loop.md)）：

**`SYSTEM.md`**

```markdown
# Review assistant

Help the owner review project proposals in manageable batches. Separate evidence from assumptions, use `review-batches` when planning a review, and call `plan-batches` for exact batch counts.
```

**`skills/review-batches/SKILL.md`**

```markdown
---
name: review-batches
description: Plan manageable batches when the owner asks to review a set of proposals.
---

Confirm which proposals are in scope and the preferred batch size. Call `plan-batches` for the count, group related proposals, and present a draft plan before any external action.
```

**`lib/batches.ts`**

```ts
export function batchCount(items: number, size: number): number {
  return Math.ceil(items / size);
}
```

**`src/tools/plan-batches.ts`**

```ts
import { defineTool } from "@fastagent-sh/fastagent";
import { batchCount } from "../../lib/batches.ts";

export default defineTool({
  name: "plan-batches",
  description: "Count review batches for a non-negative item count and a positive batch size.",
  parameters: {
    type: "object",
    properties: {
      items: { type: "integer", minimum: 0 },
      size: { type: "integer", minimum: 1 },
    },
    required: ["items", "size"],
    additionalProperties: false,
  } as const,
  execute: async ({ items, size }) => JSON.stringify({ batches: batchCount(items, size) }),
});
```

**`test/batches.test.ts`**

```ts
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolInvocationApi } from "@fastagent-sh/fastagent";
import { batchCount } from "../lib/batches.ts";
import planBatches from "../src/tools/plan-batches.ts";

const stubApi: ToolInvocationApi = {
  output: () => {},
  executeTool: async () => ({}),
};

test("batch planning calculates counts, and the tool answers with them", async () => {
  assert.equal(batchCount(5, 2), 3);
  const result = await planBatches.execute({ items: 5, size: 2 }, stubApi, { sessionId: "ses_test" });
  assert.deepEqual(result.output, [{ type: "text", text: '{"batches":3}' }]);
});
```

## 4. 确定性验收门禁（按顺序执行）

在汇报完成前依次执行：

```bash
npm run typecheck
npm test
npx @fastagent-sh/fastagent info --json
npx @fastagent-sh/fastagent build --json
npx @fastagent-sh/fastagent login <provider/modelId> --check --json
```

- 若 `info --json` 返回 `unsetSecrets` 或 `login --check --json` 以 `exit 1`（`not_ready`）退出，提示用户在自己的终端配置 `.env` 或执行 `npx @fastagent-sh/fastagent login`，随后重新 `--check`。
- 凭据就绪后执行非交互冒烟测试（触发 HITL 挂起时会以 `exit 2` 返回 `{ "type": "unfinished", ... }`，通过 `fastagent interrupt list|approve|deny|submit --json` 恢复）：
  ```bash
  npx @fastagent-sh/fastagent invoke --no-input --json "Smoke-test prompt"
  ```
- 发布容器或镜像前，按需生成部署文件（`deploy init docker|fly|railway|compose`）并运行防泄漏门禁：
  ```bash
  npx @fastagent-sh/fastagent deploy check --json
  ```
