---
title: Error Codes
description: "Reference every FastAgent AgentError code, HTTP status, retryability flag, and recommended client recovery action for production integrations."
status: current
---

# Error Codes

[← Docs](README.md) · **English** · [简体中文](zh-CN/errors.md) · [日本語](ja/errors.md)

Refused operations reject with an `AgentError` carrying `{ code, message, retryable, details? }`. Failed message turns record the exact same structured `AgentErrorData` shape on `message.error`.

```ts
import { AgentError } from "@fastagent-sh/client";

try {
  await agent.invoke({ conversation: "order:9231", content: "Status?" }, { wait: 60 });
} catch (error) {
  if (error instanceof AgentError) {
    console.error(error.code, error.retryable, error.details);
    if (error.retryable) {
      // Safe to retry with the same idempotencyKey
    }
  }
}
```

## `AgentError` code reference

| Code | HTTP | Retryable | When it happens | Recommended action |
| --- | --- | --- | --- | --- |
| `invalid_request` | `400`, `413` | No | Malformed JSON, invalid `idempotencyKey`, schema failure, or payload too large (`details.reason: "too_large"`) | Fix caller payload; do not retry unchanged |
| `unauthorized` | `401` | No | Missing or invalid `FASTAGENT_API_KEY` or AWS SigV4 credentials | Check bearer token or IAM signing |
| `not_found` | `404` | No | Unknown `sessionId`, `messageId`, `interruptId`, `forkFrom`, or stream cursor | Verify IDs or create a fresh session |
| `conflict` | `409` | No | Interrupt already resolved or canceled under a different `idempotencyKey` | Inspect returned outcome; show who resolved it |
| `busy` | `409`, `429`, `503` | Yes | Session or host busy (`details.reason`: `"running"`, `"awaiting_approval"`, `"input_required"`, `"queue_full"`, or `"capacity"`) | Honor `Retry-After`, resolve pending HITL, or pass `whenBusy: "queue"` |
| `missing_model` | `409` | No | No valid model configured (`agent.info().unusableDefault` explains why) | Set `model` or supply provider API key |
| `missing_tool` | `409` | No | Session allowlist enables a tool not present in the agent build | Align `session.tools` with `agent.info().tools` |
| `auth_required` | — *(in `message.error`)* | No | Upstream model provider lacks a valid credential or OAuth token expired | Run `fastagent login --remote` or `updateSecrets()` |
| `model_error` | — *(in `message.error`)* | No | Upstream LLM API returned an error or rate-limit exhaustion | Check provider status, quota, or fallback model |
| `unconfirmed` | `500` | No* | Write outcome uncertain after crash/timeout | Resend with the **exact same `idempotencyKey`** to reconcile safely |
| `unavailable` | `503` | Yes | Transient service, storage, or sandbox outage | Back off using `Retry-After` and retry with same `idempotencyKey` |
| `internal` | `500` | No | Unexpected internal runtime failure | Capture `trace_id` and inspect server logs |

> [!TIP]
> For forward compatibility, always branch on `error.retryable` for unrecognized error codes, and use `hasEnded(message)` from `@fastagent-sh/client` to check terminal message states.

## Sandbox errors (`SandboxError`)

When a configured `SandboxProvider` fails to initialize (for example: missing `E2B_API_KEY` under `openAgent({ secrets })`, or missing `bwrap` / `sandbox-exec` locally), FastAgent fails closed with `SandboxError("unavailable")` rather than falling back to unsandboxed host execution.

## Next steps

- Walk through concrete setup and deployment fixes in [Troubleshooting](troubleshooting.md).
- Review idempotency and reconnection guarantees in [Agent API](agent-api.md).
- Configure live credential recovery in [Secrets & Context Layers](secrets.md).
