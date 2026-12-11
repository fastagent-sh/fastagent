---
title: 可观测性与 OpenTelemetry
description: "导出隐私安全的 OpenTelemetry GenAI 链路追踪、W3C traceparent 跨暂停关联、结构化日志以及 Token 与费用统计。"
status: current
---

# 可观测性与 OpenTelemetry

[← 文档总览](README.md) · [English](../observability.md) · **简体中文** · [日本語](../ja/observability.md)

FastAgent 在全部运行时引擎上内置**默认隐私安全**的 OpenTelemetry 链路追踪、结构化日志与累计用量统计，确保原始提示词与密钥绝不外泄到监控平台。

## 启用 OpenTelemetry（OTLP/HTTP）

配置 `OTEL_EXPORTER_OTLP_ENDPOINT`（或 `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`），即可向 Honeycomb、Datadog、Grafana Tempo、Jaeger 或任意 OTLP Collector 导出标准 JSON 追踪 Span：

```bash
export OTEL_EXPORTER_OTLP_ENDPOINT="https://otel.example.com/v1/traces"
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer $OTEL_TOKEN"
export FASTAGENT_LOG_LEVEL="info"
npx @fastagent-sh/fastagent start ./dist
```

> [!NOTE]
> FastAgent 的 OTLP 埋点**默认隐私安全**：仅上报耗时、状态、`gen_ai.*` Token/费用属性与 W3C `traceparent` 链路 ID，**绝不记录**用户提示词、模型回复、工具参数、密钥或 `codemode` 脚本源码。

## 端到端 W3C `traceparent` 关联

将上游网关的 W3C `traceparent` 请求头透传给 `POST /v1/invoke` 或 `openAgent()`。FastAgent 会在工具调用、MCP 请求乃至跨数小时 `$0` 闲置 HITL 审批暂停后自动延续同一 `trace_id`，把恢复执行完整串入原始链路。

```bash
curl -X POST https://agent.example.com/v1/invoke \
  -H "Authorization: Bearer $FASTAGENT_API_KEY" \
  -H "traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" \
  -H "Idempotency-Key: inc:PD-8821" \
  -H "Content-Type: application/json" \
  -d '{"conversation":"inc:PD-8821","content":"Diagnose checkout 502 spike"}'
```

## 累计 Token 与费用统计

调用 `agent.usage()`（或 `GET /v1/usage`）获取实例级累计消耗，并通过 `session.usage` / `session.contextUsage` 查看单个会话的 Token 与上下文窗口占比：

```ts
const totals = await agent.usage();
const session = await agent.sessions.get(sessionId);
console.log(totals, session.usage, session.contextUsage);
```

## 结构化日志

通过 `FASTAGENT_LOG_LEVEL`（`debug` | `info` | `warn` | `error`）控制日志级别。运行日志包含会话 ID、消息 ID、状态迁移与错误码，并自动脱敏密钥与正文内容。

## 下一步

- 按错误码快速定位异常：[错误码参考](errors.md) 与 [故障排查](troubleshooting.md)。
- 了解 Webhook 幂等与重连机制：[Agent API](agent-api.md)。
- 查看隐私与安全边界：[技术架构](architecture.md)。
