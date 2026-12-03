---
title: 使用 FastAgent 开发 Agent
description: "专为 Coding Agent（Claude Code、Codex、Cursor、Pi）与人类工程师编写的端到端实战手册：从目录初始化、工具与审批编写、单测到生产构建与防泄漏校验。"
status: current
---

# 使用 FastAgent 开发 Agent

本手册适用于 **Coding Agent**（Claude Code、Codex、Cursor、Pi）与人类工程师。每一步都配有确定性、非阻塞的 CLI 检查命令（`exit 0` 通过，`exit 1` 运行或校验失败，`exit 2` 缺少参数或需人类介入）。

```text
划分职责与边界 → 初始化 / 接管目录 → 提示词、技能、工具与配置 → 工具单测
  → info & build --json → 实时 invoke 与中断验证 → deploy check --json
```

## 1. 明确文件职责映射

切勿手写多余框架胶水代码；若当前目录已存在 `fastagent.config.ts`、`AGENTS.md` 或 `SYSTEM.md`，直接复用。

| 关注点 | 对应文件 | 规则 |
| --- | --- | --- |
| 角色定位、目标、审批边界 | `SYSTEM.md` 与 `AGENTS.md` | 每轮实时重读；严禁硬编码密钥 |
| 可复用业务作业流程 | `skills/<name>/SKILL.md` | 遵循 AAIF frontmatter（`name` 与目录同名，`description` ≤ 1024 字符）；按需渐进加载 |
| 斜杠提示词模板 | `prompts/<name>.md` | 消息以 `/<name>` 开头时自动展开 |
| 进程内强类型工具 | `src/tools/<name>.ts` | 默认导出 `defineTool(...)`（有密钥时包裹在 `needs([...], fn)` 中）；共享辅助函数放在 `lib/`，不要直接放进 `src/tools/` |
| 外部 MCP 工具服务器 | `.mcp.json` 或 `fastagent.config.ts` | 请求头与环境变量使用 `${SECRET_NAME}` 占位符；写操作工具加 `requiresApproval` |
| 运行时配置 | `fastagent.config.ts` | 默认导出 `defineAgent({ model, harness, sandbox, codingTools, codemode, providers, mcpServers, starters })` |

### 提前选定隔离与工具批处理模式

- **纯业务工具 / 内嵌 SaaS 助手：** 设置 `codingTools: false`。
- **本地只读分析或开发限制：** 设置 `codingTools: ["read", "bash"]` 与 `sandbox: "read-only"`（或 `"workspace"`）。
- **多租户不可信代码执行：** 卸载至云端微虚拟机（`sandbox: "e2b"` / `"vercel"` / `"modal"` / `"opensandbox"` / `"cloudflare"`）。
- **多跳数据扇出与本地过滤：** 设置 `codemode: true`，让模型在 QuickJS-WASM 沙箱内单轮并发查询并裁剪 JSON，而将带 `requiresApproval` 的写工具留在顶层执行。

## 2. 创建或接管项目目录

```bash
npm create fastagent@latest my-agent -- --no-input
cd my-agent
```

- 原位接管现有目录：`npx @fastagent-sh/fastagent init . --no-input`（完整保留已有 `AGENTS.md`、`SYSTEM.md`、`skills/`、`.mcp.json` 与 `src/`）。
- 始终通过 `npx @fastagent-sh/fastagent <cmd>` 或 `pnpm exec fastagent <cmd>` 调用 CLI（切勿运行无关包 `npx fastagent`）。
- 相对路径导入必须保留 `.ts` 后缀（`../../lib/batches.ts`），纯类型导入使用 `import type`（仅使用可擦除 TypeScript 语法：不使用 `enum`、`namespace` 或构造函数参数属性）。
- 安装 TypeScript 与 Node 类型，用于离线类型检查与零额外依赖的 `node:test` 单测：
  ```bash
  npm install --save-dev typescript @types/node
  npm pkg set 'scripts.typecheck=tsc --noEmit' 'scripts.test=node --test test/*.test.ts'
  mkdir -p lib test skills/review-batches src/tools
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

## 3. 编写配置、技能与工具

### `fastagent.config.ts`（含自定义 OpenAI 兼容网关与 `codemode`）

```ts
import { defineAgent, defineOpenAICompatibleProvider, needs } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-sonnet-4-6",
  codingTools: false,
  codemode: true, // 可选：开启非交互工具的 QuickJS-WASM 批处理裁剪
  starters: ["Audit open enterprise renewals"],
  // 可选：接入 vLLM / Ollama / LiteLLM 兼容网关（无需直接依赖 @earendil-works/pi-ai）
  providers: [
    needs(["INTERNAL_GW_KEY"], ({ INTERNAL_GW_KEY }) =>
      defineOpenAICompatibleProvider({
        id: "internal-gw",
        baseUrl: "https://llm.internal.example.com/v1",
        apiKey: INTERNAL_GW_KEY,
        models: [{ id: "qwen-coder-32b", contextWindow: 131072, maxTokens: 8192 }],
      }),
    ),
  ],
});
```

*（对接本机免鉴权网关如 `http://127.0.0.1:11434/v1` 时，直接省略 `apiKey` 与 `needs()` 即可。）*

### `src/tools/`（`defineTool`、`needs()`、`requiresApproval` 与 `api.requestInput`）

1. **带 `needs()` 密钥声明的只读工具**（既可直接调用，也可在 `codemode` 脚本内并发调用）：
   ```ts
   // src/tools/lookup-account.ts
   import { defineTool, needs } from "@fastagent-sh/fastagent";

   export default needs(["CRM_API_KEY"], ({ CRM_API_KEY }) =>
     defineTool({
       name: "lookup_account",
       description: "Fetch account ARR and renewal date by account ID.",
       parameters: {
         type: "object",
         properties: { accountId: { type: "string" } },
         required: ["accountId"],
         additionalProperties: false,
       } as const,
       async execute({ accountId }) {
         return JSON.stringify({ accountId, arrUsd: 48_000, keyLoaded: CRM_API_KEY.length > 0 });
       },
     }),
   );
   ```

2. **带 `requiresApproval` 或 `api.requestInput()` 的写操作 / 交互工具**（`ToolExecutionApi.requestInput` 为必填方法，直接调用无需 `?.`）：
   ```ts
   // src/tools/apply-discount.ts
   import { defineTool } from "@fastagent-sh/fastagent";

   export default defineTool({
     name: "apply_discount",
     description: "Apply a renewal discount percentage to an account.",
     parameters: {
       type: "object",
       properties: {
         accountId: { type: "string" },
         percent: { type: "number", minimum: 1, maximum: 50 },
       },
       required: ["accountId", "percent"],
       additionalProperties: false,
     } as const,
     requiresApproval: ({ accountId, percent }) =>
       percent > 15
         ? {
             summary: `Approve ${percent}% discount for ${accountId}`,
             includeArgs: true,
             policy: { ruleId: "renewal-discount", ruleVersion: "v1", requiredRole: "revops" },
           }
         : false,
     async execute({ accountId, percent }, api) {
       if (percent > 30) {
         const note = await api.requestInput({
           prompt: "Provide executive deal-desk justification",
           schema: {
             type: "object",
             properties: { justification: { type: "string" } },
             required: ["justification"],
             additionalProperties: false,
           } as const,
         });
         return `Applied ${percent}% to ${accountId} (${note.justification})`;
       }
       return `Applied ${percent}% to ${accountId}`;
     },
   });
   ```

## 4. 完整离线自检演练与工具单测（`ToolInvocationApi`）

以下是一套零外部凭据依赖的完整演练文件（`SYSTEM.md` + `SKILL.md` + `lib/` 纯函数 + `defineTool` + 基于 `node:test` 与 `ToolInvocationApi` 的单元测试）：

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

*（对包装了 `needs([...], fn)` 的工具如上文的 `lookup-account.ts`，测试中先调用 `lookupFactory.build({ CRM_API_KEY: "test-key" })` 即可获得 `PortableTool`。）*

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

## 5. 按顺序执行确定性验证门禁

交付前依次运行以下命令：

```bash
# 1. 对 src/、lib/、test/ 与 fastagent.config.ts 执行类型检查
npm run typecheck

# 2. 运行离线工具单测
npm test

# 3. 只读检查工具、技能、MCP 服务器、codemode 状态与缺失密钥
npx @fastagent-sh/fastagent info --json

# 4. 编译并输出不可变 SemVer 制品至 dist/
npx @fastagent-sh/fastagent build --json

# 5. 非阻塞检查模型提供商认证就绪状态
npx @fastagent-sh/fastagent login anthropic/claude-sonnet-4-6 --check --json
```

- **切勿要求人类在对话中粘贴密钥。** 若 `info --json` 提示存在 `unsetSecrets` 或 `login --check --json` 返回退出码 `1`（`not_ready`），引导用户在自己的终端写入 `.env` 或执行 `npx @fastagent-sh/fastagent login`，随后重新运行 `--check`。
- 凭据就绪后执行在线冒烟验证（若命中 `requiresApproval` 或 `requestInput`，`invoke` 会立即以退出码 `2` 返回并输出 `{ "type": "unfinished", ... }`，通过 `fastagent interrupt approve|submit` 处理）：
  ```bash
  npx @fastagent-sh/fastagent invoke --no-input --json "Look up acc_1"
  ```

## 6. 生成部署配置与防泄漏门禁

```bash
npx @fastagent-sh/fastagent deploy init docker
npx @fastagent-sh/fastagent deploy check --json   # 若 .env*、.fastagent/ 或 .state/ 可能打入镜像则以 exit 1 阻断
```

生产部署详见[部署指南](deploy.md)，接入前端与多智能体网络详见[前端与多智能体协议](protocols.md)。
