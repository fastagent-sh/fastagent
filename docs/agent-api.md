---
title: Agent API
description: "Call FastAgent from any app, backend, cron, or CLI: single-call invoke, sessions, resumable SSE streams, HITL resolve, remote auth, and HTTP API."
status: current
---

# Agent API

[← Docs](README.md) · **English** · [简体中文](zh-CN/agent-api.md) · [日本語](ja/agent-api.md)

Whether your agent runs embedded in your Node or Bun app (`openAgent`) or behind HTTP (`connectAgent`), you integrate with one contract: the Agent API.

```ts
import { connectAgent } from "@fastagent-sh/client";

const agent = connectAgent("https://support.example.com", {
  apiKey: process.env.SUPPORT_AGENT_KEY!,
});
// In-process instead:
// const agent = await openAgent(support, { root: "/var/lib/myapp/support" });

const reply = await agent.invoke(
  { conversation: "order:9231", content: "Where is my shipment?" },
  { wait: 120 },
);
console.log(reply.status, reply.answer?.text);
```

Full TypeScript types ship in `@fastagent-sh/client` and `@fastagent-sh/fastagent`, and every served instance exposes an OpenAPI 3.1 document at `GET /v1/openapi.json`. This guide explains how to choose the right call pattern and what guarantees you can rely on.

## Choose your call pattern

| Use case | Recommended call | Why |
| --- | --- | --- |
| **Webhooks, cron jobs, scale-to-zero hosts, or stateless backends** | `agent.invoke` / `invokeStream` (`POST /v1/invoke`) | One request creates or reuses a caller-named `conversation`, waits up to 600 s (or streams), and deduplicates retries via `Idempotency-Key`. |
| **Chat UIs with live token & tool progress** | `sessions.create` + `messages.stream` or `sessions.events` | Submit with `messages.stream`. To reconnect, look up the message and resume session history with `sessions.events`. |
| **Async / background job orchestration** | `messages.send` (without `wait`) + `messages.get(..., { wait })` | Returns immediately once persisted; poll or long-poll by `messageId` or `idempotencyKey` until `hasEnded(message)`. |
| **Signing a deployed instance into a model provider** | `connectAuth` (`/v1/auth/*`) or `fastagent login --remote` | Drives interactive OAuth or API-key login and persists credentials in the instance's durable storage. |

## Reliability guarantees

- **Track accepted work.** Save the session and message IDs from the receipt. A disconnected client cannot infer whether the request was accepted.
- **Retries.** Prefer `messages.get` when you know the session and message IDs. Check [retry limits and settings](#first-call-retries) before resending input.
- **After a disconnect.** Keep the session and message IDs. [Look up the request or reconnect to session events](#streaming-and-reconnection) without sending another message.
- **External effects.** A request key does not deduplicate a write at an external service. Reconcile uncertain outcomes with that service.

## Core objects

| Object | What it represents |
| --- | --- |
| **Agent** | One running instance (one trust domain). `info()` lists available models, tools, commands, starters, and sanitized runtime context `layers` provenance (`LayerInfo[]`); `usage()` reports [recorded usage](observability.md#read-usage-and-context). |
| **Session** | A durable conversation with history entries, `status` (`idle` / `running` / `awaiting_approval` / `input_required`), `title`, timestamps, settings (`model`, `thinkingLevel`, `instructions`, `tools`, `maxSteps`), optional `contextUsage`, cumulative `usage`, and live activity (`reply`, `activeTools`, `interrupts`, `queuedMessages`, `compacting`). |
| **Message** | One submission into a session, tracking its `status`, `entryId`, `interrupts`, `answer`, `error`, `idempotencyKey`, and caller `metadata`. |
| **Entry** | One immutable history record: `user`, `assistant`, `tool_result`, or `compaction`. Forked sessions share entries (with original ids) up to the fork point. |

```text
session s1
├─ message m1 "Where is order 9231?"   completed, answer = e4
│    e1 user · e2 assistant (tool call) · e3 tool_result · e4 assistant (answer)
├─ message m2 "And the refund?"        running
└─ message m3 "Thanks"                 queued, behind m2
```

> Watch a **session** to observe everything happening in a conversation; inspect a **message** to learn what happened to one specific request.

## Single-call invoke (`POST /v1/invoke`)

`invoke()` and `invokeStream()` handle session lookup/creation and message execution in a single round trip—ideal for webhooks, external schedulers, and scale-to-zero containers:

- **Caller-named `conversation`:** Pass `conversation: "daily-digest"` or `"slack:C123:456"`. FastAgent reuses the mapped session, or creates one titled with that name if absent or previously deleted.
- **Strict `sessionId`:** Target an existing session id directly (refuses `not_found` if missing). Mutually exclusive with `conversation`.
- **Automatic session:** Omit both to create a fresh session. Save an `idempotencyKey` before sending if you may need to [retry](#first-call-retries).
- **Session settings:** Optional `session` (`SessionSettings`) configures a new session or updates an existing one when explicitly passed.
- **Extended wait:** HTTP `POST /v1/invoke` supports `wait` up to `600` seconds (`LIMITS.invokeWaitSeconds`) or `"stream": true`.

```ts
const msg = await agent.invoke(
  {
    conversation: "daily-digest",
    content: "/daily-digest",
    whenBusy: "reject",
  },
  { wait: 300 },
);
```

### First-call retries

An `idempotencyKey` can identify a previous message without protecting later session changes. Both `invoke` and `invokeStream` apply any supplied `session` settings **before** checking for a duplicate message. For example, replaying a request with `maxSteps: 3` after raising the limit to 7 can reset it to 3, even when no new message runs.

Keep configuration changes in `sessions.update` and omit `session` from requests you intend to retry. If you know the session ID, use `messages.get({ sessionId, messageId })` or `messages.get({ sessionId, idempotencyKey })` to check the receipt without changing settings.

**Checking is different from retrying.** If you lose the first reply for an automatic session, `messages.get` needs the session ID as well as the request key. Repeating `invoke` can start work if the first request never arrived. If you no longer want the work started, do not resend. Without reliable evidence, acceptance remains unknown.

For an automatic session, FastAgent maps the request key to the generated session ID. The default lookup window is 24 hours from the mapping write. Expiration does not delete the session or its history. Keep `conversations.sqlite` with the rest of the SQLite state, or retain `fastagent_conversations` in PostgreSQL.

If the session was deleted, the mapping was lost or the window expired, resending the same request can create another session and repeat the operation. Check saved receipts and external effects before resubmitting. Reuse the original target, input and key only while the original session and lookup remain available.

## Working with sessions & messages

| Operation | Purpose |
| --- | --- |
| `info()`, `usage()` | Inspect capabilities (models, tools, commands, starters) and recorded model/tool usage |
| `sessions.create({ title?, model?, thinkingLevel?, instructions?, tools?, maxSteps?, forkFrom? })` | Create a session, or fork an existing session up to `forkFrom.entryId` |
| `sessions.get`, `sessions.list` | Fetch one session, or list sessions ordered by most recent activity (`limit`, `after`) |
| `sessions.update` | Update title or settings for future turns; pass `null` to clear a setting back to default |
| `sessions.delete` | Abort active work and delete the session permanently |
| `sessions.entries` | Paginate history (newest page first, then `prev` / `next`) |
| `sessions.events` | Stream replay + live snapshot + real-time events ([Streaming and reconnection](#streaming-and-reconnection)) |
| `sessions.cancel` | Request a stop for active, waiting and queued work in the session; returns `{ stopped: string[] }` |
| `sessions.compact` | Compact older context (`instructions?`); emits a `compaction` entry |
| `sessions.attachment` | Download binary bytes and `mimeType` for an image `ref` in an entry |
| `messages.send` | Admit a message; returns immediately or waits up to `wait` seconds (or until it pauses on an interrupt) |
| `messages.stream` | Admit a message, emit its receipt and follow it through a human wait until `done`, stream failure or detachment |
| `messages.get` | Look up a message by `{ sessionId, messageId }` or `{ sessionId, idempotencyKey }`, with optional `wait` |
| `messages.resolve` | Approve, deny, or submit structured input for a paused `PendingInterrupt` (with optional `responder` identity and `idempotencyKey`). On `approve`, re-verifies argument hashes, policy metadata, sibling approvals, and optional host `verifyApproval` before executing. |

Passing an `AbortSignal` (`signal`) stops your client wait or stream without canceling the agent's work—use `sessions.cancel` only to stop the whole session. `wait` is an upper bound in seconds, so always check `message.status` (or `hasEnded(message)`) when it returns.

A delayed cancel can stop a later message, even on the first attempt. The returned IDs do not mean every tool has exited or that a dispatched action was undone. Check the original messages with `messages.get`. With DSH, [a worker crash immediately after the response](https://github.com/fastagent-sh/fastagent/issues/1329) can allow active work to resume. Do not repeat the cancel to check its result.

### Sending options & message lifecycle

- **Content:** Pass a string or a non-empty array of `text` and base64 `image` parts. A message starting with `/<name>` matching `info().commands` expands that prompt template or `/skill:<name>` while recording the original text in the `user` entry.
- **Idempotency:** Pass `idempotencyKey` (1–256 chars, well-formed UTF-16 without NUL bytes or lone surrogates, unique per session). `connectAgent` generates a new key for each call when omitted. Supply your own key before the first call if you may need to retry.
- **Caller metadata:** Attach up to 16 string key-value pairs (keys 1–64 chars, values ≤ 512 chars) for your own routing/correlation. Returned on `send`, `get`, and `done`, and never shown to the model.
- **Busy sessions (`whenBusy`):**
  - `"queue"` (default): wait in line behind current work.
  - `"steer"`: request input at the next step of the running turn. This targets a session, not a message ID. If the turn changes before delivery, a different turn can receive it.
  - `"reject"`: refuse with `AgentError("busy")` (`details.reason: "running"`).

| Status | Terminal? | `answer` | Meaning |
| --- | --- | --- | --- |
| `queued` | No | — | Accepted and waiting its turn |
| `running` | No | — | Executing now |
| `awaiting_approval` | No | — | At least one pending approval; inspect each `interrupt.kind` for additional input requests |
| `input_required` | No | — | Awaiting structured input; no pending approvals |
| `completed` | Yes | Final `assistant` entry | Answered normally |
| `incomplete` | Yes | Partial `assistant` entry (token limit) or absent (`maxSteps`) | Hit model output token limit or `maxSteps` turn-step cap |
| `failed` | Yes | — | Failed; `message.error` explains why (`missing_model`, `auth_required`, `model_error`, `internal`) |
| `canceled` | Yes | — | Stopped by `sessions.cancel` or withdrawn from queue |

## Streaming and reconnection

Each stream returned by `messages.stream` or `invokeStream` has one reader. The first read submits the input. A second reader's first read rejects with `invalid_request`, even after the first reader leaves or finishes.

Calling either method again without the original key can start new work. Use `messages.get({ sessionId, messageId })` to check an existing request, including queued work.

**Handle approvals while reading the stream.** An `interrupt_requested` event does not end `messages.stream`. Waiting for the loop to exit before showing the approval can leave both sides waiting. Handle the request in the loop or detach and read the message's current interrupts. The same stream can continue after a decision.

Use `sessions.events(sessionId, { after, signal })` to watch an existing session:

1. **Replay:** Durable `entry` events after `after` (or all entries with `after: "start"`, none when omitted).
2. **Snapshot:** One `state` event with the current `Session` (including in-flight `reply`, `activeTools`, `queuedMessages`, and `compacting`).
3. **Live:** Updates for this session. A `done` event identifies one message, not the end of the session. Only history entries are replayed.

| Event | Carries |
| --- | --- |
| `entry` | Durable `Entry` (`tool_result` includes optional `details` from the tool) |
| `state` | Current `Session` snapshot (initial snapshot + title/setting updates) |
| `delta` | Live text chunk (`channel: "text"` for answer, `"thinking"` for reasoning) |
| `tool_started` | Tool invocation (`toolCallId`, `name`, `args`) |
| `tool_progress` | Tool status line (`text`) and optional multi-line `output` tail |
| `interrupt_requested` | Durable `PendingInterrupt` (`id`, `kind`, `toolName`, `summary`, optional `args` / `inputSchema`) |
| `interrupt_resolved` | Resolution receipt (`interruptId`, `messageId`, `outcome: InterruptOutcome` with `status: "approved" \| "denied" \| "submitted" \| "canceled" \| "superseded"`, `resolvedAt`, optional `resolvedBy` / `reason` / `supersededBy`) |
| `retrying` | Backoff notice (`attempt`, `maxAttempts`, `delayMs`, `reason`) |
| `compaction_started`, `compaction_failed` | Compaction trigger (`manual` / `threshold` / `overflow`) or failure `error` |
| `done` | Terminal `Message` |
| `stream_error` | Observation interrupted (`error`); check the original message for its outcome |

Save the last `entry.id` you successfully applied with the instance and session. Pass it as `after` on reconnect. Merge entries by ID within the session. If the cursor is rejected, check the target and reload available history rather than silently skipping to live updates.

For HTTP, `Last-Event-ID` overrides `after`. An SSE client can receive E2 before your application saves it. If only E1 was applied, reconnect with `after=E1` and no header or the same ID in the header. Disable automatic reconnect if it would send E2 and skip that entry.

Live deltas, interrupt notifications and `done` are not replayed. Replace your draft with `state.session.reply` if present, otherwise clear it. Refresh the message for its current pending decisions or answer. An approval or cancellation can change status without adding an entry. Closing the viewer does not cancel the message.

> [!NOTE]
> After multiple approvals in one tool round, replay can repeat a tool result at the cursor or show a different timestamp for the same ID. Compare with `sessions.entries` and use the entry ID, not the timestamp, to merge the timeline.

## Remote provider auth (`/v1/auth/*`)

CLI-served instances (`fastagent dev` / `start`) and embedded instances opting in via `agent.serve({ apiKeys, remoteAuth: true })` expose an Auth API (`connectAuth` from `@fastagent-sh/client/auth` or `fastagent login --remote`) so operators and cloud hosts can sign an instance into OAuth or API-key model providers without baking credentials into images. Stored credentials persist lazily in the instance's durable storage across restarts.

| Method | HTTP route | Purpose |
| --- | --- | --- |
| `auth.providers()` | `GET /v1/auth/providers` | List providers, supported methods (`oauth`, `api_key`), and auth status |
| `auth.startLogin({ provider, method? })` | `POST /v1/auth/login` | Start a login flow; returns `AuthFlowState` (`authUrl`, `deviceCode`, `prompt`, `status`) |
| `auth.getLogin(flowId, { wait? })` | `GET /v1/auth/login/{flowId}?wait` | Read or long-poll flow progress (`pending`, `awaiting_input`, `completed`, `failed`, `canceled`) |
| `auth.submitInput(flowId, { promptId, value })` | `POST /v1/auth/login/{flowId}/input` | Submit interactive input (callback URL, code, API key, selection) |
| `auth.cancelLogin(flowId)` | `DELETE /v1/auth/login/{flowId}` | Cancel an active login flow (`204`) |
| `auth.logout(provider)` | `DELETE /v1/auth/providers/{provider}` | Remove the stored credential (`{ removed: boolean }`) |

## Error handling

A rejected request, `message.error` and `stream_error` describe different failures. An HTTP `200` can carry a `failed` message. An `AgentError` from the client does not always mean a write was refused. See [choosing what to retry](errors.md#choosing-what-to-retry).

- **Known receipt:** use `messages.get` with the original session and message IDs. A `failed` message is terminal even when `message.error.retryable` is true.
- **Lost reply:** check the [retry limits](#first-call-retries) before resending input. Do not automatically repeat `sessions.create`, `sessions.update` or `sessions.cancel` after a transport failure.
- **Forward compatibility:** ignore unknown event types or entry kinds, treat unknown session statuses as busy and use `hasEnded(message)` for terminal states. An unknown error code is not permission to resend a write.

> [!TIP]
> See [Error Codes](errors.md) for the complete 12-code `AgentError` & `SandboxError` reference table with HTTP statuses and recovery actions.

## HTTP binding

All API routes live under `/v1` and require `Authorization: Bearer <key>` (configured via `FASTAGENT_API_KEY` or `serve({ apiKeys })`). Without a key, only `GET /health` is served. CORS is intentionally disabled—call the API from your backend, never directly from a browser.

| Method & path | Operation |
| --- | --- |
| `GET /health` | Public [service check](observability.md#check-service-availability) (`200 { "status": "ok" }` while ready, `503 { "status": "unavailable" }` during shutdown if reachable). A 200 does not imply `/v1` is enabled. |
| `GET /v1/agent`, `GET /v1/usage`, `GET /v1/openapi.json` | `info`, `usage`, OpenAPI 3.1 schema |
| `POST /v1/sessions`, `GET /v1/sessions?limit&after` | `sessions.create` (`201`), `sessions.list` |
| `GET`, `PATCH`, `DELETE /v1/sessions/{sessionId}` | `sessions.get`, `sessions.update`, `sessions.delete` (`204`) |
| `GET /v1/sessions/{sessionId}/entries?after&before&limit` | `sessions.entries` |
| `GET /v1/sessions/{sessionId}/events?after` | `sessions.events` (SSE; supports `Last-Event-ID`) |
| `POST /v1/sessions/{sessionId}/cancel`, `/compact` | `sessions.cancel`, `sessions.compact` (`202`) |
| `GET /v1/sessions/{sessionId}/attachments/{ref}` | `sessions.attachment` |
| `POST /v1/sessions/{sessionId}/messages` | `messages.send`; `messages.stream` with `"stream": true` |
| `GET /v1/sessions/{sessionId}/messages/{messageId}?wait` | `messages.get` by id |
| `GET /v1/sessions/{sessionId}/messages/by-key/{idempotencyKey}?wait` | `messages.get` by key |
| `POST /v1/sessions/{sessionId}/interrupts/{interruptId}/resolve` | `messages.resolve` (`approve` / `deny` / `submit`, optional `wait`, `Idempotency-Key`) |
| `POST /v1/invoke` | `invoke` (`wait` up to 600 s); `invokeStream` with `"stream": true` |
| `GET /v1/auth/providers`, `DELETE /v1/auth/providers/{provider}` | `auth.providers`, `auth.logout` |
| `POST /v1/auth/login`, `GET /v1/auth/login/{flowId}?wait` | `auth.startLogin`, `auth.getLogin` |
| `POST /v1/auth/login/{flowId}/input`, `DELETE /v1/auth/login/{flowId}` | `auth.submitInput`, `auth.cancelLogin` (`204`) |

Send `idempotencyKey` in the percent-encoded `Idempotency-Key` header. SSE streams emit `event: <type>`, JSON `data`, `id: <entry.id>` on durable `entry` events, and keepalive comments at least every 15 seconds. Refusals return `{ "error": AgentErrorData }`.

`connectAgent(url, { apiKey, fetch })` and `connectAuth(url, { apiKey, fetch })` (from `@fastagent-sh/client/auth`) accept an optional custom `fetch` function when routing through custom proxies or signed gateways.

```bash
# Single-call invoke with caller-named conversation (cron, webhooks, scale-to-zero)
curl -s https://support.example.com/v1/invoke \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: daily-2026-04-15" \
  -d '{"conversation": "daily-digest", "content": "/daily-digest", "whenBusy": "reject", "wait": 300}'

# Send to an explicit session
SEND=$(uuidgen)
curl -s https://support.example.com/v1/sessions/$SESSION/messages \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: $SEND" \
  -d '{"content": "Where is order 9231?", "wait": 60}'
```

## Security

- **One instance is one trust domain.** An API key grants full access to all sessions and auth endpoints on that instance.
- **Isolating end users.** Give users who must not access each other's data separate instances when coding tools are enabled, or disable coding tools (`codingTools: false`), ensure custom tools cannot access shared storage, and authorize every session id in your backend.
- **Keep keys server-side over HTTPS.** Rotate keys cleanly with comma-separated values (`FASTAGENT_API_KEY=new,old`).
- **A session id is not a credential.** Always verify user ownership of session ids in your application layer.

## Out of scope by design

Per-message token billing (batched/concurrent turns share model calls); structured JSON answer schemas (define a typed tool and read its `tool_result` entry); outbound completion webhooks (use `POST /v1/invoke`, `messages.get` with `wait`, or `sessions.events`); binary attachments other than images.

## Next steps

- Look up every structured `AgentError` code and recovery rule in [Error Codes](errors.md).
- Connect React `useChat()`, `AG-UI 1.0`, or `A2A 1.0` clients in [Frontend & Multi-Agent Protocols](protocols.md).
- Embed the Agent API in-process inside your Node or Bun backend in [Embedding](embedding.md).
