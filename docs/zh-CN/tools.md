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

[Pi `piCodemode` · DSH `dshPtc`](../tools.md#single-turn-tool-batching-codemode)

```ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  harness: "pi-durable",
  piCodemode: ["lookup_order"],
});
```

## 下一步

- 为写操作配置人工审批门禁：[HITL 人类在环治理](human-in-the-loop.md)。
- 规范声明与在线轮换工具密钥：[密钥与运行时上下文层](secrets.md)。
- 接入外部工具服务：[MCP 服务器](mcp.md)。
