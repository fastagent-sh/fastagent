---
title: 工具与单轮工具批处理（Codemode）
description: "使用 defineTool() 编写类型安全的 TypeScript 工具，支持 JSON Schema 与 Zod v4 校验、内置编码工具，以及按需开启的 QuickJS-WASM codemode 单轮批处理。"
status: current
---

# 工具与单轮工具批处理（Codemode）

[← 文档总览](README.md) · [English](../tools.md) · **简体中文** · [日本語](../ja/tools.md)

放在 `src/tools/` 目录下、导出 `defineTool()` 的 TypeScript 文件会在开发、构建与运行时自动发现加载，无需手动注册。

```ts
// src/tools/lookup-order.ts
import { defineTool } from "@fastagent-sh/fastagent";

export default defineTool({
  name: "lookup_order",
  description: "Fetch order status and shipping details by order ID.",
  parameters: {
    type: "object",
    properties: {
      orderId: { type: "string" },
    },
    required: ["orderId"],
    additionalProperties: false,
  } as const,
  execute: async ({ orderId }) => {
    const res = await fetch(`https://api.example.com/orders/${encodeURIComponent(orderId)}`);
    if (!res.ok) throw new Error(`Order lookup failed (${res.status})`);
    return res.json();
  },
});
```

## 参数校验（JSON Schema 或 Zod v4）

`parameters` 支持字面量 JSON Schema（配合 `as const` 获得完整 TypeScript 类型推断），或任意 Standard JSON Schema v1 校验库（**Zod v4**、Valibot、ArkType、Effect Schema）。非法参数会在进入 `execute()` 前被拒绝。

> [!TIP]
> 工具内部需要密钥时，请用 [`needs()`](secrets.md) 包裹 `defineTool()`，不要直接读取 `process.env`，确保凭据隔离且支持在线无重启轮换。

## 内置编码工具

默认情况下（`codingTools: true`），FastAgent 会暴露受[沙箱](sandboxes.md)约束的 `read`、`write`、`edit`、`bash` 四个内置工具：

```ts
// fastagent.config.ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-opus-5-5",
  codingTools: false, // 纯 API 或 SaaS 助手场景直接关闭文件与 Shell 工具
});
```

传入 `codingTools: ["read"]` 可仅开放只读子集；需要读写与 Shell 能力时，可搭配 `sandbox: "workspace"`（本地 OS 沙箱）或 `sandbox: "e2b"`（云端微虚拟机）。

## 单轮工具批处理（`codemode`）

当 Agent 需要跨多个只读工具或 MCP 服务器并发查询（例如拉取 25 条记录后筛出前 3 条）时，传统工具调用会消耗 N+1 轮模型往返并把海量原始 JSON 写入会话历史。

在 `fastagent.config.ts` 中启用 `codemode: true`，即可按需加载受隔离的 QuickJS-WASM 批处理工具（未启用时零冷启动损耗）：

```ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-opus-5-5",
  codemode: {
    timeoutMs: 60_000,
    memoryLimitBytes: 64 * 1024 * 1024,
    maxOutputTokens: 10_000,
    inlineBudget: 3_000,
  },
});
```

`codemode` 沙箱内无 Node.js API、文件系统、网络或环境变量权限：
- **并发扇出：** `await Promise.all(ids.map((id) => tools.lookup_order({ orderId: id })))` 在宿主机执行并只把过滤后的摘要返回给模型。
- **渐进发现：** 支持 `ALL_TOOLS`、`await searchTools(query, { limit?, namespace? })`、`await describeTool(name)` 与 `await describeNamespace(server)`。
- **持久暂存：** `store(key, value)` / `load(key)` 跨重启持久保存，并在会话分叉时精确回溯。

> [!WARNING]
> 带有 `requiresApproval` 或 `api.requestInput()` 的工具、递归调用 `tools.codemode()` 以及未列入 `session.tools` 的工具在 QuickJS 内全部默认拒绝执行，确保写操作始终走顶层 [HITL 人类在环](human-in-the-loop.md) 审批门禁。

## 下一步

- 为写操作配置人工审批门禁：[HITL 人类在环治理](human-in-the-loop.md)。
- 规范声明与在线轮换工具密钥：[密钥与运行时上下文层](secrets.md)。
- 接入外部工具服务：[MCP 服务器](mcp.md)。
