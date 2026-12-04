---
title: MCP Servers
description: "Connect external tools from local stdio or remote Streamable HTTP MCP servers with secret interpolation, live rotation, human-in-the-loop approvals, and progressive gateway patterns."
status: current
---

# MCP Servers

Connect external tools from any local **stdio** or remote **Streamable HTTP** Model Context Protocol (MCP) server by declaring it in `.mcp.json` / `mcp.json`, in `fastagent.config.ts` (`mcpServers`), or through runtime [`layers`](configuration.md#runtime-context-layers). Discovered tools appear as `mcp__<server>__<tool>` identically across `pi-durable` and `dsh`.

Project-root `.mcp.json` / `mcp.json` is bundled into `dist/` by `fastagent build` and audited by `fastagent deploy check`. Editor dotfiles (`.cursor/mcp.json`, `.vscode/mcp.json`) and home-directory configs are ignored so builds remain self-contained across containers.

**Supported:** Auto-negotiated MCP protocol (stateless `2026-07-28` and legacy `initialize` servers, or pin `protocol: "2026-07-28"` per server to skip probing), tools returning text or JSON results, over **stdio** or **Streamable HTTP** (`type: "http"` or `"streamable-http"`).
**Out of scope:** Built-in MCP OAuth vaults, resources, prompts, sampling, elicitation, legacy HTTP+SSE, or live tool-list hot reload.

## 1. Remote Streamable HTTP servers & capability gateways

Connect remote SaaS MCP endpoints or progressive multi-source capability gateways (such as 4-meta-tool `discover` / `inspect` / `call` / `get_call` catalogs with scoped tokens) using `${VAR}` secret interpolation:

```ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-sonnet-4-6",
  codemode: true, // optional: scripts discover MCP tools via describeNamespace("catalog") / searchTools()
  mcpServers: {
    catalog: {
      type: "http", // "streamable-http" is also accepted in .mcp.json & mcpServers
      url: "https://mcp.catalog.example.com/mcp",
      headers: {
        Authorization: "Bearer ${CATALOG_SCOPED_TOKEN}",
      },
      requiresApproval: ["send_outreach", "update_crm_record"], // gate mutating tools
    },
  },
});
```

- **HTTPS & no redirects:** Non-loopback URLs require `https://`. Redirects are refused so `Authorization` headers can never leak across hosts.
- **Secret interpolation & live rotation:** `${NAME}` placeholders resolve strictly from instance secrets (`.env` locally, host env in containers, or `openAgent({ secrets })`). Calling `await agent.updateSecrets(nextSecrets)` updates HTTP MCP request headers in place with zero connection drops.
- **Auth errors:** HTTP `401` / `403` fails startup visibly with `McpError("authorization_required")`.

## 2. Local servers (`stdio`)

```ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "openai/gpt-5.5",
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

- Starts in the instance's working directory without a shell (`npx -y`, a dependency in `package.json`, an executable installed in your `Dockerfile`, or a relative binary under `assets/`).
- Receives only a minimal sanitized base environment (`PATH`, `HOME`, temp, locale) plus its declared `env`—never ambient host secrets.
- During `agent.updateSecrets()`, only `stdio` servers whose resolved `command`, `args`, or `env` actually changed are restarted.

## 3. Human approvals & `codemode` interaction

- **`requiresApproval`:** Set `requiresApproval: true` (all tools on that server) or `requiresApproval: ["tool_a", "tool_b"]` (specific MCP tool names) to pause turns durably in `awaiting_approval` until resolved via `messages.resolve` ([Human-in-the-loop governance](human-in-the-loop.md)).
- **`codemode` grouping:** When [`codemode`](configuration.md#codemode-tool-aggregation) is enabled, non-approval MCP tools are grouped under namespace `<server>` (`await describeNamespace("catalog")`, `await searchTools("query", { namespace: "catalog" })`), while approval-gated MCP tools are automatically excluded from scripts and enforced as top-level calls.

## 4. Timeouts & failure handling

- **Timeouts:** Protocol probe `15 s`, initial connection `30 s`, per-tool call `60 s` (`McpError("EraNegotiationFailed")` surfaces clearly as `"MCP protocol version mismatch between client and server"`).
- **Cancellation & crash recovery:** `sessions.cancel` forwards cancellation to the MCP server; MCP calls interrupted by a process crash are reported as interrupted (`replay: "unsafe"`) rather than blindly re-executed.
