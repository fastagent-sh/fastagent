---
title: MCP 服务器
description: "接入本地 stdio 或远程 Streamable HTTP MCP 工具服务器：支持密钥安全插值、在线热轮换、HITL（人类在环）门禁与渐进式能力网关对接。"
status: current
---

# MCP 服务器

通过在项目根目录 `.mcp.json` / `mcp.json`、`fastagent.config.ts`（`mcpServers`）或运行时 [`layers`](configuration.md#运行时上下文层layers) 中声明，即可接入任意本地 **stdio** 或远程 **Streamable HTTP** Model Context Protocol（MCP）服务器。发现的工具在 `pi-durable` 与 `dsh` 上统一暴露为 `mcp__<server>__<tool>`。

项目根目录的 `.mcp.json` / `mcp.json` 会由 `fastagent build` 打包进 `dist/` 并接受 `fastagent deploy check` 审计；编辑器私有配置（`.cursor/mcp.json`、`.vscode/mcp.json`）与主目录配置会被忽略，确保构建产物跨容器完全自包含。

**支持范围：** 自动协商 MCP 协议版本（同时兼容无状态 `2026-07-28` 与旧版 `initialize` 服务端；也可按服务器配置 `protocol: "2026-07-28"` 跳过探测并显式锁定），返回文本或 JSON 结果的工具，传输层支持 **stdio** 与 **Streamable HTTP**（`type: "http"` 或 `"streamable-http"`）。
**不包含：** 内置 MCP OAuth 金库、resources、prompts、sampling、elicitation、旧版 HTTP+SSE 及工具列表实时热更新。

## 1. 远程 Streamable HTTP 服务器与能力网关

使用 `${VAR}` 密钥占位符对接远程 SaaS MCP 端点或渐进式多源能力网关（例如带作用域 Token 的 4 元工具 `discover` / `inspect` / `call` / `get_call` 目录网关）：

```ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-sonnet-4-6",
  codemode: true, // 可选：脚本可通过 describeNamespace("catalog") / searchTools() 检索工具
  mcpServers: {
    catalog: {
      type: "http", // .mcp.json 与 mcpServers 中同样支持 "streamable-http"
      url: "https://mcp.catalog.example.com/mcp",
      headers: {
        Authorization: "Bearer ${CATALOG_SCOPED_TOKEN}",
      },
      requiresApproval: ["send_outreach", "update_crm_record"], // 为高危写工具加装 HITL 审批门禁
    },
  },
});
```

- **强制 HTTPS 与禁止重定向：** 非回环地址必须使用 `https://`，且拒绝 HTTP 重定向，防止 `Authorization` 头跨域名泄漏。
- **密钥插值与在线热轮换：** `${NAME}` 严格从实例密钥源（本地 `.env`、容器环境变量或 `openAgent({ secrets })`）解析；调用 `await agent.updateSecrets(nextSecrets)` 会原地更新 HTTP 请求头，不断开现有连接。
- **鉴权失败：** HTTP `401` / `403` 会在启动时显式抛出 `McpError("authorization_required")`。

## 2. 本地服务器（`stdio`）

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

- 在实例工作目录下不经 Shell 直接启动，仅接收最小清洗基础环境（`PATH`、`HOME`、临时目录、语言区域）与显式声明的 `env`，绝不继承宿主机杂项密钥。
- 执行 `agent.updateSecrets()` 时，仅当某个 `stdio` 服务器解析后的命令、参数或 `env` 值发生变化时才会平滑重启该子进程。

## 3. HITL 审批与 `codemode` 协同

- **`requiresApproval`：** 设置 `requiresApproval: true`（整服全部工具）或 `requiresApproval: ["tool_a", "tool_b"]`（指定工具名），调用前会持久化挂起至 `awaiting_approval`（见 [HITL（人类在环）治理](human-in-the-loop.md)）。
- **`codemode` 命名空间：** 开启 [`codemode`](configuration.md#codemode-工具聚合) 后，非审批 MCP 工具自动归入 `<server>` 命名空间（支持 `await describeNamespace("catalog")` 与 `await searchTools("query", { namespace: "catalog" })`），带审批门禁的 MCP 工具自动从脚本可调面剔除并强制走顶层审批调用。

## 4. 超时与错误处理

- **超时：** 协议探测 `15 s`、初始连接 `30 s`、单次工具调用 `60 s`（协议版本不兼容 `ERA_NEGOTIATION_FAILED` 会清晰报告为 `"MCP protocol version mismatch between client and server"`）。
- **取消与崩溃恢复：** `sessions.cancel` 会向 MCP 服务器转发取消信号；进程崩溃中断的 MCP 调用标记为 `replay: "unsafe"`，重启后显式报告中断而非盲目重放。
