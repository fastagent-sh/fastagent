---
title: 远端与客户端
description: "在 remotes.json 中保存远端部署端点，通过 CLI 远程巡检、调用、审批与登录，并使用零依赖 @fastagent-sh/client 连接 HTTP 或 AWS AgentCore 服务。"
status: current
---

# 远端与客户端

[← 文档总览](README.md) · [English](../remotes.md) · **简体中文** · [日本語](../ja/remotes.md)

通过 `~/.config/fastagent/remotes.json` 在终端统一管理多套线上部署，并在任意 Node、Bun、Deno、Web API 路由或边缘函数中使用零 Node.js 依赖的 `@fastagent-sh/client` 发起调用。

## 1. 保存命名远端（`fastagent remote`）

`fastagent remote` 管理 `~/.config/fastagent/remotes.json`（可通过 `FASTAGENT_REMOTES_PATH` 或 `$XDG_CONFIG_HOME/fastagent/remotes.json` 覆盖）：

```bash
# 推荐使用 $ENV_VAR 引用，避免明文密钥落盘
fastagent remote add prod https://agent.example.com --key '$PROD_AGENT_KEY' --default

fastagent remote list
fastagent remote list --json
fastagent remote default prod
fastagent remote remove prod
```

## 2. 远程查看信息、调用与处理中断

所有运维 CLI 命令均支持 `--remote <name>` 或 `--url <url>`（配合 `FASTAGENT_API_KEY` 或 `--key`）：

```bash
# 远程查看 AgentInfo（可用模型、工具、命令、脱敏 layers）
fastagent info --remote prod
fastagent info --remote prod --json

# 发送消息或复用命名对话
fastagent invoke --remote prod --conversation daily-brief "/daily-brief"

# 查看并处理挂起的 HITL 审批或结构化输入中断
fastagent interrupt list --remote prod
fastagent interrupt approve int_01J... --session ses_... --remote prod

# 列出或导出脱敏会话快照（SessionSnapshot JSON）
fastagent session list --remote prod
fastagent session export ses_... --remote prod -o snapshot.json
```

### 远程模型提供商认证

无需把模型提供商 Token 打入镜像，即可远程完成 OAuth 或 API Key 登录并持久化存储（配置 `FASTAGENT_CREDENTIALS_KEY` 开启 `AES-256-GCM` 加密）：

```bash
fastagent login openai-codex --remote prod
fastagent login openai/gpt-5.5 --check --remote prod --json   # exit 0 就绪，1 未就绪，2 参数无效
fastagent logout openai-codex --remote prod
```

注意区分两层认证：
- **`FASTAGENT_API_KEY`** 认证**调用方访问你的 FastAgent 实例**；
- **`fastagent login --remote`** 认证**你的 FastAgent 实例访问上游模型提供商**。

## 3. 在代码中连接（`@fastagent-sh/client`）

调用端**仅需安装 `@fastagent-sh/client`**（仅依赖 `effect`，零 Node.js 或云厂商 SDK）：

```ts
import { connectAgent } from "@fastagent-sh/client";
import { connectAuth } from "@fastagent-sh/client/auth";

const agent = connectAgent("https://agent.example.com", {
  apiKey: process.env.PROD_AGENT_KEY!,
});

const msg = await agent.invoke(
  { conversation: "customer:42", content: "Check my latest invoice" },
  { wait: 120 },
);

const auth = connectAuth("https://agent.example.com", {
  apiKey: process.env.PROD_AGENT_KEY!,
});
const providers = await auth.providers();
```

- **前端与多智能体协议适配器：** 通过 `@fastagent-sh/client/{ui-stream,ag-ui,a2a}` 对接 `useChat()`、`AG-UI 1.0` 或 `A2A 1.0`（见[前端与多智能体协议](protocols.md)）。
- **AWS Bedrock AgentCore（IAM SigV4）：** 通过 `@fastagent-sh/client/agentcore` 的 `connectAgentCore` / `connectAgentCoreAuth` 调用 AgentCore 实例（见[部署指南 — 轨道 3](deploy.md#轨道-3amazon-bedrock-agentcore-微虚拟机)）。

## 下一步

- 查阅全部 HTTP 路由、流式帧与认证接口：[Agent API](agent-api.md)
- 部署无状态容器、Fly.io / Railway 或 AWS AgentCore：[部署指南](deploy.md)
- 排查 `unauthorized` 与 `auth_required` 差异：[错误码](errors.md) · [故障排查](troubleshooting.md)
