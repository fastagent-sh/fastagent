---
title: MCP Servers
description: "Connect external tools from local stdio or remote Streamable HTTP MCP servers with secret interpolation, live rotation, and HITL approvals."
status: current
---

# MCP Servers

[← Docs](README.md) · **English** · [简体中文](zh-CN/mcp.md) · [日本語](ja/mcp.md)

Connect external tools from any local **stdio** or remote **Streamable HTTP** Model Context Protocol (MCP) server in `.mcp.json`, `fastagent.config.ts`, or runtime [`layers`](secrets.md#runtime-context-layers-layers). Discovered tools appear automatically as `mcp__<server>__<tool>`.

```ts
// fastagent.config.ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-opus-5-5",
  codemode: true, // optional: batch read-only MCP calls in a single turn
  mcpServers: {
    catalog: {
      type: "http", // "streamable-http" is also accepted
      url: "https://mcp.catalog.example.com/mcp",
      headers: {
        Authorization: "Bearer ${CATALOG_SCOPED_TOKEN}",
      },
      requiresApproval: ["send_outreach", "update_crm_record"],
    },
  },
});
```

## 1. Remote Streamable HTTP servers

- **HTTPS & no redirects:** Non-loopback URLs require `https://`, and redirects are refused so `Authorization` headers can never leak across hosts.
- **Secret interpolation & live rotation:** `${NAME}` placeholders resolve strictly from instance secrets (`.env` locally, host env in containers, or `openAgent({ secrets })`). Calling `await agent.updateSecrets(nextSecrets)` updates HTTP MCP headers in place with zero dropped connections ([Secrets & Context Layers](secrets.md)).
- **Auth errors:** HTTP `401` / `403` fails startup visibly with `McpError("authorization_required")`.

> [!NOTE]
> Project-root `.mcp.json` / `mcp.json` is bundled into `dist/` by `fastagent build` and audited by `fastagent deploy check`. Editor dotfiles (`.cursor/mcp.json`, `.vscode/mcp.json`) are intentionally ignored so builds stay portable across containers.

## 2. Local servers (`stdio`)

```ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "openai/gpt-6.2-sol",
  mcpServers: {
    filesystem: {
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "/srv/project"],
      env: { LOG_LEVEL: "info" },
      requiresApproval: ["write_file", "move_file"],
    },
  },
});
```

- Starts in the instance working directory without a shell and receives only a minimal sanitized base environment (`PATH`, `HOME`, temp, locale) plus its declared `env`—never host `process.env` secrets.
- During `agent.updateSecrets()`, only `stdio` servers whose resolved `command`, `args`, or `env` changed are restarted.

## 3. HITL approvals & `codemode` interaction

- **`requiresApproval`:** Set `requiresApproval: true` (all tools on that server) or `requiresApproval: ["tool_a", "tool_b"]` to pause turns at `$0` idle until resolved via `messages.resolve` ([Human-in-the-Loop Governance](human-in-the-loop.md)).
- **`codemode` grouping:** When [`codemode`](tools.md#single-turn-tool-batching-codemode) is enabled, read-only MCP tools group under `<server>` (`await describeNamespace("catalog")`), while approval-gated MCP tools are excluded from scripts and enforced as top-level calls.

## 4. Protocol support, timeouts & scope

- **Supported:** Auto-negotiated MCP protocol (stateless `2026-07-28` and legacy `initialize` servers; pin `protocol: "2026-07-28"` to skip probing), tools returning text or JSON results over **stdio** or **Streamable HTTP**.
- **Timeouts:** Protocol probe `15 s`, initial connection `30 s`, per-tool call `60 s`. `sessions.cancel` forwards cancellation to the MCP server; crash-interrupted calls surface as interrupted rather than blindly re-executing.
- **Out of scope:** Built-in MCP OAuth vaults, resources, prompts, sampling, elicitation, legacy HTTP+SSE, or live tool-list hot reload.

## Next steps

- Batch read-only MCP calls in a single turn with [Tools & Tool Batching (Codemode)](tools.md).
- Gate mutating MCP tools with [Human-in-the-Loop (HITL) Governance](human-in-the-loop.md).
- Manage `${VAR}` secrets and live rotation in [Secrets & Context Layers](secrets.md).
