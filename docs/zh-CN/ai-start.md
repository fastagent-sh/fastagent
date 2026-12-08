---
title: 使用 FastAgent 开发 Agent
description: "面向 Claude Code、Codex、Cursor 与 Pi 的精简 Coding Agent 指引：边界约束、按需本地文档索引、最小离线单测与确定性 CLI 验收。"
status: current
---

# 使用 FastAgent 开发 Agent

面向 Coding Agent（Claude Code、Codex、Cursor、Pi）使用 FastAgent 构建或迭代 Agent 项目的精简操作指引。

## 规则与边界

- 当前目录若已有 `SYSTEM.md`、`AGENTS.md` 或 `fastagent.config.ts`，直接原位修改，不要新建嵌套子目录。
- 始终通过 `npx @fastagent-sh/fastagent <cmd>` 或 `pnpm exec fastagent <cmd>` 运行 CLI（`npx fastagent` 是无关包）。
- `src/tools/` 下每个文件都会被自动加载并要求 default-export `defineTool(...)`；共享辅助代码必须放在 `lib/`。
- Node 原生 TS 与 `fastagent build` 强制启用 `--verbatimModuleSyntax --erasableSyntaxOnly --allowImportingTsExtensions`：相对导入保留 `.ts` 后缀，纯类型用 `import type`，禁止 `enum`、`namespace` 与构造函数参数属性。
- 运行时密钥用 `needs([...], fn)`（TypeScript）和 `${VAR}`（`.mcp.json`）声明；远端 UI、BFF 与边缘函数**只安装 `@fastagent-sh/client`**（绝不装 `@fastagent-sh/fastagent`）。
- CLI 绝不阻塞终端；退出码含义确定：`0` 通过，`1` 报错或 `not_ready`，`2` 缺参或触发 HITL 暂停（`awaiting_approval` / `input_required`）。
- 实现可选能力前，先阅读对应参考文档，不要猜测参数或 API。

## 参考文档（按需阅读）

依赖安装后直接本地读取 `node_modules/@fastagent-sh/fastagent/docs/<file>`（安装前可远程读取 `https://raw.githubusercontent.com/fastagent-sh/fastagent/main/docs/zh-CN/<file>` 或英文版 `docs/<file>`）：

- **模型（`OpenAI`、`Anthropic`、`Gemini`、`DeepSeek`、通过 `defineOpenAICompatibleProvider` 接本地 Ollama/vLLM）、`codemode`、`needs()`、`layers`、共享存储与 OpenTelemetry：** [配置指南](configuration.md)
- **HITL（`requiresApproval`、`api.requestInput`、`verifyApproval`、`interrupt`）：** [HITL（人类在环）治理](human-in-the-loop.md)
- **沙箱隔离（`SandboxProvider`、`codingTools`、本地 OS、云端适配器、自定义实现）：** [沙箱与执行隔离](sandboxes.md)
- **MCP 服务器（`.mcp.json`、`stdio` / Streamable HTTP、`${VAR}`、`requiresApproval`）：** [MCP 服务器](mcp.md)
- **进程内嵌入（`openAgent`、Web 框架挂载）：** [嵌入指南](embedding.md)
- **前端与多智能体协议（`@fastagent-sh/client`、`useChat`、`AG-UI 1.0`、`A2A 1.0`、`--protocols all`）：** [前端与多智能体协议](protocols.md)
- **部署与 CI（容器、Scale-to-Zero、AWS Bedrock AgentCore）：** [部署指南](deploy.md) · [打包、分发与 CI/CD](packaging-and-ci.md)
- **命令参数、退出码与排障：** [CLI 参考](cli.md) · [故障排查](troubleshooting.md)

## 1. 定界与文件约定

动手前仅确认用户未明确的部分：模型提供商、纯工具（`codingTools: false`）还是文件/Shell 沙箱、哪些动作需要 HITL（`requiresApproval` / `api.requestInput`）、多跳只读查询是否开 `codemode: true`，以及接入形态（独立 HTTP 及 `--protocols all`、进程内 `openAgent()` 或容器部署）。

| 路径 | 用途 |
| --- | --- |
| `SYSTEM.md`、`AGENTS.md` | 系统提示词与常驻规则（每轮重读） |
| `skills/<name>/SKILL.md` | AAIF 可复用流程（`name` 与目录同名，`description` ≤ 1024 字符） |
| `prompts/<name>.md` | 斜杠模板（`/<name>`） |
| `src/tools/<name>.ts` | 默认导出 `defineTool(...)`（JSON Schema `as const` 或 Zod v4 等 Standard JSON Schema v1）；公共代码放 `lib/` |
| `.mcp.json` | 外部 MCP 服务器（`${VAR}` 密钥、`requiresApproval`） |
| `fastagent.config.ts` | 默认导出 `defineAgent({ model, harness, sandbox, codingTools, codemode, providers, mcpServers, starters })` |

## 2. 初始化与最小离线基线

```bash
npm create fastagent@latest my-agent -- --no-input && cd my-agent
# 或原位接管已有目录：npx @fastagent-sh/fastagent init . --no-input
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

最小工具与离线单测模板（测试 `needs([...], fn)` 工具时先调用 `factory.build({ SECRET: "test" })`）：

**`lib/batches.ts`**

```ts
export const batchCount = (items: number, size: number) => Math.ceil(items / size);
```

**`src/tools/plan-batches.ts`**

```ts
import { defineTool } from "@fastagent-sh/fastagent";
import { batchCount } from "../../lib/batches.ts";

export default defineTool({
  name: "plan-batches",
  description: "Count batches for a non-negative item count and positive batch size.",
  parameters: {
    type: "object",
    properties: { items: { type: "integer", minimum: 0 }, size: { type: "integer", minimum: 1 } },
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

const stubApi: ToolInvocationApi = { output: () => {}, executeTool: async () => ({}) };

test("plan-batches computes batch counts", async () => {
  assert.equal(batchCount(5, 2), 3);
  const res = await planBatches.execute({ items: 5, size: 2 }, stubApi, { sessionId: "ses_test" });
  assert.deepEqual(res.output, [{ type: "text", text: '{"batches":3}' }]);
});
```

## 3. 验收门禁

汇报完成前依次执行：

```bash
npm run typecheck
npm test
npx @fastagent-sh/fastagent info --json
npx @fastagent-sh/fastagent build --json
npx @fastagent-sh/fastagent login <provider/modelId> --check --json
```

- 若 `info --json` 返回 `unsetSecrets` 或 `login --check --json` 退出 `1`，提示用户在自己终端配置 `.env` 或执行 `npx @fastagent-sh/fastagent login`，再重新 `--check`。
- 凭据就绪后跑非交互冒烟测试（触发 HITL 暂停时退出 `2` 并返回 `{ "type": "unfinished", ... }`，通过 `fastagent interrupt approve|submit --json` 恢复）：
  ```bash
  npx @fastagent-sh/fastagent invoke --no-input --json "Smoke-test prompt"
  ```
- 发布容器前运行 `npx @fastagent-sh/fastagent deploy check --json`（如需先生成部署文件则执行 `deploy init docker|fly|railway|compose`）。
