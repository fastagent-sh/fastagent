---
title: MCP 服务器
description: "接入本地 stdio 与远程 Streamable HTTP MCP 服务器，支持 ${VAR} 密钥插值、在线轮换、HITL 审批门禁与单轮 codemode 批处理。"
status: current
---

# MCP 服务器

[← 文档总览](README.md) · [English](../mcp.md) · **简体中文** · [日本語](../ja/mcp.md)

在项目根目录 `.mcp.json`、`fastagent.config.ts`（`mcpServers`）或运行时 [`layers`](secrets.md#运行时上下文层layers) 中声明任意本地 **stdio** 或远程 **Streamable HTTP** MCP 服务器，发现的工具会自动注册为 `mcp__<server>__<tool>`。

```ts
// fastagent.config.ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-opus-5-5",
  codemode: true, // 可选：在单轮内并发批处理只读 MCP 工具调用
  mcpServers: {
    catalog: {
      type: "http", // 同样支持 "streamable-http"
      url: "https://mcp.catalog.example.com/mcp",
      headers: {
        Authorization: "Bearer ${CATALOG_SCOPED_TOKEN}",
      },
      requiresApproval: ["send_outreach", "update_crm_record"],
    },
  },
});
```

## 1. 远程 Streamable HTTP 服务器

- **强制 HTTPS 且拒绝重定向：** 非回环地址必须使用 `https://`，并拒绝 HTTP 重定向以防止 `Authorization` 请求头跨主机泄漏。
- **密钥插值与在线轮换：** `${NAME}` 严格从实例密钥（本地 `.env`、容器环境变量或 `openAgent({ secrets })`）解析；调用 `await agent.updateSecrets(nextSecrets)` 可无断流原地刷新 HTTP MCP 请求头（详见[密钥与运行时上下文层](secrets.md)）。
- **鉴权失败可见：** 返回 HTTP `401` / `403` 时启动阶段会明确抛出 `McpError("authorization_required")`。

> [!NOTE]
> `fastagent build` 会将项目根目录 `.mcp.json` / `mcp.json` 打包进 `dist/` 并由 `fastagent deploy check` 审计；编辑器私有配置（`.cursor/mcp.json`、`.vscode/mcp.json`）默认忽略以保证容器构建自包含。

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

- 在实例工作目录直接拉起（不经过 Shell），仅注入最小脱敏基础环境（`PATH`、`HOME`、临时目录与 locale）和显式声明的 `env`，绝不继承宿主机 `process.env`。
- 调用 `agent.updateSecrets()` 时，仅重启 `command`、`args` 或 `env` 发生实际变化的 `stdio` 子进程。

## 3. HITL 审批与 `codemode` 协同

- **`requiresApproval`：** 设为 `true`（该服务器全部工具）或具体工具名数组，即可在 `$0` 闲置状态下暂停等待人工审批（详见[HITL 人类在环治理](human-in-the-loop.md)）。
- **`codemode` 命名空间：** 开启 [`codemode`](tools.md#单轮工具批处理codemode) 后，只读 MCP 工具归入 `<server>` 命名空间（支持 `await describeNamespace("catalog")`），带审批门禁的工具自动从脚本中剔除并强制走顶层调用。

## 4. 协议支持、超时与范围

- **支持范围：** 自动协商 MCP 协议版本（无状态 `2026-07-28` 与传统 `initialize` 服务端；可配 `protocol: "2026-07-28"` 跳过探测），支持返回文本或 JSON 的 **stdio** 与 **Streamable HTTP** 工具。
- **超时与取消：** 协议探测 `15 s`、首次建连 `30 s`、单次工具调用 `60 s`；`sessions.cancel` 会透传取消信号，崩溃中断的调用会显式标记而不会盲目重试。
- **明确不在范围内：** 内置 MCP OAuth 凭据库、Resources、Prompts、Sampling、Elicitation、旧版 HTTP+SSE 与运行时工具列表热更新。

## 下一步

- 在单轮内批量编排只读 MCP 工具：[工具与单轮工具批处理（Codemode）](tools.md)。
- 为写操作 MCP 工具配置审批门禁：[HITL 人类在环治理](human-in-the-loop.md)。
- 管理 `${VAR}` 密钥与在线轮换：[密钥与运行时上下文层](secrets.md)。
