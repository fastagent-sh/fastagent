---
title: Agent API
status: proposed
---

# Agent API

> **Proposed caller contract.** See the [released API](../docs/agent-api.md) for current behavior. The examples below describe the target, not a second supported version or a migration path.

Submit input, keep its [message](domain-model.md#task-message-and-execution) ID and follow the same work from any authorized handle to that instance. A message tracks one accepted input, even when several inputs share an answer. An entry records a fact in session history. Callers need no run or execution handle.

This contract is for callers of the Agent API. A trusted host can use a [native program](program-loading.md#what-the-author-supplies) directly or expose a business operation instead. Neither path requires implementing this interface. A binding that offers the Agent API must meet its [capability requirements](harness-contract.md#capability-requirements); hosting the program alone does not qualify it.

The binding validates the request and reports the harness's committed acceptance. A message is a view of that work. The binding cannot issue an earlier receipt for later delivery or resubmit work to answer a read.

## First call

```ts
const first = await agent.invoke({ content: "Save a release checklist to release.md." });
if (first.status === "completed") {
  console.log(first.text);
  const next = await agent.invoke({
    sessionId: first.sessionId,
    content: "Add a rollback plan to the same file.",
  });
  console.log(next.id, next.status);
} else {
  console.log(first.id, first.status, first.error);
}
```

Omit both `sessionId` and `sessionKey` to start fresh. Pass the returned `sessionId` to continue. Check status even when the reply has no text: a tool-only response can succeed. Neither `info()` nor `usage()` is a prerequisite.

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

type ErrorFields = {
  readonly code: string;
  readonly message: string;
  readonly details?: Data.Json;
};
export type AgentErrorData = ErrorFields & { readonly commit?: never };
export type WriteErrorData = ErrorFields & {
  readonly commit: "not_applied" | "unknown" | "applied";
  readonly target?: InputTarget;
  readonly messageId?: MessageId;
  readonly sessionId?: SessionId;
  readonly interruptId?: InterruptId;
  readonly idempotencyKey?: string;
};
export type AgentError = Error & (AgentErrorData | WriteErrorData);
export declare const AgentError: { new(data: AgentErrorData | WriteErrorData): AgentError };

export type Tokens = {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly cost?: number;
};
export type Usage = {
  readonly coverage: "complete" | "partial" | "unknown";
  readonly models: Readonly<Record<string, Tokens>>;
  readonly tools: Readonly<Record<string, Tokens>>;
};
type JsonObject = Readonly<Record<string, Data.Json>>;
type Named = { readonly name: string; readonly description?: string };
export type AgentInfo = {
  readonly id: string;
  readonly name?: string;
  readonly program: Named;
  readonly prompts: readonly (Named & { readonly argumentsSchema?: JsonObject })[];
  readonly skills: readonly Named[];
};
export type ModelCatalog = {
  readonly defaultModel?: string;
  readonly models: readonly {
    readonly id: string;
    readonly name?: string;
    readonly thinkingLevels?: readonly Data.ThinkingLevel[];
    readonly contextWindow?: number;
  }[];
};
type Approval = Extract<Data.PendingInterrupt, { kind: "approval" }>;
type Question = Extract<Data.PendingInterrupt, { kind: "input" }> & { readonly inputSchema: JsonObject };
export type PendingInterrupt = Approval | Question;
type Waiting = {
  readonly status: "requires_action";
  readonly interrupts: readonly [PendingInterrupt, ...PendingInterrupt[]];
};
type Common = {
  readonly id: MessageId;
  readonly sessionId: SessionId;
  readonly inputEntryId?: string;
  readonly metadata?: Data.Metadata;
  readonly idempotencyKey?: string;
};
type Result = { readonly text?: string; readonly answerEntryId?: string };
type Terminal = Common & { readonly interrupts?: never } & (
  | (Result & { readonly status: "completed"; readonly error?: never })
  | (Result & { readonly status: "incomplete"; readonly reason: "max_steps" | "max_tokens"; readonly error?: never })
  | { readonly status: "canceled"; readonly text?: never; readonly answerEntryId?: never; readonly error?: never }
  | { readonly status: "failed"; readonly text?: never; readonly answerEntryId?: never; readonly error: AgentErrorData }
);
type Pending = Common & { readonly text?: never; readonly answerEntryId?: never; readonly error?: never } & (
  | { readonly status: "queued"; readonly reason?: "predecessor_wait"; readonly interrupts?: never }
  | { readonly status: "running"; readonly interrupts?: never }
  | Waiting
);
export type Message = Terminal | Pending;
export declare function hasEnded(message: Message): message is Terminal;
type SessionSettings = { readonly model?: string; readonly thinkingLevel?: Data.ThinkingLevel };
export type SessionSummary = {
  readonly id: SessionId;
  readonly title?: string;
  readonly status: "idle" | "running" | "requires_action";
  readonly createdAt?: number;
  readonly updatedAt?: number;
};
export type Session = SessionSummary & SessionSettings & {
  readonly activeMessageIds: readonly MessageId[];
  readonly queuedMessages: readonly Data.QueuedMessage[];
  readonly usage: Usage;
  readonly contextUsage?: Data.ContextUsage;
} & (Waiting | { readonly status: "idle" | "running"; readonly interrupts?: never });

type Activity =
  | Extract<Data.SessionEvent, { type: "delta" | "tool_started" | "tool_progress" | "retrying" | "interrupt_resolved" }>
  | { readonly type: "interrupt_requested"; readonly interrupt: PendingInterrupt }
  | { readonly type: "done"; readonly message: Terminal };
type SubmissionStreamError = WriteErrorData & {
  readonly commit: "applied";
  readonly messageId: MessageId;
  readonly sessionId: SessionId;
  readonly target: InputTarget;
  readonly idempotencyKey: string;
};
type StreamFailure<E> = { readonly type: "stream_error"; readonly error: E };
export type SessionEvent = Activity | StreamFailure<AgentErrorData>
  | Extract<Data.SessionEvent, { type: "entry" | "compaction_started" | "compaction_failed" }>
  | { readonly type: "state"; readonly session: Session };
export type MessageStreamEvent<E = AgentErrorData | SubmissionStreamError> =
  | Activity | StreamFailure<E> | { readonly type: "message"; readonly message: Message };

type InputPart = Exclude<Data.ContentPart, { readonly ref: string }> & { readonly ref?: never };
type Content = string | readonly [InputPart, ...InputPart[]];
type InputOptions = { readonly metadata?: Data.Metadata; readonly idempotencyKey?: string };
export type MessageInput = InputOptions & { readonly content: Content };
type Automatic = { readonly sessionId?: never; readonly sessionKey?: never };
type Addressed =
  | { readonly sessionId: SessionId; readonly sessionKey?: never }
  | { readonly sessionKey: string; readonly sessionId?: never };
export type InputTarget = Automatic | Addressed;
export type InvokeRequest = InputOptions & { readonly skills?: readonly [string, ...string[]] } & (
  | { readonly content: Content; readonly prompt?: never; readonly arguments?: never }
  | { readonly prompt: string; readonly arguments?: JsonObject; readonly content?: never }
) & (
  | (Automatic & { readonly whenBusy?: never })
  | (Addressed & { readonly whenBusy?: "queue" | "reject" })
);
export type MessageRef = MessageId | (InputTarget & { readonly idempotencyKey: string });
export type StreamOptions = { readonly signal?: AbortSignal };
export type WaitOptions = StreamOptions & { readonly waitMs?: number };
export type InterruptResponse =
  | { readonly action: "approve"; readonly reason?: never; readonly input?: never }
  | { readonly action: "deny"; readonly reason?: string; readonly input?: never }
  | { readonly action: "submit"; readonly input: JsonObject; readonly reason?: never };
export type CreateSessionOptions = SessionSettings & {
  readonly title?: string;
  readonly idempotencyKey?: string;
  readonly forkFrom?: { readonly sessionId: SessionId; readonly entryId?: string };
};
export type SessionChanges = {
  readonly title?: string | null;
  readonly model?: string | null;
  readonly thinkingLevel?: Data.ThinkingLevel | null;
};
type EntriesOptions = { readonly limit?: number } & (
  | { readonly before?: string; readonly after?: never }
  | { readonly after?: string; readonly before?: never }
);

export interface Agent {
  info(): Promise<AgentInfo>;
  models(): Promise<ModelCatalog>;
  usage(): Promise<Usage>;
  invoke(request: InvokeRequest, options?: WaitOptions): Promise<Message>;
  stream(request: InvokeRequest, options?: StreamOptions): AsyncIterable<MessageStreamEvent<SubmissionStreamError>>;

  readonly messages: {
    get(ref: MessageRef, options?: WaitOptions): Promise<Message>;
    events(id: MessageId, options?: StreamOptions): AsyncIterable<MessageStreamEvent<AgentErrorData>>;
    steer(id: MessageId, input: MessageInput): Promise<Message>;
    withdraw(id: MessageId): Promise<void>;
  };

  readonly interrupts: {
    resolve(id: InterruptId, response: InterruptResponse): Promise<void>;
  };

  readonly sessions: {
    create(options?: CreateSessionOptions): Promise<Session>;
    get(id: SessionId): Promise<Session>;
    list(options?: Data.ListOptions): Promise<Data.Page<SessionSummary>>;
    update(id: SessionId, changes: SessionChanges): Promise<Session>;
    delete(id: SessionId): Promise<void>;
    entries(id: SessionId, options?: EntriesOptions): Promise<Data.Page<Data.Entry>>;
    events(id: SessionId, options?: StreamOptions & { after?: string }): AsyncIterable<SessionEvent>;
    cancel(id: SessionId): Promise<{ readonly stopped: readonly MessageId[] }>;
    compact(id: SessionId): Promise<void>;
    attachment(id: SessionId, ref: string): Promise<{ mimeType: string; data: Uint8Array }>;
  };
}
```

- **References:** parse stored strings with `MessageId.parse(value)`, `SessionId.parse(value)` or `InterruptId.parse(value)`. Reject malformed or empty IDs with `invalid_request`. Parsing proves neither existence nor access. A message ID is sufficient for lookup within its instance and [cannot be reassigned](storage.md#references-after-restore).
- **Outcomes:** both bindings validate [status invariants](durability.md#observable-outcomes) before exposing snapshots or events. Include all pending blockers and their actual owner IDs. Use `requires_action` for either or both kinds, with no priority. A tool-only success need not have text. Distinguish absence from an empty string. History IDs are references: a withdrawal may have no input entry, and related messages can share one answer entry. An unrelated queued message never inherits a wait. Refuse a view the caller cannot see in full. A scheduler sleep alone does not establish a human wait. Session detail uses `requires_action` while questions remain, `running` for other outstanding work and `idle` otherwise. A session status cannot substitute for a message outcome.
- **Input requests:** expose the same usable JSON Schema for the response object in snapshots and events. Validate against it before consuming the question. A responder label is not authorization. These shapes cover tool-bound [durable interrupts](harness-contract.md#interaction-capabilities); never fabricate a tool call for a notification or late reply.
- **Usage:** `coverage` describes [reported consumption at the requested scope](operability.md#interpret-usage-and-context). Use `complete` only with evidence covering the full scope, `partial` for known gaps or truncated retention, and `unknown` when coverage cannot be established. Report each known count independently. Include `cost` only when complete for that model or tool, even if other reports are partial. A cost alone is valid. Omit empty reports and unknown fields; preserve confirmed zeros. Session, instance and context usage remain distinct.

**Discovery is optional for callers.** `info()` identifies this lifecycle and describes the program and callable prompts and skills. A prompt and skill may share a name. Include only truthful schemas. Keep tool inventories and composition diagnostics out of discovery. `models()` lists eligible `provider/modelId` choices for this caller; omit an unknown default, never guess the first. A catalog failure must not break unrelated reads.

**Content.** For `invoke`, `stream` and `messages.steer`, accept a string or a nonempty sequence of text and inline image parts. An input image requires a MIME type and valid base64 `data`. Reject `ref` before admission, even alongside bytes or in the original session. To reuse a history image, read it through [authorized attachment access](#control-the-right-work) and supply the bytes inline.

**Invocation.** Supply literal content (even `/review`) or a named prompt with optional JSON object arguments, never both. Skills supplement either form in the requested order. Reject empty lists, missing resources on new work and invalid arguments before acceptance. Compose before admission. Retain the effective input and enough original intent to recognize retries without re-rendering a changed or removed template. Deliver activated instructions to the intended work only; avoid combining incompatible scopes. Instruction delivery does not guarantee model compliance.

```ts
const report = await agent.invoke({ prompt: "review-pr", arguments: { pr: 42 }, skills: ["review"] });
if (report.status === "requires_action") {
  for (const interrupt of report.interrupts) {
    if (interrupt.kind === "approval") {
      await agent.interrupts.resolve(interrupt.id, { action: "deny", reason: "Missing sign-off" });
    }
  }
}
```

## Submit, wait, and reconnect

### Target the original request

| Input selector | New input | Read after a lost receipt |
| --- | --- | --- |
| Neither | Allocate a fresh history | `messages.get({ idempotencyKey })` |
| `sessionId` | Require that session; never create a replacement | `messages.get({ sessionId, idempotencyKey })` |
| `sessionKey` | Bind an external thread on first admission, then continue its history | `messages.get({ sessionKey, idempotencyKey })` |

Follow the [session targeting rules](session-model.md#choosing-a-session). Select at most one target. A thread name is scoped to one authorized lifetime and retires with its session. A standalone job needs no thread name. Addressed input queues by default; `whenBusy: "reject"` refuses contention before admission. Use session operations for settings, not an invocation field.

`invoke` and `stream` use the same [admission rules](execution-model.md#admission-and-steering). Match a key within the authorized instance, stable caller namespace, operation and original target. Within the [retry window](session-model.md#retries-and-identity-reuse), equivalent retries return the original message's current state. Changing material input conflicts. Waiting, streaming or rotating credentials does not change the request. If two selectors address the same session with the same key in that namespace and window, only one selector can win admission. Reject the other with `409 conflict` regardless of order, including concurrent requests. A read with the losing selector never returns the winner's receipt. Independent sessions can use the same key. The SDK generates a fresh key when omitted for each `invoke`, first consumption of `stream`, `messages.steer` and `sessions.create`. Use a stable application key across separate deliveries of one business event. Never probe support with a mutation.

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
| Either call with positive `waitMs` | The same stops as default invocation, or the latest confirmed snapshot at expiry |

Ordinary queuing does not end a default invocation. If A needs a human before B can start, default and positive waits return B as soon as that dependency is confirmed: `status: "queued", reason: "predecessor_wait"`. Never copy A's questions to B.

Accept only nonnegative safe integers in milliseconds. Start the observation budget after admission or lookup. A transport may poll by receipt ID to honor it; never submit again or silently shorten the requested wait. A missing lookup target fails immediately. Aborting participation does not cancel accepted work. Split long timer intervals rather than overflowing platform timers. Observation must not start a scheduler, activate a worker or cause recovery.

## Stream a reply

```ts
for await (const event of agent.stream({ content: "Summarize the release notes." })) {
  if (event.type === "message") console.log(event.message.id, event.message.status);
  if (event.type === "delta" && event.channel === "text") process.stdout.write(event.text);
  if (event.type === "done") console.log(event.message.status, event.message.error);
  if (event.type === "stream_error") console.error(event.error);
}
```

A submission iterable is lazy and single-consumer. Its first `next()` starts **at most one** submission, even without a key. Returning before the first read submits nothing. Reject a second consumer with `invalid_request` before any second send, including concurrent iteration. A separate `stream()` call is a new submission attempt.

The first frame is a `message` receipt. Keep its message and session IDs fixed. Scope activity to this input and its authorized shared work. Do not forward session snapshots, unrelated entries or another message's private details. An interrupt can name a different owner in the same shared work.

End observation at the first of:

- `done` with this message's terminal outcome. A replay of settled work still sends the receipt and `done`; no live deltas are required.
- A `message` whose snapshot has `status: "requires_action"` and the complete pending set, or a queued snapshot with `message.reason: "predecessor_wait"`. Either can be the first frame. Neither is a terminal outcome. A bare queued receipt or an individual interrupt notification does not end observation.
- `stream_error` on an established stream. A premature EOF, an invalid known frame or a mismatched receipt is an observation failure, never a terminal result.

Detach with the signal or iterator return. `messages.events(id)` requires only authorized access to that message. It starts with the current `message`, admits nothing and can remain attached through `requires_action` and predecessor waits. Each observer is independent. A terminal subscription sends `message` then `done`. Handle observation failures as for an established reply stream. Draft deltas can be replaced after interruption; do not concatenate across attempts or assume token replay.

## Follow a session

`sessions.events` observes an authorized session, not a particular message. It does not submit input. Reading one receipt does not grant access to the whole session. Recheck access on every connection, including retries. A session can continue after one message's `done`.

Issue stable, nonempty public entry IDs using only ASCII letters, digits, `_` and `-`, excluding `"start"`. Map native IDs without collisions if necessary. Use the same ID in history, message references, SSE and SDK cursors. It must round-trip unchanged through both query and header. Reject invalid cursors rather than trimming or rewriting them.

1. **Replay entries.** Use `after` or, on HTTP, `Last-Event-ID` as the applied cursor. Accept either alone. If both are present require an exact match. Only when both are absent is there no backlog. Use `"start"` for all retained entries. Any other cursor selects entries strictly after that entry in this instance and session. Reject conflicting or unavailable cursors before opening SSE. Only entry events set the SSE ID. Never resume from a transport's last received ID if the application has not applied it.
2. **Send current state.** Follow replay with a `state` snapshot at the transition to live observation. Include the outstanding waits and queue within scope. A session snapshot does not replace a message lookup.
3. **Continue live.** Deliver subsequent committed entries in history order without a gap or overlap at the transition. Live deltas, progress, decision notifications and `done` are not a replay log. A commit during replay must appear on one side of the transition, or the observer must learn that continuity was lost.

A refusal rejects the first read. On a delivery failure after attachment, report `stream_error` and end that observation. A broken connection can prevent the final frame reaching the client; treat unexpected EOF as interrupted delivery. An explicit abort or iterator return releases only that subscription. See [reconnecting a view](operability.md#reconnect-without-sending-work).

## Control the right work

- **Steer (optional):** `messages.steer(id, input)` returns a distinct message on admission. Match a keyed retry before testing liveness. For new input, check the [target](execution-model.md#admission-and-steering) at admission and incorporation. If the target ends first, cancel the unincorporated steer without an entry. Use literal content, without prompt or skill activation. Never convert it to a follow-up.
- **Withdraw:** optionally withdraw only an unused queued message. Reject after incorporation. A terminal state alone cannot establish prior withdrawal. Keep eligible successors able to progress.
- **Respond:** `interrupts.resolve(id, response)` confirms durable acceptance of one answer, not dispatch or completion. The opaque ID identifies exactly one question, even across multiple questions on one tool. Verify owner, outstanding action, current principal and response schema. An equivalent retry must match subject, action, payload and reason. Reject changed, unknown, premature, canceled or superseded answers without consuming another wait. No caller-supplied responder, separate key or session ID. Independent questions remain answerable. Read the owning message separately if authorized.
- **Create or fork:** `sessions.create` submits no input. The service assigns the ID; callers cannot choose one. A [fork](session-model.md#fork-and-delete) takes the inclusive public history cut (committed head by default) and the source's current explicit execution overrides at creation, then applies the child's overrides. A recognized creation retry returns the same session with its current settings, without recapturing history or reapplying changes.
- **Update:** apply one atomic [patch](runtime-mutability.md#which-settings-apply). Omit to keep, use `null` to clear a title or restore inherited settings. Retrying a message never changes settings.
- **Cancel:** `sessions.cancel(id)` reports the public IDs of active, waiting and queued messages covered by the [committed stop](session-model.md#admission-and-control). Return an empty list if none. This can include work admitted since the last read. Do not simulate “stop this reply” with a session stop. Never repeat an uncertain cancellation automatically.
- **Delete:** refuse unfinished work at the deletion commit, even after a separate cancel. Retire the ID and thread binding. No implicit force, deletion of independent forks or rollback of shared files.
- **History:** return the newest page by default, oldest first within each page. Cursors exclude the boundary entry. Reject unknown, inaccessible or conflicting cursors. Authorize attachment bytes against visible history; a reference is not a workspace path.
- **Compact:** optional. Confirm an effective compaction or a verified no-op, not a queued request. Refuse busy work when necessary. No caller instructions.
- **List:** return summaries only. On detail derive active IDs from actual execution associations, including shared work, distinct from queued messages. List all outstanding human questions when action is required.

A creation key identifies one create request including any fork source and options. A steering key is scoped to its target message. Neither aliases an ordinary input key. Recheck current authorization before matching or disclosing work. Refuse unsupported controls before changing work.

## Errors and commit evidence

| Boundary | SDK | HTTP |
| --- | --- | --- |
| Read failure | Reject with `AgentError` | Non-success Problem Details |
| Write failure, including before a usable submission stream receipt | Reject the call or first read with `AgentError` carrying `WriteErrorData` | Non-success Problem Details with commit evidence when deliverable |
| Accepted work failed | Return a `failed` message with `error` | 200 snapshot or terminal `done` |
| Established observation failed | Yield `stream_error` and end | SSE error if deliverable; the client reports interrupted delivery otherwise |

For writes, `commit` describes **this Agent API operation**, not the business outcome, an earlier attempt or a retry recommendation:

- `not_applied`: confirmed refusal before commit, including local validation failure or an abort known to precede sending.
- `unknown`: the operation may have committed. Use this for a lost or malformed write reply, untrusted intermediary error or abort after possible delivery without stronger evidence.
- `applied`: commitment is confirmed but returning or observing the result failed. A failed poll after a valid admission receipt must preserve that receipt's IDs. The poll itself is a read.

Preserve the supplied or generated key and authorized known IDs. On `invoke` and `stream` write errors, include `target` whenever the original selector is known and valid: `{}` for automatic selection, `{ sessionId }` for explicit continuation or `{ sessionKey }` for an external thread. Omit `target` for other operations or an invalid or unknown selector. Absence never means automatic selection.

For example, after automatic admission followed by an observation failure:

```json
{"type":"about:blank","title":"Service Unavailable","status":503,"code":"unavailable","detail":"Observation interrupted","commit":"applied","target":{},"idempotencyKey":"weekly:42","messageId":"m42","sessionId":"s7"}
```

Read `m42` directly. If only the key and target are known, use `messages.get({ ...target, idempotencyKey })`. Never infer the selector from the top-level `sessionId`: it can identify a session allocated by admission. For steering, `messageId` identifies the steering receipt when known; retain the target separately as `details.targetMessageId`.

A client that loses the reply may know less than the server. Preserve the original target locally. Never infer `not_applied` from a status code alone. Use `unconfirmed` for an uncertain write when there is no more specific cause.

Stored execution errors, pure read errors and their stream errors carry no write commitment. After the first valid submission receipt, the SDK reports a delivery failure with `commit: "applied"`, the receipt IDs, original target and supplied or generated key. Combine local evidence with any server error, including on abort. A raw HTTP caller that omitted a key must not be assigned a fictitious one. Do not let the abort reason replace them.

Do not automatically repeat an uncertain mutation. Apply this rule at every transport layer, including cloud SDKs and proxies. Disable incompatible default retries. Safe reads can use bounded retries. If a write is known not to have committed, retry only as the operation permits. Preserve the authorized caller scope, original target, intent and key across any retry.

## HTTP binding

Use a protected service base URL bound to one agent lifetime, not a reusable alias. Paths below are relative to the selected API base; the major-version prefix is not fixed here. Do not follow redirects or negotiate a weaker version automatically. Authenticate with `Authorization: Bearer <token>` over a protected connection. Never put bearer credentials in a URL. Return `Cache-Control: no-store` on sensitive responses. Use UTF-8 JSON and `Content-Type: application/json` for JSON bodies. Success bodies are the indicated values without a wrapper. `signal` controls local participation and is never serialized.

Describe JSON operations and SSE frames in OpenAPI. Requests use the SDK shapes below. Negotiate JSON by default or `Accept: text/event-stream` for submission streaming, never a `stream` field. Use explicit mutually exclusive schemas for targets and input shapes. Validate SDK and wire examples independently of generated types; generated types alone need not enforce all exclusions or parse SSE.

| SDK | Method and path | Request | Success |
| --- | --- | --- | --- |
| `info()` | `GET /agent` | None | 200 AgentInfo |
| `models()` | `GET /models` | None | 200 ModelCatalog |
| `usage()` | `GET /usage` | None | 200 Usage |
| `invoke` | `POST /invoke` | InvokeRequest fields plus optional `waitMs` | 200 Message |
| `stream` | `POST /invoke` | InvokeRequest, SSE Accept, no `waitMs` | 200 reply SSE |
| `messages.get(id)` | `GET /messages/{id}` | Optional `waitMs` query | 200 Message |
| `messages.get(key)` | `GET /messages` | Required `idempotencyKey`, original selector if any, optional `waitMs` in query | 200 Message, never a list |
| `messages.steer` | `POST /messages/{id}/steer` | MessageInput | 200 steering Message |
| `messages.events` | `GET /messages/{id}/events` | None | 200 message SSE |
| `messages.withdraw` | `POST /messages/{id}/withdraw` | None | 204, no body |
| `interrupts.resolve` | `POST /interrupts/{id}/resolve` | InterruptResponse | 204, no body |
| `sessions.create` | `POST /sessions` | CreateSessionOptions or `{}` | 201 Session with Location; 200 same Session on recognized retry |
| `sessions.get` | `GET /sessions/{id}` | None | 200 Session |
| `sessions.list` | `GET /sessions` | Optional `after`, `limit` query | 200 Page of SessionSummary |
| `sessions.update` | `PATCH /sessions/{id}` | SessionChanges | 200 Session |
| `sessions.delete` | `DELETE /sessions/{id}` | None | 204, no body |
| `sessions.entries` | `GET /sessions/{id}/entries` | Optional `after` or `before`, optional `limit` query | 200 Page of Entry |
| `sessions.events` | `GET /sessions/{id}/events` | Optional `after` query and `Last-Event-ID` header | 200 session SSE |
| `sessions.cancel` | `POST /sessions/{id}/cancel` | None | 200 `{ "stopped": [...] }` |
| `sessions.compact` | `POST /sessions/{id}/compact` | None | 204 after completion, no body |
| `sessions.attachment` | `GET /sessions/{id}/attachments` | Required `ref` query | 200 bytes, Content-Type supplies `mimeType` |

### Encoding and validation

- **Write keys:** use only the JSON `idempotencyKey` field on invocation, steering and session creation. Reject an `Idempotency-Key` header rather than silently losing the intended correlation. Accept 1–256 UTF-16 code units of well-formed Unicode excluding NUL. Do not trim, normalize or replace invalid characters.
- **Queries:** use UTF-8 form encoding, once. A literal plus is `%2B`; a space is `+` or `%20`. Reject invalid percent escapes, invalid UTF-8, duplicate parameters and missing required keys. Never interpolate a free-form key into a path. Keys are correlation data, not secrets; redact them from diagnostics as appropriate.
- **Thread names:** `sessionKey` must be nonblank, 1–200 UTF-16 code units of well-formed Unicode. Reject NUL and lone surrogates before SDK serialization, URL construction or admission. Apply the same checks to decoded JSON and query values. Preserve exact text without trimming, Unicode normalization or replacement of invalid characters.
- **References:** each path ID is one encoded segment. Require nonempty IDs that round-trip through the supported client, router and store; reject dot segments, path separators and control characters before URL construction or allocation. Do not truncate a valid reference. Page limits are integers from 1 to 500. Treat page cursors as opaque within the requested collection. Use unsigned decimal integers for numeric query values.
- **Strict inputs:** validate before applying defaults, dropping unknown fields or sending. Reject duplicate JSON member names, unknown request fields, contradictory selectors, present-but-invalid values, empty part arrays, invalid decision fields, and legacy `session`, `wait` or `whenBusy: "steer"`. Never promote a misspelled target to a fresh history. Apply the same checks to embedded calls and SDK options, including variables and spreads. User metadata and tool input follow their own schemas. Check raw encoding, duplicate fields and numeric fidelity before lossy decoding.

Set `FASTAGENT_URL` to the selected API base without a trailing slash:

```bash
curl --fail-with-body "$FASTAGENT_URL/invoke" \
  -H "Authorization: Bearer $FASTAGENT_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"content":"Prepare the weekly report.","waitMs":0,"idempotencyKey":"weekly:42"}'
```

Check the original automatic scope separately. Pass the raw key to `--data-urlencode` so curl encodes it once:

```bash
curl --fail-with-body --get "$FASTAGENT_URL/messages" \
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
{"type":"about:blank","title":"Conflict","status":409,"detail":"Session has unfinished work","code":"conflict","commit":"not_applied"}
```

Return failures as [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) `application/problem+json` with `code` and applicable write evidence as top-level extensions. Map `detail` to the SDK message.

Validate and authorize before opening SSE. Send `Content-Type: text/event-stream`. Each event has an `event:` name equal to the JSON `data.type`, one complete event object in `data:`, and a blank line terminator. Only session `entry` events set `id:`, equal to the public entry ID. A reply stream is not resumable by SSE ID. A queued reply can end observation with:

```text
event: message
data: {"type":"message","message":{"id":"m42","sessionId":"s7","status":"queued","reason":"predecessor_wait"}}

```

Do not open a submission stream successfully before admission. Loss before the first valid receipt is a write failure with the evidence available to that client. After the receipt, use [reply stream rules](#stream-a-reply). For session streams use the [applied cursor](#follow-a-session); a session `done` never closes the subscription.

### Compatibility

Use a controlled SSE reader with bounded buffering. Test proxy buffering and slow observers. Preserve the last applied entry across reconnect. Do not auto-resubmit. Optional adapters preserve semantics or refuse: A2A cannot widen task cancellation to the session or report incomplete work as completed; AG-UI validates the complete resume set before applying decisions. UI-specific end markers and MCP prompt lookup are not Agent API frames or durable admission.

Allow additive response fields that carry no required semantics. Preserve unknown error codes. Skip only explicitly informational extensions. Reject unknown statuses, invalid known events and any unsupported semantics needed to establish identity, authorization, commitment or termination. A malformed success cannot prove non-delivery.

## CLI

Use the Agent API's operations and [non-activating reads](operability.md#inspect-work-without-activating-it). Distinguish [static package information](requirements.md#validation-and-failure) from a service's `info()`.

| Command | What it observes |
| --- | --- |
| `fastagent message get <message-id>` | `messages.get(id)`. Return a snapshot by default or honor `--wait-ms`. |
| `fastagent message get --idempotency-key <key>` | Ordinary input by [original target](#target-the-original-request). Repeat the original `--session-id` or `--session-key`. Omit both for automatic selection. Same wait rules. Never combine a message ID with a key or selector. |
| `fastagent message events <message-id>` | `messages.events(id)` from the current snapshot. Detaching does not cancel. [Entry replay](#follow-a-session) belongs to session observation. |
| `fastagent usage` | `usage()` for the authorized instance, including [coverage and known costs](operability.md#interpret-usage-and-context). |

Use `fastagent invoke --last` only as a shortcut for a new request to the most recently active session the caller can access. Reject combinations with `--session-id`, `--session-key` or an explicit `--idempotency-key` as invalid arguments. Refuse before submission if no unique latest session can be established. Resolve once to a `sessionId`; retain it and the generated key in any subsequent write error. Recover with the [original target](#target-the-original-request), never with `--last`. Running the shortcut again requests new work.

Preserve stdin verbatim. Use `--session-id`, `--session-key`, `--idempotency-key`, `--wait-ms`, `--stream`, `--json`, `--prompt`, `--args-json` and repeatable `--skill` for the corresponding fields. Never use an authentication key as the request key. Write results to stdout (one JSON value per stream line), diagnostics to stderr. Exit 0 for success or an explicit nonterminal receipt, 1 for failed, incomplete, canceled, refused or uncertain work, 2 for invalid arguments. Never wait at a terminal for a human decision.

## Acceptance cases

Run the same caller against embedded and authenticated HTTP bindings, then check raw HTTP and the generated OpenAPI contract. Apply the [capability rules](harness-contract.md#capability-requirements). Use deterministic model input, durable records and independent action logs, not final status alone.

1. Complete the [first call](#first-call), including a tool-only answer. Continue by ID. Race first use of a named thread. Reject unknown IDs, dual selectors and misspelled fields, including nonliteral SDK inputs, without creating work. Retire the thread and refuse delayed delivery.
2. Queue B before and after A parks. Distinguish ordinary queueing, predecessor wait, own wait and terminal completion. Stop even a positive wait at a confirmed human blocker; test expiry separately. Abort without cancellation. Verify single-consumer streams, including return before first read and concurrent iteration.
3. Drop the request before delivery and separately lose the reply after commit. Replace the worker. Read each original scope with same-key decoys, then retry through the other submission method. Verify one admission and action. Race a thread name and its bound session ID with one key in both orders. Verify one winner and one conflict. Test expiry, deletion and delayed delivery after a miss. Round-trip dot segments, spaces, plus, percent, Unicode and maximum-length keys and names. Reject malformed or duplicate encodings, NUL and lone surrogates before submission. Distinguish a literal `U+FFFD` from invalid input.
4. Disconnect before and after a receipt. Reject a nonterminal `done`, changed ID, mismatched SSE name and missing end marker. Verify no session leakage. Replay from the last applied cursor, then state and live, with concurrent commits. Compare a header alone, query alone and both equal. With native IDs containing spaces, Unicode and `"start"`, verify distinct safe public IDs survive replacement and resume exactly. Reject conflicting or malformed cursors. Keep a second observer independent. Interrupt both submission and read streams after a receipt; only the former reports an applied write.
5. Race steering against completion and a queued successor. Check incorporation or cancellation, never retargeting. Race a settings change with preparation, retry a fork after the source changes and admit new work between cancel and delete. Check the actual committed history and overrides.
6. Exercise [shared waits](durability.md#claim-to-test-matrix) and mixed approval/input. Reject the wrong owner, unauthorized or partial view, invalid answer and changed retry. Resolve one question across replacement. Verify the remaining set, schema, same owning receipt and no duplicate dispatch.
7. Kill immediately after a session stop. Check public IDs, unrelated work, late decisions and later admissions. Drop mutation replies and fail a poll after admission. Recover each original selector from the serialized write error alone, even with a resolved session ID. Verify commit evidence, no implicit repeats, challenge headers, guarded writes and no mixed-major downgrade. Check that unknown or partial prices never appear as complete totals.
8. Change or remove a named prompt after admission. Retry with reordered argument keys, then changed arguments and reversed skill order. Only the first retry matches. Verify literal slash text and isolation from unrelated work.
9. Attach two message-only observers through a decision. Detach one, settle the work and reattach. Check terminal framing, zero submissions and no activation by reads. Withdraw an unused successor, then attempt withdrawal after incorporation.
10. Verify lightweight lists and shared active IDs, independent discovery during a catalog failure, and effective compaction before success. Refuse stale attachment references. Check CLI stdout and exit status, JSON key transport, conflicting cursors, redirects and malformed Problem Details.
11. Lose an invocation reply. Use `message get` with the original key and selector, then the returned ID. Reject mixed selectors and refuse a wrong scope. Reattach `message events` through a human wait, detach and check `usage`. Compare JSON output with the SDK, including coverage. No new input, cancellation or usage from observation.
12. Read a visible image via `sessions.attachment` and send its bytes inline to a fresh session. Verify identical bytes. Reject inaccessible reads, malformed base64, reference-only and mixed data/reference parts across both submission methods and steering, including nonliteral inputs. No admission on invalid input.
13. Resolve `invoke --last` to A, lose the reply and make B latest. Recover A using the error's session ID and generated key. Verify one admission in A and none in B. Refuse missing or ambiguous latest sessions. Reject `--last` with a selector, an explicit request key or `message get` before sending any request.
