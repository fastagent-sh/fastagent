---
title: Observability & OpenTelemetry
description: "Export privacy-safe OpenTelemetry GenAI traces with W3C traceparent correlation, structured logs, and cumulative token/USD usage metrics."
status: current
---

# Observability & OpenTelemetry

[← Docs](README.md) · **English** · [简体中文](zh-CN/observability.md) · [日本語](ja/observability.md)

FastAgent ships built-in, **privacy-safe** OpenTelemetry tracing, structured logging, and cumulative spend tracking across every runtime harness—with zero prompt or secret leakage to telemetry backends.

## Enable OpenTelemetry (OTLP/HTTP)

Set `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) to export standard OTLP/HTTP JSON spans to Honeycomb, Datadog, Grafana Tempo, Jaeger, or any OpenTelemetry collector:

```bash
export OTEL_EXPORTER_OTLP_ENDPOINT="https://otel.example.com/v1/traces"
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer $OTEL_TOKEN"
export FASTAGENT_LOG_LEVEL="info"
npx @fastagent-sh/fastagent start ./dist
```

> [!NOTE]
> FastAgent's OTLP instrumentation is **privacy-safe by default**: spans export latency, status, `gen_ai.*` token/cost attributes, and W3C `traceparent` IDs—**never** raw prompt text, model replies, tool arguments, secrets, or `codemode` script source.

## End-to-end W3C `traceparent` correlation

Forward your incoming request's W3C `traceparent` header into `POST /v1/invoke` or `openAgent()` calls. FastAgent propagates the `trace_id` across tool executions, MCP requests, and even multi-hour `$0`-idle HITL pauses so the resumed turn links cleanly to the original trace.

```bash
curl -X POST https://agent.example.com/v1/invoke \
  -H "Authorization: Bearer $FASTAGENT_API_KEY" \
  -H "traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" \
  -H "Idempotency-Key: inc:PD-8821" \
  -H "Content-Type: application/json" \
  -d '{"conversation":"inc:PD-8821","content":"Diagnose checkout 502 spike"}'
```

## Cumulative token & spend accounting

Query `agent.usage()` (or `GET /v1/usage`) for instance-level totals, and inspect `session.usage` / `session.contextUsage` for per-conversation token usage and active context fill:

```ts
const totals = await agent.usage();
const session = await agent.sessions.get(sessionId);
console.log(totals, session.usage, session.contextUsage);
```

## Structured logging

Control log verbosity with `FASTAGENT_LOG_LEVEL` (`debug` | `info` | `warn` | `error`). Operational logs include session IDs, message IDs, status transitions, and error codes while redacting secrets and user content.

## Next steps

- Diagnose common runtime errors in [Error Codes](errors.md) and [Troubleshooting](troubleshooting.md).
- Correlate webhook retries safely in [Agent API](agent-api.md).
- Review security boundaries in [Technical Architecture](architecture.md).
