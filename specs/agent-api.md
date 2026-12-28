---
title: Agent API
status: proposed
---

# Agent API

> **Target SDK and HTTP v2.** The [released API](../docs/agent-api.md) uses different signatures, defaults and stream endings. The [v1 HTTP binding](../packages/client/src/http/contract.ts) stays unchanged.

Submit input, keep its [message](domain-model.md#task-message-and-execution) ID and follow the same work from any authorized handle to that instance. A message tracks one accepted input, even when several inputs share an answer. An entry records a fact in session history. Callers need no run or execution handle.

This contract is for callers of the Agent API. A trusted host can use a [native program](program-loading.md#what-the-author-supplies) directly or expose a business operation instead. Neither path requires implementing this interface. A binding that offers the Agent API must meet its [capability requirements](harness-contract.md#capability-requirements); hosting the program alone does not qualify it.

The binding validates the request and reports the harness's committed acceptance. A message is a view of that work. The binding cannot issue an earlier receipt for later delivery or resubmit work to answer a read.

## First call

```ts
const first = await agent.invoke({ content: "Save a release checklist to release.md." });
if (first.status === "completed") {
  console.log(first.answer?.text);
  const next = await agent.invoke({
    sessionId: first.sessionId,
    content: "Add a rollback plan to the same file.",
  });
  console.log(next.id, next.status);
} else {
  console.log(first.id, first.status, first.error);
}
```

Omit both `sessionId` and `conversation` to start fresh. Pass the returned `sessionId` to continue. Check status even when the reply has no text: a tool-only response can succeed. Neither `info()` nor `usage()` is a prerequisite.

## Shared TypeScript interface

Embedded and remote handles share this interaction contract. [Creation, startup, serving and shutdown](instance-opening.md#four-operations) belong to the host. The declarations below reuse unchanged [data shapes](../packages/client/src/agent-api.ts) through type-only imports. They do not describe exports available in the released client.

```ts
import type * as Data from "@fastagent-sh/client";

export type MessageId = Data.MessageId;
export type SessionId = Data.SessionId;
export type InterruptId = Data.InterruptId;
export declare const MessageId: { parse(value: unknown): MessageId };
export declare const SessionId: { parse(value: unknown): SessionId };
export declare const InterruptId: { parse(value: unknown): InterruptId };

export type AgentErrorData = {
  readonly code: string;
  readonly message: string;
  readonly details?: Data.Json;
};
export type WriteErrorData = AgentErrorData & {
  readonly commit: "not_applied" | "unknown" | "applied";
  readonly target?: InputTarget;
  readonly messageId?: MessageId;
  readonly sessionId?: SessionId;
  readonly interruptId?: InterruptId;
  readonly idempotencyKey?: string;
};
export type AgentError = Error & (AgentErrorData | WriteErrorData);
export declare const AgentError: { new(data: AgentErrorData | WriteErrorData): AgentError };

export type Usage = Data.Usage & { readonly coverage: "complete" | "partial" | "unknown" };
type Approval = Extract<Data.PendingInterrupt, { kind: "approval" }>;
type InputData = Extract<Data.PendingInterrupt, { kind: "input" }>;
type InputRequest = InputData & { readonly inputSchema: NonNullable<InputData["inputSchema"]> };
export type PendingInterrupt = Approval | InputRequest;
type Waiting =
  | { readonly status: "input_required"; readonly interrupts: readonly [InputRequest, ...InputRequest[]] }
  | { readonly status: "awaiting_approval"; readonly interrupts: readonly [Approval, ...PendingInterrupt[]] };

type Common = Omit<Data.Message, "status" | "answer" | "error" | "interrupts">;
type Terminal = Common & { readonly interrupts?: never } & (
  | { readonly status: "completed" | "incomplete"; readonly answer?: NonNullable<Data.Message["answer"]>; readonly error?: never }
  | { readonly status: "canceled"; readonly answer?: never; readonly error?: never }
  | { readonly status: "failed"; readonly answer?: never; readonly error: AgentErrorData }
);
type Pending = Common & { readonly answer?: never; readonly error?: never } & (
  | { readonly status: "queued" | "running"; readonly interrupts?: never }
  | Waiting
);
export type Message = Terminal | Pending;
export declare function hasEnded(message: Message): message is Terminal;
export type Session = Omit<Data.Session, "status" | "interrupts" | "usage"> & { readonly usage: Usage } & (
  | { readonly status: "idle" | "running"; readonly interrupts?: never }
  | Waiting
);

type Activity =
  | Extract<Data.SessionEvent, { type: "delta" | "tool_started" | "tool_progress" | "retrying" | "interrupt_resolved" }>
  | { readonly type: "interrupt_requested"; readonly interrupt: PendingInterrupt }
  | { readonly type: "done"; readonly message: Terminal }
  | { readonly type: "stream_error"; readonly error: AgentErrorData };
export type SessionEvent = Activity
  | Extract<Data.SessionEvent, { type: "entry" | "compaction_started" | "compaction_failed" }>
  | { readonly type: "state"; readonly session: Session };
export type MessageStreamEvent = Activity
  | { readonly type: "message"; readonly message: Message; readonly reason?: never }
  | { readonly type: "message"; readonly message: Pending & { readonly status: "queued" }; readonly reason: "predecessor_wait" };

type Part = Exclude<Data.SendRequest["content"], string>[number];
export type MessageInput = {
  readonly content: string | readonly [Part, ...Part[]];
  readonly metadata?: Data.Metadata;
  readonly idempotencyKey?: string;
};
type Automatic = { readonly sessionId?: never; readonly conversation?: never };
type Addressed =
  | { readonly sessionId: SessionId; readonly conversation?: never }
  | { readonly conversation: string; readonly sessionId?: never };
export type InputTarget = Automatic | Addressed;
export type InvokeRequest = MessageInput & (
  | (Automatic & { readonly whenBusy?: never })
  | (Addressed & { readonly whenBusy?: "queue" | "reject" })
);
export type MessageRef = MessageId | (InputTarget & { readonly idempotencyKey: string });
export type StreamOptions = { readonly signal?: AbortSignal };
export type WaitOptions = StreamOptions & { readonly waitMs?: number };
export type InterruptResponse = Data.InterruptResolution & {
  readonly interruptId: InterruptId;
  readonly idempotencyKey?: string;
  readonly responder?: string;
};
export type CreateSessionOptions = Omit<Data.CreateSessionOptions, "forkFrom"> & {
  readonly id?: string;
  readonly idempotencyKey?: string;
  readonly forkFrom?: { readonly sessionId: SessionId; readonly entryId?: string };
};

export interface Agent {
  info(): Promise<Data.AgentInfo>;
  usage(): Promise<Usage>;
  invoke(request: InvokeRequest, options?: WaitOptions): Promise<Message>;
  stream(request: InvokeRequest, options?: StreamOptions): AsyncIterable<MessageStreamEvent>;

  readonly messages: {
    get(ref: MessageRef, options?: WaitOptions): Promise<Message>;
    steer(id: MessageId, input: MessageInput): Promise<Message>;
    resolve(id: MessageId, response: InterruptResponse): Promise<Message>;
  };

  readonly sessions: {
    create(options?: CreateSessionOptions): Promise<Session>;
    get(id: SessionId): Promise<Session>;
    list(options?: Data.ListOptions): Promise<Data.Page<Session>>;
    update(id: SessionId, changes: Data.SessionChanges): Promise<Session>;
    delete(id: SessionId): Promise<void>;
    entries(id: SessionId, options?: Data.EntriesOptions): Promise<Data.Page<Data.Entry>>;
    events(id: SessionId, options?: StreamOptions & { after?: string }): AsyncIterable<SessionEvent>;
    cancel(id: SessionId): Promise<{ readonly stopped: readonly MessageId[] }>;
    compact(id: SessionId, options?: Data.CompactOptions): Promise<void>;
    attachment(id: SessionId, ref: string): Promise<{ mimeType: string; data: Uint8Array }>;
  };
}
```

- **References:** parse stored strings with `MessageId.parse(value)`, `SessionId.parse(value)` or `InterruptId.parse(value)`. Reject malformed or empty IDs with `invalid_request`. Parsing proves neither existence nor access. A message ID is sufficient for lookup within its instance and [cannot be reassigned](storage.md#references-after-restore).
- **Outcomes:** both bindings validate [status invariants](durability.md#observable-outcomes) before exposing snapshots or events. Include all pending blockers and their actual owner IDs. Put an approval first if any are pending. This orders the representation, not dispatch. An unrelated queued message never inherits a wait. Refuse a view the caller cannot see in full.
- **Input requests:** expose the same usable JSON Schema for the response object in snapshots and events. Validate against it before consuming the question. A responder label is not authorization. These shapes cover tool-bound [durable interrupts](harness-contract.md#interaction-capabilities); never fabricate a tool call for a notification or late reply.
- **Usage:** `coverage` describes [reported consumption at the requested scope](operability.md#interpret-usage-and-context). Use `complete` only with evidence covering the full scope, `partial` for known gaps or truncated retention, and `unknown` when coverage cannot be established. Counts are known reports only. Omit a model or tool's `cost` unless coverage and pricing for that total are complete. Never turn missing data into zero. Session, instance and context usage remain distinct.

## Submit, wait, and reconnect

### Target the original request

| Input selector | New input | Read after a lost receipt |
| --- | --- | --- |
| Neither | Allocate a fresh history | `messages.get({ idempotencyKey })` |
| `sessionId` | Require that session; never create a replacement | `messages.get({ sessionId, idempotencyKey })` |
| `conversation` | Bind an external thread on first admission, then continue its history | `messages.get({ conversation, idempotencyKey })` |

Follow the [session targeting rules](session-model.md#choosing-a-session). Select at most one target. A thread name is scoped to one authorized lifetime and retires with its session. A standalone job needs no thread name. Addressed input queues by default; `whenBusy: "reject"` refuses contention before admission. Use session operations for settings, not an invocation field.

`invoke` and `stream` use the same [admission rules](execution-model.md#admission-and-steering). Match a key within the authorized instance, stable caller namespace, operation and original target. Within the [retry window](session-model.md#retries-and-identity-reuse), equivalent retries return the original message's current state. Changing material input conflicts. Waiting, streaming or rotating credentials does not change the request. If two selectors address the same session with the same key in that namespace and window, only one selector can win admission. Reject the other with `409 conflict` regardless of order, including concurrent requests. A read with the losing selector never returns the winner's receipt. Independent sessions can use the same key.

A keyed read covers **ordinary input only**. It never searches other scopes, creates a session, wakes work or extends the retry window. Save the key before sending. Once the receipt is available, prefer its ID:

```ts
const request = { content: "Prepare the weekly report.", idempotencyKey: "weekly:42" };
const receipt = await agent.invoke(request, { waitMs: 0 });
const current = await agent.messages.get(receipt.id, { waitMs: 5_000 });
console.log(current.status, current.sessionId);
```

If the invocation receipt is lost, check `agent.messages.get({ idempotencyKey: "weekly:42" })`. A miss cannot exclude delayed delivery. If the work is no longer wanted, do not resend. Otherwise repeat the same request only within the retry window: this may be its first admission. After expiry, reconcile by saved IDs or application evidence.

### Observation limits

| Call | Return point |
| --- | --- |
| `invoke(request)` | Terminal outcome, this message's decision set, or a confirmed predecessor wait preventing it from starting |
| `invoke(request, { waitMs: 0 })` | Confirmed admission, possibly queued |
| `messages.get(ref)` or `get(ref, { waitMs: 0 })` | Current snapshot without waiting for progress |
| Either call with positive `waitMs` | Terminal outcome, this message's own decision set, or latest confirmed snapshot at the limit |

Ordinary queuing does not end a default invocation. If A parks before or after B is admitted, default `invoke(B)` returns B queued as soon as that dependency is confirmed. A positive wait continues across A's wait. It never waits for a human to answer B's own question.

Accept only nonnegative safe integers in milliseconds. Start the observation budget after admission or lookup. A transport may poll by receipt ID to honor it; never submit again or silently shorten the requested wait. A missing lookup target fails immediately. Aborting participation does not cancel accepted work.

## Stream a reply

```ts
for await (const event of agent.stream({ content: "Summarize the release notes." })) {
  if (event.type === "message") console.log(event.message.id, event.message.status, event.reason);
  if (event.type === "delta" && event.channel === "text") process.stdout.write(event.text);
  if (event.type === "done") console.log(event.message.status, event.message.error);
  if (event.type === "stream_error") console.error(event.error);
}
```

A submission iterable is lazy and single-consumer. Its first `next()` starts **at most one** submission, even without a key. Returning before the first read submits nothing. Reject a second consumer with `invalid_request` before any second send, including concurrent iteration. A separate `stream()` call is a new submission attempt.

The first frame is a `message` receipt. Keep its message and session IDs fixed. Scope activity to this input and its authorized shared work. Do not forward session snapshots, unrelated entries or another message's private details. An interrupt can name a different owner in the same shared work.

End observation at the first of:

- `done` with this message's terminal outcome. A replay of settled work still sends the receipt and `done`; no live deltas are required.
- A `message` with the complete pending set, or a queued `message` with `reason: "predecessor_wait"`. Either can be the first frame. Neither is a terminal outcome. A bare queued receipt or an individual interrupt notification does not end observation.
- `stream_error` on an established stream. A premature EOF, an invalid known frame or a mismatched receipt is an observation failure, never a terminal result.

Detach with the signal or iterator return. Reconnect with `messages.get(id)` or an independently authorized session subscription. Do not reopen a submission stream to check status.

## Follow a session

`sessions.events` observes an authorized session, not a particular message. It does not submit input. Reading one receipt does not grant access to the whole session. Recheck access on every connection, including retries. A session can continue after one message's `done`.

1. **Replay entries.** Omit `after` for no backlog, use `"start"` for all retained entries, or pass the last applied public entry ID for the strictly later entries. The cursor belongs to the selected instance and session. Reject an unavailable cursor before opening the stream. Only entry events set the SSE ID. HTTP `Last-Event-ID` takes precedence over `after`. The client may have received an entry it has not yet applied. When reconnecting from a saved cursor, omit the header or set it to that same cursor.
2. **Send current state.** Follow replay with a `state` snapshot at the transition to live observation. Include the outstanding waits and queue within scope. A session snapshot does not replace a message lookup.
3. **Continue live.** Deliver subsequent committed entries in history order without a gap or overlap at the transition. Live deltas, progress, decision notifications and `done` are not a replay log. A commit during replay must appear on one side of the transition, or the observer must learn that continuity was lost.

A refusal rejects the first read. On a delivery failure after attachment, report `stream_error` and end that observation. A broken connection can prevent the final frame reaching the client; treat unexpected EOF as interrupted delivery. An explicit abort or iterator return releases only that subscription. See [reconnecting a view](operability.md#reconnect-without-sending-work).

## Control the right work

- **Redirect:** `messages.steer(id, input)` returns a distinct message on admission. Match a keyed retry before testing liveness. For new input, check the [target](execution-model.md#admission-and-steering) at admission and incorporation. If the target ends first, cancel the unincorporated steer without an entry. Never convert it to a follow-up.
- **Respond:** `messages.resolve(id, response)` addresses the owning message and the specific interrupt. Accept `approve`, `deny` with optional `reason`, or `submit` with required `input`. Reject the wrong owner, action or payload without consuming the wait. Return the owning message after a [confirmed decision](harness-contract.md#matching-a-response). It may still be running or blocked. A keyed retry must match the original response even after settlement.
- **Create or fork:** `sessions.create` submits no input. An independent claim on an existing ID conflicts. A [fork](session-model.md#fork-and-delete) takes the inclusive public history cut (committed head by default) and the source's current explicit execution overrides at creation, then applies the child's overrides. A recognized creation retry returns the same session with its current settings, without recapturing history or reapplying changes.
- **Update:** apply one atomic [patch](runtime-mutability.md#which-settings-apply). Omit to keep, use `null` to clear an override, or `tools: []` to select none. Retrying a message never changes settings.
- **Cancel:** `sessions.cancel(id)` reports the public IDs of active, waiting and queued messages covered by the [committed stop](session-model.md#admission-and-control). Return an empty list if none. This can include work admitted since the last read. Do not simulate “stop this reply” with a session stop. Never repeat an uncertain cancellation automatically.
- **Delete:** refuse unfinished work at the deletion commit, even after a separate cancel. Retire the ID and thread binding. No implicit force, deletion of independent forks or rollback of shared files.

A creation key identifies one create request, including any requested ID, fork source and options. A steering key is scoped to its target message; a decision key to the owner and interrupt. A repeated decision must match the action, payload and material attribution. None of these keys aliases an ordinary input key. Recheck current authorization before matching or disclosing work, including retries and attachment reads. Refuse unsupported controls before changing work.

## Errors and commit evidence

| Boundary | SDK | HTTP |
| --- | --- | --- |
| Read failure | Reject with `AgentError` | Non-success JSON `{ error: AgentErrorData }` |
| Write failure, including before a usable submission stream receipt | Reject the call or first read with `AgentError` carrying `WriteErrorData` | Non-success JSON `{ error: WriteErrorData }` when deliverable |
| Accepted work failed | Return a `failed` message with `error` | 200 snapshot or terminal `done` |
| Established observation failed | Yield `stream_error` and end | SSE error if deliverable; the client reports interrupted delivery otherwise |

For writes, `commit` describes **this Agent API operation**, not the business outcome, an earlier attempt or a retry recommendation:

- `not_applied`: confirmed refusal before commit, including local validation failure or an abort known to precede sending.
- `unknown`: the operation may have committed. Use this for a lost or malformed write reply, untrusted intermediary error or abort after possible delivery without stronger evidence.
- `applied`: commitment is confirmed but returning or observing the result failed. A failed poll after a valid admission receipt must preserve that receipt's IDs. The poll itself is a read.

Preserve the supplied key and authorized known IDs. On `invoke` and `stream` write errors, include `target` whenever the original selector is known and valid: `{}` for automatic selection, `{ sessionId }` for explicit continuation or `{ conversation }` for an external thread. Omit `target` for other operations or an invalid or unknown selector. Absence never means automatic selection.

For example, after automatic admission followed by an observation failure:

```json
{"error":{"code":"unavailable","message":"Observation interrupted","commit":"applied","target":{},"idempotencyKey":"weekly:42","sessionId":"s7","messageId":"m42"}}
```

Read `m42` directly. If only the key and target are known, use `messages.get({ ...target, idempotencyKey })`. Never infer the selector from the top-level `sessionId`: it can identify a session allocated by admission. For steering, `messageId` identifies the steering receipt when known; retain the target separately as `details.targetMessageId`.

A client that loses the reply may know less than the server. Preserve the original target locally. Never infer `not_applied` from a status code alone. Use `unconfirmed` for an uncertain write when there is no more specific cause.

Read errors, stored message errors and stream errors have no `commit` field. V2 omits `retryable`; use [the operation and evidence](operability.md#diagnose-a-failure), not a status or retry delay alone. Repeating the original keyed input cannot restart a terminal failure.

## HTTP binding

Use the service base URL plus **`/v2`**. All paths below are relative to that prefix. Authenticate with `Authorization: Bearer <token>` over a protected connection. Never put bearer credentials in a URL. Return `Cache-Control: no-store` on sensitive responses. Use UTF-8 JSON and `Content-Type: application/json` for JSON bodies. Success bodies are the indicated values without a wrapper. `signal` controls local participation and is never serialized.

The request column names SDK shapes **minus `idempotencyKey` on writes**. Use the [header](#encoding-and-validation) instead. GET parameters are query fields, not a request body. `stream` is omitted for JSON and set to `true` for SSE.

| SDK | Method and path | Request | Success |
| --- | --- | --- | --- |
| `info()` | `GET /agent` | None | 200 AgentInfo |
| `usage()` | `GET /usage` | None | 200 Usage |
| `invoke` | `POST /invoke` | InvokeRequest fields plus optional `waitMs` | 200 Message |
| `stream` | `POST /invoke` | InvokeRequest fields plus `stream: true`, no `waitMs` | 200 reply SSE |
| `messages.get(id)` | `GET /messages/{id}` | Optional `waitMs` query | 200 Message |
| `messages.get(key)` | `GET /messages` | Required `idempotencyKey`, original selector if any, optional `waitMs` in query | 200 Message, never a list |
| `messages.steer` | `POST /messages/{id}/steer` | MessageInput | 200 steering Message |
| `messages.resolve` | `POST /messages/{id}/resolve` | InterruptResponse, including `interruptId` and `action` at top level | 200 owning Message |
| `sessions.create` | `POST /sessions` | CreateSessionOptions or `{}` | 201 Session with Location; 200 same Session on recognized retry |
| `sessions.get` | `GET /sessions/{id}` | None | 200 Session |
| `sessions.list` | `GET /sessions` | Optional `after`, `limit` query | 200 Page of Session |
| `sessions.update` | `PATCH /sessions/{id}` | SessionChanges | 200 Session |
| `sessions.delete` | `DELETE /sessions/{id}` | None | 204, no body |
| `sessions.entries` | `GET /sessions/{id}/entries` | Optional `after` or `before`, optional `limit` query | 200 Page of Entry |
| `sessions.events` | `GET /sessions/{id}/events` | Optional `after` query and `Last-Event-ID` header | 200 session SSE |
| `sessions.cancel` | `POST /sessions/{id}/cancel` | None | 200 `{ "stopped": [...] }` |
| `sessions.compact` | `POST /sessions/{id}/compact` | CompactOptions or `{}` | 204 after completion, no body |
| `sessions.attachment` | `GET /sessions/{id}/attachments` | Required `ref` query | 200 bytes, Content-Type supplies `mimeType` |

### Encoding and validation

- **Write keys:** for invoke (including stream), steer, resolve and session creation, remove `idempotencyKey` from the JSON and send it only as `Idempotency-Key`. Omit the header for unkeyed writes. Reject a top-level body or query key on writes, repeated key headers and keys on operations that cannot honor them. No implicit key substitution.
- **Key format:** accept 1–256 UTF-16 code units of well-formed Unicode excluding NUL. Encode the UTF-8 bytes as an [RFC 3986](https://www.rfc-editor.org/rfc/rfc3986#section-2.3) component: leave only ASCII letters, digits, `-`, `.`, `_`, `~` unescaped; use uppercase `%HH` otherwise. Require this canonical header format, decode once and preserve the exact value. No trimming, Unicode normalization or alternate quoted-string decoding.
- **Queries:** use UTF-8 form encoding, once. A literal plus is `%2B`; a space is `+` or `%20`. Reject invalid percent escapes, invalid UTF-8, duplicate parameters and missing required keys. Never interpolate a free-form key into a path. Keys are correlation data, not secrets; redact them from diagnostics as appropriate.
- **Thread names:** `conversation` must be nonblank, 1–200 UTF-16 code units of well-formed Unicode. Reject NUL and lone surrogates before SDK serialization, URL construction or admission. Apply the same checks to decoded JSON and query values. Preserve exact text without trimming, Unicode normalization or replacement of invalid characters.
- **References:** each path ID is one encoded segment. Require nonempty IDs that round-trip through the supported client, router and store; reject dot segments, path separators and control characters before URL construction or allocation. Do not truncate a valid reference. Page limits are integers from 1 to 500. Treat page cursors as opaque within the requested collection. Use unsigned decimal integers for numeric query values.
- **Strict inputs:** validate before applying defaults, dropping unknown fields or sending. Reject duplicate JSON member names, unknown request fields, contradictory selectors, present-but-invalid values, empty part arrays, invalid decision fields, and legacy `session`, `wait` or `whenBusy: "steer"`. Never promote a misspelled target to a fresh history. Apply the same checks to embedded calls and SDK options, including variables and spreads. User metadata and tool input follow their own schemas.

For a v2 service, set `FASTAGENT_URL` to the service base URL without `/v2` or a trailing slash, and `FASTAGENT_API_KEY` to the caller's bearer token. Send the encoded header for `weekly:42`:

```bash
curl --fail-with-body "$FASTAGENT_URL/v2/invoke" \
  -H "Authorization: Bearer $FASTAGENT_API_KEY" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: weekly%3A42' \
  -d '{"content":"Prepare the weekly report.","waitMs":0}'
```

Check the original automatic scope separately. Pass the raw key to `--data-urlencode` so curl encodes it once:

```bash
curl --fail-with-body --get "$FASTAGENT_URL/v2/messages" \
  -H "Authorization: Bearer $FASTAGENT_API_KEY" \
  --data-urlencode 'idempotencyKey=weekly:42'
```

### HTTP errors and event framing

| HTTP status | Error code and meaning |
| --- | --- |
| 400, 413, 415 | `invalid_request`: invalid fields, excessive size or unsupported media type, respectively |
| 401 | `unauthorized`: missing or invalid service credentials. Include `WWW-Authenticate: Bearer`. |
| 403, 404 | `forbidden` for denied access where disclosure is allowed; `not_found` for missing or concealed targets. Distinguish reference, cursor and route misses in `details.reason` where authorized. |
| 409 | `conflict` for changed retries, stale targets or unfinished deletion; `busy` for rejected contention; `missing_model` or `missing_tool` for unmet selections; `unsupported` for unavailable operations |
| 412 | `precondition_failed`: a supported HTTP precondition failed at commit. Reject unsupported guards with 400 before mutation. Never silently ignore them. |
| 429, 503 | `busy` for queue or capacity limits (429 for rate or queue limits, 503 for temporary capacity); `unavailable` for service loss (503). `Retry-After` conveys timing only. |
| 500 | `internal` or `unconfirmed` for a server failure without a more specific mapping |

```json
{"error":{"code":"conflict","message":"Session has unfinished work","commit":"not_applied"}}
```

Validate and authorize before opening SSE. Send `Content-Type: text/event-stream`. Each event has an `event:` name equal to the JSON `data.type`, one complete event object in `data:`, and a blank line terminator. Only session `entry` events set `id:`, equal to the public entry ID. A reply stream is not resumable by SSE ID. A queued reply can end observation with:

```text
event: message
data: {"type":"message","message":{"id":"m42","sessionId":"s7","status":"queued"},"reason":"predecessor_wait"}

```

Do not open a submission stream successfully before admission. Loss before the first valid receipt is a write failure with the evidence available to that client. After the receipt, use [reply stream rules](#stream-a-reply). For session streams use the [applied cursor](#follow-a-session); a session `done` never closes the subscription.

### Compatibility

V2 does not reinterpret v1 waits in seconds, change v1 stream endings or remove v1 error fields. A mixed deployment must route the major path intact or refuse it. Do not probe support with a mutation, redirect or retry a write under a different major, or rely on a header or earlier preflight to protect a later write. Apply the same rule to gateways and protocol adapters. Provider authentication management is separate from the Agent API.

Allow additive response fields that carry no required semantics. Preserve unknown error codes. Skip only explicitly informational extensions. Reject unknown statuses, invalid known events and any unsupported semantics needed to establish identity, authorization, commitment or termination. A malformed success cannot prove non-delivery.

## Acceptance cases

Run the same caller against embedded and authenticated HTTP bindings, then check raw HTTP and the generated OpenAPI contract. Apply the [capability rules](harness-contract.md#capability-requirements). Use deterministic model input, durable records and independent action logs, not final status alone.

1. Complete the [first call](#first-call), including a tool-only answer. Continue by ID. Race first use of a named thread. Reject unknown IDs, dual selectors and misspelled fields, including nonliteral SDK inputs, without creating work. Retire the thread and refuse delayed delivery.
2. Queue B before and after A parks. Distinguish ordinary queueing, predecessor wait, own wait and terminal completion. Cross a predecessor wait with positive `waitMs`; return the latest snapshot at expiry. Abort without cancellation. Verify single-consumer streams, including return before first read and concurrent iteration.
3. Drop the request before delivery and separately lose the reply after commit. Replace the worker. Read each original scope with same-key decoys, then retry through the other submission method. Verify one admission and action. Race a thread name and its bound session ID with one key in both orders. Verify one winner and one conflict. Test expiry, deletion and delayed delivery after a miss. Round-trip dot segments, spaces, plus, percent, Unicode and maximum-length keys and names. Reject malformed or duplicate encodings, NUL and lone surrogates before submission. Distinguish a literal `U+FFFD` from invalid input.
4. Disconnect before and after a receipt. Reject a nonterminal `done`, changed ID, mismatched SSE name and missing end marker. Verify no session leakage. Replay from the last applied cursor, then state and live, with concurrent commits and conflicting SSE header/query positions. Keep a second observer independent.
5. Race steering against completion and a queued successor. Check incorporation or cancellation, never retargeting. Race a settings change with preparation, retry a fork after the source changes and admit new work between cancel and delete. Check the actual committed history and overrides.
6. Exercise [shared waits](durability.md#claim-to-test-matrix) and mixed approval/input. Reject the wrong owner, unauthorized or partial view, invalid answer and changed retry. Resolve one question across replacement. Verify the remaining set, schema, same owning receipt and no duplicate dispatch.
7. Kill immediately after a session stop. Check public IDs, unrelated work, late decisions and later admissions. Drop mutation replies and fail a poll after admission. Recover each original selector from the serialized write error alone, even with a resolved session ID. Verify commit evidence, no implicit repeats, challenge headers, guarded writes and no mixed-major downgrade. Check that unknown or partial prices never appear as complete totals.
