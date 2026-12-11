---
title: 错误码参考
description: "完整查阅 FastAgent 的 AgentError 错误码、HTTP 状态码、可重试标记以及生产客户端的恢复处理建议。"
status: current
---

# 错误码参考

[← 文档总览](README.md) · [English](../errors.md) · **简体中文** · [日本語](../ja/errors.md)

被拒绝的操作会抛出携带 `{ code, message, retryable, details? }` 的 `AgentError`；执行失败的消息轮次则会在 `message.error` 上记录完全一致的结构化 `AgentErrorData`。

```ts
import { AgentError } from "@fastagent-sh/client";

try {
  await agent.invoke({ conversation: "order:9231", content: "Status?" }, { wait: 60 });
} catch (error) {
  if (error instanceof AgentError) {
    console.error(error.code, error.retryable, error.details);
    if (error.retryable) {
      // 可携带相同的 idempotencyKey 安全重试
    }
  }
}
```

## `AgentError` 错误码速查表

| 错误码 | HTTP 状态 | 可重试 | 触发原因 | 建议处理方式 |
| --- | --- | --- | --- | --- |
| `invalid_request` | `400`、`413` | 否 | JSON 格式错误、非法 `idempotencyKey`、参数校验失败或请求体过大（`details.reason: "too_large"`） | 修正调用入参，不要原样重试 |
| `unauthorized` | `401` | 否 | 缺少或无效的 `FASTAGENT_API_KEY` 或 AWS SigV4 签名 | 检查 Bearer Token 或 IAM 签名 |
| `not_found` | `404` | 否 | 未知的 `sessionId`、`messageId`、`interruptId`、`forkFrom` 或流游标 | 核对 ID 或创建新会话 |
| `conflict` | `409` | 否 | 审批中断已被其他 `idempotencyKey` 解决或取消 | 读取返回的最终结果并展示审批人 |
| `busy` | `409`、`429`、`503` | 是 | 会话或宿主繁忙（`details.reason`：`"running"`、`"awaiting_approval"`、`"input_required"`、`"queue_full"`、`"capacity"`） | 遵循 `Retry-After`、先处理待审批项或传 `whenBusy: "queue"` |
| `missing_model` | `409` | 否 | 未配置有效模型（`agent.info().unusableDefault` 说明具体原因） | 设置 `model` 或补齐模型密钥 |
| `missing_tool` | `409` | 否 | 会话白名单启用了当前构建产物中不存在的工具 | 将 `session.tools` 与 `agent.info().tools` 对齐 |
| `auth_required` | — *（位于 `message.error`）* | 否 | 上游模型提供商缺少有效凭据或 OAuth 令牌过期 | 执行 `fastagent login --remote` 或调用 `updateSecrets()` |
| `model_error` | — *（位于 `message.error`）* | 否 | 上游模型接口报错或触发限流耗尽 | 检查提供商状态、额度或切换备用模型 |
| `unconfirmed` | `500` | 否* | 崩溃或超时后写入结果未确认 | 携带**完全相同的 `idempotencyKey`** 重发以安全对账 |
| `unavailable` | `503` | 是 | 瞬时服务、数据库或沙箱不可用 | 按 `Retry-After` 退避并携相同 `idempotencyKey` 重试 |
| `internal` | `500` | 否 | 未预期的内部运行时错误 | 记录 `trace_id` 并排查服务端日志 |

> [!TIP]
> 为保证向前兼容，遇到未知错误码时请按 `error.retryable` 决定是否重试，并使用 `@fastagent-sh/client` 提供的 `hasEnded(message)` 判断消息是否已进入终态。

## 沙箱错误（`SandboxError`）

当已配置的 `SandboxProvider` 无法初始化（例如 `openAgent({ secrets })` 缺少 `E2B_API_KEY`，或本地未安装 `bwrap` / `sandbox-exec`）时，FastAgent 会默认拒绝启动并抛出 `SandboxError("unavailable")`，绝不静默降级为无隔离执行。

## 下一步

- 排查常见环境与部署问题：[故障排查](troubleshooting.md)。
- 了解幂等发送与流式重连：[Agent API](agent-api.md)。
- 在线修复与轮换模型凭据：[密钥与运行时上下文层](secrets.md)。
