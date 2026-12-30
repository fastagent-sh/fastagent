---
title: Observability & OpenTelemetry
description: "Check service availability, interpret recorded usage and export optional OTLP/HTTP traces."
status: current
---

# Observability & OpenTelemetry

[← Docs](README.md) · **English** · [简体中文](zh-CN/observability.md) · [日本語](ja/observability.md)

Start with the **session ID and message ID** returned by the [Agent API](agent-api.md). Use `messages.get` to check the request and `sessions.get` for current activity, pending decisions and usage. A trace can help explain latency or errors. Missing spans do not tell you whether the agent accepted or executed a request.

## Check service availability

`GET /health` and `HEAD /health` are public. A 200 means the service responded and reports ready. Without an API key the service can still return 200 while the Agent API is not mounted. Use an authenticated read for a targeted access check. Avoid polling `GET /v1/usage` as a health probe: aggregating usage can scan every session. Neither check tests a model call or guarantees that a particular message can proceed.

When embedding, `agent.busy()` can be false while a message awaits approval and another is queued. It can become true because a different session is running. Check the original message before deciding whether to intervene.

## Read usage and context

```ts
const totals = await agent.usage();
const session = await agent.sessions.get(sessionId);
console.log(totals, session.usage, session.contextUsage);
```

- **Instance:** `agent.usage()` (`GET /v1/usage`) reports recorded usage by model and tool. Pi Durable includes usage from deleted sessions. DSH sums the remaining sessions, so its total can decrease.
- **Session:** `session.usage` counts the session's own work. A fork inherits history but starts with empty usage. Two inputs can share one answer. Do not add a session total once per message or add it to the instance total.
- **Context:** `session.contextUsage`, when present, estimates context size from a recent model response. A fork can inherit it. Compaction can clear it. After switching models, wait for a new response before comparing tokens with the new window. It is not an exact count of the next prompt.

Treat costs as estimates, not invoices. In `fastagent session list`, `cost:n/a` means no model reported a cost. A subtotal marked `(partial)` includes only the models that reported a cost. An explicit zero appears as `$0.0000`. Even a priced model may lack reports for individual calls. An interrupted request may have no usage report. Pi Durable can count reported usage on failed attempts that DSH omits. DSH can also retain the session cost after reopening without retaining the cost on individual assistant entries.

## Enable OpenTelemetry (OTLP/HTTP)

Tracing is off by default. For a built agent, configure a trusted collector and start the service:

```bash
export OTEL_EXPORTER_OTLP_ENDPOINT="https://otel.example.com"
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20$OTEL_TOKEN"
fastagent start
```

The exporter appends `/v1/traces` to the base endpoint. To supply the exact URL instead, set `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`; it takes precedence. Only `http/json` is supported. Invalid protocol settings can prevent startup. Set `OTEL_SDK_DISABLED=true` to disable export. When embedding, pass these settings in `openAgent`'s `secrets` option.

The exporter batches spans and can drop them if the collector refuses a batch, falls behind or the worker exits. Model request spans can include `gen_ai.usage.input_tokens`, which already includes cache reads and writes. Do not add those attributes again. For example, 100 uncached input tokens, 40 cache reads and 20 cache writes give 160 input tokens.

## Correlate requests and protect diagnostics

Keep a mapping from your application request to the instance, session and message IDs. One message can involve several traces, especially across tools or human decisions. Do not rely on an incoming W3C `traceparent` becoming the agent's trace ID or continuing through a restart.

`FASTAGENT_LOG_LEVEL` (`debug`, `info`, `warn`, `error`) controls FastAgent's leveled text logs on stderr. It does not configure span export. Treat logs and traces as sensitive. Review identifiers, resource attributes and error details before enabling export. Limit access and retention, and keep credentials out of URLs and diagnostic labels.

See [Error Codes](errors.md) for failed requests and [Troubleshooting](troubleshooting.md) for deployment checks.
