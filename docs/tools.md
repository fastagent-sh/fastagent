---
title: Tools & Tool Batching (Codemode)
description: "Write typed TypeScript tools with defineTool(), JSON Schema or Zod v4, bounded output limits, and opt-in QuickJS-WASM codemode batching."
status: current
---

# Tools & Tool Batching (Codemode)

[← Docs](README.md) · **English** · [简体中文](zh-CN/tools.md) · [日本語](ja/tools.md)

Every TypeScript file under `src/tools/` exporting a `defineTool()` definition is discovered automatically at dev, build, and runtime—no manual registration required.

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

## Schema validation (JSON Schema or Zod v4)

Use a literal JSON Schema (`as const` for TypeScript inference) or a schema with Standard JSON Schema v1 input conversion. When the schema supplies a validator, FastAgent checks the arguments before calling your tool.

- **Runtime:** do not rely on every harness to enforce every literal constraint. For example, check a positive denominator before dividing or use a schema with runtime validation ([#1353](https://github.com/fastagent-sh/fastagent/issues/1353)).
- **TypeScript:** with `exactOptionalPropertyTypes` enabled, TypeScript 7.0.2 can reject a Zod 4.6.7 schema even when runtime validation works ([#1352](https://github.com/fastagent-sh/fastagent/issues/1352)).

> [!TIP]
> Need a secret inside a tool? Wrap `defineTool()` in [`needs()`](secrets.md) instead of reading `process.env` directly so credentials stay isolated and can rotate live without restarts.

## Built-in coding tools

By default (`codingTools: true`), FastAgent exposes `read`, `write`, `edit`, and `bash` confined by your configured [sandbox](sandboxes.md):

```ts
// fastagent.config.ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-opus-5-5",
  codingTools: false, // disable file/shell tools for pure API / SaaS copilots
});
```

Pass `codingTools: ["read"]` to expose a read-only subset, or keep `codingTools: true` paired with `sandbox: "workspace"` (local OS) or `sandbox: "e2b"` (cloud MicroVMs).

## Single-turn tool batching (`codemode`)

When an agent fans out across many read-only tools or MCP servers (for example: fetching 25 records and filtering to the top 3), standard tool calling costs N+1 model turns and dumps large raw payloads into session history.

Enable `codemode: true` in `fastagent.config.ts` to register a sandboxed QuickJS-WASM tool (lazy-loaded; zero cold-start overhead when disabled):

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

Inside `codemode`, the model runs one async JavaScript snippet with zero Node.js, filesystem, network, or env access:
- **Parallel fan-out:** `await Promise.all(ids.map((id) => tools.lookup_order({ orderId: id })))` runs on the host and returns only the distilled result.
- **Progressive discovery:** `ALL_TOOLS`, `await searchTools(query, { limit?, namespace? })`, `await describeTool(name)`, and `await describeNamespace(server)`.
- **Session scratchpad:** `store(key, value)` stages a JSON value for a successful script. `load(key)` reads it in the same session. See [storage and fork limitations](sessions-and-storage.md) before relying on it across restarts or forks.

> [!WARNING]
> Tool discovery does not classify a tool as read-only. Call [approval and input tools](human-in-the-loop.md#3-combine-codemode-fan-out-reads-with-top-level-hitl-gates) directly. Declare approval requirements explicitly and enforce access at the operation itself.

## Next steps

- Gate mutating tools with human approval in [Human-in-the-Loop (HITL) Governance](human-in-the-loop.md).
- Declare per-tool credentials safely in [Secrets & Context Layers](secrets.md).
- Connect external tool servers in [MCP Servers](mcp.md).
