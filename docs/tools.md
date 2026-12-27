---
title: Tools & Tool Batching (Codemode)
description: "Write typed TypeScript tools with defineTool(), JSON Schema or Zod v4, bounded output limits, and native program calls for Pi Durable and DSH."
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

To filter intermediate results before the next model request, select non-interactive **authored** tools in `fastagent.config.ts`. For example, if your program declares a `lookup_order` tool, choose **one** of these configurations:

```ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  harness: "pi-durable",
  piCodemode: ["lookup_order"],
});
```

Pi reserves the name `codemode` even when the extension is off. Pi uses one permission for scripts and tool-to-tool calls. **Enabling `piCodemode` also restricts `api.executeTool()`**: if `outer` calls `inner`, `inner` must be on the list, which also makes it available to scripts. Leave Code Mode off if you cannot grant both callers access.

Pi's native `codemode` runs JavaScript in QuickJS. A script can call `text(await tools.lookup_order({ orderId: "42" }))`. The model helpers are off. Pi commits successful `store(key, value)` changes with the script result; `load(key)` reads committed session values. A compatible program can replay with recorded results. An interrupted nested tool still follows its own replay policy. Before re-entering a replay-safe binding, FastAgent validates the saved arguments against the current tool schema. If a session has an unfinished `codemode` call, keep the Pi extension available on replacement workers. Otherwise startup refuses to resume that work. See [forks](sessions-and-storage.md).

```ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  harness: "dsh",
  dshPtc: ["lookup_order"],
});
```

DSH's native `batch` runs TypeScript in a fresh local Node process. Use `inspect(await tools.lookup_order({ orderId: "42" }))`. The adapter disables Node APIs and requests DSH's read-only OS file policy. This requires Node.js (not Bun), a local workspace and a supported OS sandbox. Remote sandbox providers are refused. The VM alone does not isolate untrusted code. Variables do not survive the call. An interruption can leave an unknown tool result; check the destination before repeating work.

Both options are off when omitted. Each list must be nonempty and unique. The listed tools remain directly callable. A session tool allow-list must include both the program entry and each binding. A harness override cannot translate a program to the other language.

Choose safe lookups explicitly. The runtime does not infer whether a tool changes external state. Built-ins, skills, MCP tools and tools with `requiresApproval` cannot be selected. A selected tool cannot park for `api.requestInput()`. Keep [interactive tools](human-in-the-loop.md#3-combine-codemode-fan-out-reads-with-top-level-hitl-gates) outside the list and enforce access at the destination.

## Next steps

- Gate mutating tools with human approval in [Human-in-the-Loop (HITL) Governance](human-in-the-loop.md).
- Declare per-tool credentials safely in [Secrets & Context Layers](secrets.md).
- Connect external tool servers in [MCP Servers](mcp.md).
