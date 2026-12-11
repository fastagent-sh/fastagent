---
title: 故障排查
description: "快速定位并解决 FastAgent 环境初始化、pnpm 构建、本地 OS 与云沙箱、HITL 退出码、MCP 协议协商、远端认证及容器部署常见问题。"
status: current
---

# 故障排查

[← 文档总览](README.md) · [English](../troubleshooting.md) · **简体中文** · [日本語](../ja/troubleshooting.md)

按以下报错信息或现象检索修复方案。提交 Issue 时请附上 `npx @fastagent-sh/fastagent info --json` 的输出。

## 初始化与包管理器

### `missing model`

**原因：** 未配置默认模型且当前不在交互式终端中。
**解决：** 运行 `fastagent models [search]` 查找合法 `provider/modelId`，传入 `--model`、设置 `FASTAGENT_MODEL` 或写入 `fastagent.config.ts`。

### `auth: (none found)`

**原因：** 所选模型提供商尚未配置本地登录或环境变量密钥。
**解决：** 在项目目录下运行 `fastagent login`，或在 `.env` 中填入对应密钥（如 `ANTHROPIC_API_KEY`、`OPENAI_API_KEY`）。

### `pnpm` 提示 `Packages awaiting approval: protobufjs`

**原因：** `pnpm` v10–12 默认拦截传递依赖的 postinstall 脚本；`fastagent init` 已自动传入 `--config.strict-dep-builds=false` 确保安装顺利完成（`protobufjs` 纯 JS 模式无需该脚本即可正常工作）。
**解决：** 可安全忽略，或在工作区运行 `pnpm approve-builds` 消除提示。

### `src/tools/` 中的工具加载失败

**解决：**
- 确认 `package.json` 包含 `"type": "module"`；
- `src/tools/` 下仅直接放置默认导出 `defineTool(...)` 的工具文件，共享辅助模块移至 `lib/`；
- 相对导入保留 `.ts` 后缀（`../../lib/helper.ts`），纯类型导入使用 `import type`。

## 本地开发与 HITL 挂起

### `fastagent invoke` 以退出码 `2` 结束并提示 `next: fastagent interrupt ...`

**原因：** 工具触发了 [`requiresApproval` 或 `api.requestInput()`](human-in-the-loop.md)。无论本地直连、经 `dev` 转发还是 `--remote` 远程调用，`invoke` 均设计为非阻塞立即返回。
**解决：** 直接执行终端提示的 `fastagent interrupt approve|deny|submit ...` 命令（或用 `fastagent interrupt list` 查看）。

### `the storage ... is held by another process`

**原因：** 单写安全机制规定同一实例的 SQLite 文件或 PostgreSQL 租约同一时刻只能由一个进程持有。
**解决：** 停止另一个正在运行的 `start` / 独立进程；或保持 `fastagent dev` 运行，让本地 `fastagent invoke` 自动通过它转发共享会话。

## 沙箱与 MCP 服务器

### 本地 OS 沙箱拒绝启动

**原因：** 开启 `sandbox: "workspace"` 或 `"read-only"` 且包含 `bash` 时，若宿主系统无法提供内核隔离（例如缺少用户命名空间的非特权 Linux 容器无可用 `bwrap` 且未装 `landlock-run`，或 Windows 环境），FastAgent 会 fail-closed 拒绝启动。
**解决：** 在容器内使用默认容器边界（`--sandbox off`）或切换至[云端 `SandboxProvider`](sandboxes.md)（`--sandbox e2b`、`--sandbox vercel`）；在 Linux 宿主机上安装 `bubblewrap`（`bwrap`）。

### 云端 `SandboxProvider` 报错 `requires <SECRET_NAME>`

**原因：** 在 `openAgent()` 与 CLI 下，云沙箱（`e2b`、`vercel`、`modal`、`opensandbox`、`cloudflare`）严格禁止跨租户静默继承宿主机环境 `process.env` 或 `~/.modal.toml`。
**解决：** 在 `.env`（CLI）、`openAgent({ secrets })`（租户 BYOK）或适配器 `options`（平台共享密钥）中显式传入对应凭据；在单租户 Vercel OIDC 宿主上可显式传入 `secrets: process.env`。

### `MCP protocol version mismatch between client and server`

**原因：** 目标 MCP 服务端协议协商失败（例如旧版纯 HTTP+SSE 端点、与显式锁定的 `protocol: "2026-07-28"` 不兼容，或在 `server/discover` 探测阶段关闭连接）。
**解决：** 如对接旧版 `initialize` 服务端，请移除 `protocol: "2026-07-28"` 启用默认自动协商；或将服务端升级到兼容的 Streamable HTTP / stdio 实现（`@modelcontextprotocol/server@^2.4.0`）。

## 远端认证与容器部署

### `unauthorized` 与 `auth_required` 的区别

- **`unauthorized`（HTTP 401）：** 调用方传入的**服务端** `FASTAGENT_API_KEY` 缺失或错误，或 `verifyApproval` 拒绝了未授权的审批人。
- **`auth_required`（位于 `message.error`）：** 服务端已接受请求，但实例内部访问**上游模型提供商**缺少有效凭据。请在宿主机配置模型密钥或执行 `fastagent login <provider> --remote <name>`。

### `persistent storage is not mounted at /data`

**原因：** 部署容器（`FASTAGENT_DEPLOYED=1`）在使用本地 SQLite **或**开启了本地工作区 `codingTools`（`sandbox: "off" | "workspace" | "read-only"`）时要求挂载 `/data`。
**解决：**
- 挂载持久化卷至 `/data`（`-v my-agent-data:/data`）；**或者**
- 若需运行**零挂载卷的无状态 PostgreSQL 容器**（Kubernetes / Cloud Run / ECS），同时配置 `FASTAGENT_DATABASE_URL` + `FASTAGENT_NAME`，并将 `codingTools` 设为 `false` 或切换为远程云端沙箱（`FASTAGENT_SANDBOX=e2b` / `vercel` 等，详见[部署指南 — 轨道 1](deploy.md#轨道-1无状态-postgresql-容器kubernetes-cloud-run-ecs)）。

## 下一步

- 查阅全部结构化 `AgentError` 与 `SandboxError` 错误码：[错误码](errors.md)
- 检查运行日志与 W3C `traceparent` 链路追踪：[可观测性与 OpenTelemetry](observability.md)
- 了解密钥隔离与热轮换机制：[密钥与上下文层](secrets.md)
