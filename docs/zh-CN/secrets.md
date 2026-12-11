---
title: 密钥与运行时上下文层
description: "通过 needs() 隔离工具与模型密钥、使用 updateSecrets() 在线无重启轮换凭据，并按租户叠加运行时上下文层（layer.json）。"
status: current
---

# 密钥与运行时上下文层

[← 文档总览](README.md) · [English](../secrets.md) · **简体中文** · [日本語](../ja/secrets.md)

FastAgent 严格区分提交到 Git 的**不可变 Agent 代码**（`SYSTEM.md`、`AGENTS.md`、`skills/`、`src/tools/`、`fastagent.config.ts`）与在启动时注入或在线轮换的**运行时密钥及租户上下文层**。

## 用 `needs()` 声明工具级密钥

用 `needs()` 包裹所有读取密钥的工具或自定义模型提供商。若必填密钥缺失，启动阶段会立刻报错并精确指出声明文件：

```ts
// src/tools/list-issues.ts
import { defineTool, needs } from "@fastagent-sh/fastagent";

export default needs(
  ["LINEAR_API_KEY", { name: "LINEAR_TEAM", optional: true }],
  ({ LINEAR_API_KEY, LINEAR_TEAM }) =>
    defineTool({
      name: "list_issues",
      description: "List active Linear issues.",
      parameters: { type: "object", properties: {} } as const,
      execute: async () => {
        const res = await fetch("https://api.linear.app/graphql", {
          method: "POST",
          headers: {
            Authorization: LINEAR_API_KEY,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            query: `{ issues(filter: { team: { key: { eq: "${LINEAR_TEAM ?? "ENG"}" } } }) { nodes { id title } } }`,
          }),
        });
        return res.json();
      },
    }),
);
```

> [!WARNING]
> 切勿将 `.env` 打包进 `dist/` 或容器镜像。在 CI 中执行 `fastagent deploy check`，一旦检测到敏感文件或未声明变量会自动阻断发布。

## 在线无重启轮换密钥（`updateSecrets`）

在进程内嵌入场景（`openAgent()`）下，密钥库轮换时调用 `await agent.updateSecrets(nextSecrets)` 即可原子更新 `needs()` 工具、模型提供商密钥、HTTP MCP 请求头以及发生变更的 `stdio` MCP 子进程——**不释放存储锁，也不中断进行中的 SSE 流**。

## 本地 `.env` 与生产环境边界

- **本地开发（`fastagent dev`）：** 自动加载项目目录的 `.env`。
- **生产部署（`openAgent()` 或 `FASTAGENT_DEPLOYED=1`）：** 绝不读取本地 `.env`、`.fastagent/` 或 `~/.fastagent`，必须通过 `openAgent({ secrets })` 或容器环境变量显式传入。
- **沙箱子进程：** `bash`、技能脚本、`stdio` MCP 与云沙箱绝不继承宿主机 `process.env`。

## 运行时上下文层（`layers`）

无需为每个租户单独构建镜像，即可在运行时为同一份编译产物叠加组织、团队或工作区级指令、技能、模型默认值与 MCP 服务器：

```json
// ./workspace-eng/layer.json
{
  "id": "team:eng",
  "label": "Engineering Workspace",
  "instructions": ["Include commit SHAs in every root-cause summary."],
  "hideSkills": ["legacy-playbook"],
  "defaults": {
    "model": "anthropic/claude-opus-5-5",
    "maxSteps": 30
  }
}
```

可通过 `--layer ./workspace-eng`、`FASTAGENT_LAYERS` 或 `openAgent({ layers })` 传入，按**从宽到窄**顺序合并（`instructions` 顺序追加；`skills`、`mcpServers` 与 `defaults` 就近覆盖）。调用 `agent.info().layers` 可查看脱敏后的上下文来源信息，绝不暴露密钥值或指令原文。

## 下一步

- 了解宿主机与沙箱的隔离边界：[沙箱与执行隔离](sandboxes.md)。
- 在 CI 中启用防泄漏门禁：[打包、分发与 CI/CD](packaging-and-ci.md)。
- 配置 MCP 的 `${VAR}` 密钥插值：[MCP 服务器](mcp.md)。
