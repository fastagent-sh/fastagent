---
title: Error Codes
description: "Reference every FastAgent AgentError code, HTTP status, retryability flag, and recommended client recovery action for production integrations."
status: current
---

# Error Codes

[← Docs](README.md) · **English** · [简体中文](zh-CN/errors.md) · [日本語](ja/errors.md)

The client can reject a call with `AgentError` (`{ code, message, retryable, details? }`) for a refusal or a communication failure. The same error shape appears on a failed message and in `stream_error`. Check where you received it.

```ts
import { AgentError } from "@fastagent-sh/client";

try {
  const message = await agent.invoke({ conversation: "order:9231", content: "Status?", idempotencyKey: "status:9231:1" }, { wait: 60 });
  if (message.status === "failed") console.error(message.id, message.error?.code);
} catch (error) {
  if (error instanceof AgentError) {
    console.error(error.code, error.retryable);
  }
  throw error;
}
```

## Choosing what to retry

**Do not use `retryable` as a resend rule.** It is a hint about the cause. It does not say whether the server applied the request. Honor `Retry-After` when present only after deciding that another attempt is appropriate.

| Observation | Next step |
| --- | --- |
| Read failed or a stream broke | Address the cause, then repeat the read or [reconnect](agent-api.md#streaming-and-reconnection). Keep the original target. |
| No reply to a submission | Check `error.details` for known IDs and the request key. Look up the message when possible, even for `unconfirmed`. If you only want to check acceptance, do not resend. Otherwise check the [retry limits](agent-api.md#first-call-retries) before repeating the original input, target and key. |
| No reply to an interrupt response | Check the owning message and pending requests. A decision key is not a message lookup key. If retrying the decision, keep the same interrupt, response and decision key. Never apply it to a new question. |
| Session change lost its reply | `connectAgent` can report `unavailable` with `retryable: true` even after the server applied the change. Inspect current state first. Repeating creation can create another session, an update can overwrite newer settings, and a second cancellation can stop later work. |
| Message ended as `failed` | Inspect the error. Retrying with a retained key returns the original failure, not a new model attempt. Decide separately whether to submit new work. |

Save a submission key before sending. Aborting a wait can reject with the signal's reason even after acceptance. If you know the session, check `messages.get({ sessionId, messageId })` or `messages.get({ sessionId, idempotencyKey })` with the submission key. An interrupted read or an expired mapping cannot prove that nothing ran.

## `AgentError` code reference

| Code | HTTP error status | Retryable | When it happens | Recommended action |
| --- | --- | --- | --- | --- |
| `invalid_request` | `400`, `413` | No | Malformed JSON, invalid `idempotencyKey`, schema failure, or payload too large (`details.reason: "too_large"`) | Fix caller payload; do not retry unchanged |
| `unauthorized` | `401` | No | Missing or invalid `FASTAGENT_API_KEY` or AWS SigV4 credentials | Check bearer token or IAM signing |
| `not_found` | `404` | No | Unknown session, message, interrupt, fork source or cursor | Verify the original target and retention. A fresh session does not recover missing work. |
| `conflict` | `409` | No | Interrupt already resolved or canceled under a different `idempotencyKey`, or new input refused because a DSH stop or earlier message outcome is unresolved | Inspect the interrupt outcome or use `messages.get` to check the original messages before deciding on another stop |
| `busy` | `409`, `429`, `503` | Yes | Session or host busy (`details.reason`: `"running"`, `"awaiting_approval"`, `"input_required"`, `"queue_full"` or `"capacity"`) | Inspect the blocker. Wait for capacity or a decision as appropriate. Do not change queue policy or approve automatically. |
| `missing_model` | `409` | No | No valid model configured (`agent.info().unusableDefault` explains why) | Set `model` or supply provider API key |
| `missing_tool` | `409` | No | Session allowlist enables a tool not present in the agent build | Align `session.tools` with `agent.info().tools` |
| `auth_required` | — *(in `message.error`)* | No | Upstream model provider lacks a valid credential or OAuth token expired | Run `fastagent login --remote` or `updateSecrets()` |
| `model_error` | — (in `message.error`) | Varies | Model failure, including exhausted retries | Check the provider and limits. A transient cause can still end the message. |
| `unconfirmed` | `500` | No | Write outcome uncertain or observation failed after recording a message | Use available IDs or the original key as described above. |
| `unavailable` | `503` | Yes | Service, storage or sandbox unavailable, or a transport failure | Retry reads as appropriate. Check whether a write took effect before repeating it. |
| `internal` | `500` | No | Unexpected failure | Correlate the original request and available IDs with server logs. |

> [!TIP]
> Client transport errors need not have an HTTP response. For unknown codes, keep known receipts and verify the operation before acting. Use `hasEnded(message)` from `@fastagent-sh/client` to check terminal message states.

## Sandbox errors (`SandboxError`)

When a configured `SandboxProvider` fails to initialize (for example: missing `E2B_API_KEY` under `openAgent({ secrets })`, or missing `bwrap` / `sandbox-exec` locally), FastAgent fails closed with `SandboxError("unavailable")` rather than falling back to unsandboxed host execution.

## Next steps

- Walk through concrete setup and deployment fixes in [Troubleshooting](troubleshooting.md).
- Review idempotency and reconnection guarantees in [Agent API](agent-api.md).
- Configure live credential recovery in [Secrets & Context Layers](secrets.md).
