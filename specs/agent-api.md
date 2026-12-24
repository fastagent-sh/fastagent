---
title: Agent API
status: proposed
---

# Agent API

> **Design proposal, not the released SDK.** The [current API](../docs/agent-api.md) has different signatures and defaults. Adoption requires separate SDK and HTTP contract review.

Send a message, inspect its outcome, and continue the session if needed. A [message](domain-model.md#task-message-and-execution) tracks one accepted input, even if the harness answers several inputs together. An entry records what happened in the history. Callers do not need a run, execution, or submission handle.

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

Use `agent.invoke()` with `content` for text and multimodal input. It returns a message snapshot. Check [status](domain-model.md#observable-state), not the presence of text: a tool can finish successfully without an answer. Omit `sessionId` for a fresh history. Pass the returned ID to continue exactly that session.

## Shared TypeScript interface

This is the proposed interaction surface of an embedded or remote handle. The type imports reuse [existing data shapes](../packages/client/src/agent-api.ts) and refine known message outcomes. They do not describe the released method signatures. Reusing `PendingInterrupt` does not require a [versioned approval policy](architecture.md#optional-approval-interface). [Creating, opening, serving, and closing](instance-opening.md#four-operations) are separate host responsibilities.

```ts
import type {
  AgentInfo, CompactOptions, CreateSessionOptions, EntriesOptions, Entry,
  InterruptId, InterruptResolution, ListOptions, Message as Snapshot, MessageId,
  Page, PendingInterrupt as InterruptData, SendRequest, Session as SessionData, SessionChanges,
  SessionEvent as EventData, SessionId, Usage,
} from "@fastagent-sh/client";

type Common = Omit<Snapshot, "status" | "answer" | "error" | "interrupts">;
type Approval = Extract<InterruptData, { kind: "approval" }>;
type InputData = Extract<InterruptData, { kind: "input" }>;
type InputRequest = InputData & { readonly inputSchema: NonNullable<InputData["inputSchema"]> };
type PendingInterrupt = Approval | InputRequest;
type Terminal = Common & { readonly interrupts?: never } & (
  | { readonly status: "completed" | "incomplete"; readonly answer?: NonNullable<Snapshot["answer"]>; readonly error?: never }
  | { readonly status: "canceled"; readonly answer?: never; readonly error?: never }
  | { readonly status: "failed"; readonly answer?: never; readonly error: NonNullable<Snapshot["error"]> }
);
type Pending = Common & { readonly answer?: never; readonly error?: never } & (
  | { readonly status: "queued" | "running"; readonly interrupts?: never }
  | { readonly status: "input_required"; readonly interrupts: readonly [InputRequest, ...InputRequest[]] }
  | { readonly status: "awaiting_approval"; readonly interrupts: readonly [Approval, ...PendingInterrupt[]] }
);
type Message = Terminal | Pending;
type Session = Omit<SessionData, "interrupts"> & { readonly interrupts?: readonly PendingInterrupt[] };
type SessionEvent =
  | Exclude<EventData, { type: "done" | "state" | "interrupt_requested" }>
  | { readonly type: "state"; readonly session: Session }
  | { readonly type: "interrupt_requested"; readonly interrupt: PendingInterrupt }
  | { readonly type: "done"; readonly message: Terminal };
type MessageStreamEvent = SessionEvent | { type: "message"; message: Message };

type Part = Exclude<SendRequest["content"], string>[number];
type Input = Pick<SendRequest, "idempotencyKey" | "metadata"> & {
  readonly content: string | readonly [Part, ...Part[]];
};
type Request = Input & (
  | { readonly sessionId?: never; readonly whenBusy?: never }
  | { readonly sessionId: SessionId; readonly whenBusy?: "queue" | "reject" }
);
type Observe = { readonly signal?: AbortSignal };
type Wait = Observe & { readonly waitMs?: number };
type Decision = InterruptResolution & {
  readonly interruptId: InterruptId;
  readonly idempotencyKey?: string;
  readonly responder?: string;
};
type CreateSession = Omit<CreateSessionOptions, "forkFrom"> & {
  readonly forkFrom?: { readonly sessionId: SessionId; readonly entryId?: string };
  readonly id?: string;
  readonly idempotencyKey?: string;
};

export interface Agent {
  info(): Promise<AgentInfo>;
  usage(): Promise<Usage>;
  invoke(request: Request, options?: Wait): Promise<Message>;
  stream(request: Request, options?: Observe): AsyncIterable<MessageStreamEvent>;

  readonly messages: {
    get(id: MessageId, options?: Wait): Promise<Message>;
    get(key: { sessionId: SessionId; idempotencyKey: string }, options?: Wait): Promise<Message>;
    steer(id: MessageId, input: Input): Promise<Message>;
    resolve(id: MessageId, decision: Decision): Promise<Message>;
  };

  readonly sessions: {
    create(options?: CreateSession): Promise<Session>;
    get(id: SessionId): Promise<Session>;
    list(options?: ListOptions): Promise<Page<Session>>;
    update(id: SessionId, changes: SessionChanges): Promise<Session>;
    delete(id: SessionId): Promise<void>;
    entries(id: SessionId, options?: EntriesOptions): Promise<Page<Entry>>;
    events(id: SessionId, options?: Observe & { after?: string }): AsyncIterable<SessionEvent>;
    cancel(id: SessionId): Promise<{ readonly stopped: readonly MessageId[] }>;
    compact(id: SessionId, options?: CompactOptions): Promise<void>;
    attachment(id: SessionId, ref: string): Promise<{ mimeType: string; data: Uint8Array }>;
  };
}
```

- **Input:** `content` accepts text or a nonempty array of text/image parts. A tuple rules out empty array literals; branded IDs distinguish references such as a fork source. Both bindings must still validate external data before admission, including array length, IDs and unknown fields. Ignoring an obsolete selector could start the wrong conversation.
- **Structured input:** expose the same JSON Schema for the response object in message and session snapshots and events. Check that the schema is usable before publishing the request and validate submitted values against it. TypeScript alone cannot establish either fact.
- **Identity:** a message ID is unique within the instance, never reassigned [even after restore](storage.md#references-after-restore), and sufficient for lookup. The key-based overload looks up ordinary input sent to an explicit session. Use the message ID for steering receipts.
- **Usage:** `usage()` and session snapshots report [recorded usage at different scopes](operability.md#interpret-usage-and-context). Reading one message does not grant access to the instance totals.
- **Access:** the SDK should let hosts parse saved strings without casts (candidate: `MessageId.parse(savedId)`, likewise for session and interrupt IDs). Reject malformed or empty IDs. Parsing does not prove ownership. Verify authorization for every operation, including retries.
- **Outcomes:** both bindings must validate the [status invariants](durability.md#observable-outcomes) before exposing a snapshot or event. If approvals and input requests coexist, put an approval first and include the entire blocking set. This ordering conveys no dispatch priority. Reject contradictory fields, unknown statuses and nonterminal `done` events.
- **Settings:** use `sessions.create` for initial settings and `sessions.update` for [live changes](session-model.md#when-settings-change) to active and future work. Retrying input must not mutate configuration. See [session creation and conflicts](session-model.md#choosing-a-session).

## Submit, wait, and reconnect

`invoke` and `stream` use the same [admission rules](execution-model.md#admission-and-steering). The only difference is how the caller observes progress. Use `messages.get` to read work without sending input.

| Call | When it returns |
| --- | --- |
| `invoke(request)` | At a terminal outcome, a required decision for this message, or a confirmed predecessor wait that prevents this message from starting |
| `invoke(request, { waitMs: 0 })` | As soon as acceptance is confirmed, even if the message is still queued |
| `messages.get(id)` or `get(id, { waitMs: 0 })` | Immediately with the current snapshot |
| Either call with positive `waitMs` | At this message's terminal outcome, its own required decision, or the requested wait limit |

If A needs a decision and B must wait behind it in the same session, default `invoke(B)` returns B's `queued` receipt as soon as that dependency is confirmed, including when A parks after B was accepted. Ordinary contention alone does not end the wait. Never attach A's interrupts to B. Authorized callers can inspect the session and follow B by ID. A positive `waitMs` explicitly requests bounded observation of B across a predecessor's wait.

`waitMs` bounds observation after admission or lookup, not the whole network call. Accept only nonnegative safe integers. At the limit, return the latest confirmed message, not a timeout failure. Do not silently shorten a caller's wait to a transport's polling interval. The SDK may continue observing by ID across transport polls. Submit only once. Return the observed message's own pending requests without waiting for a human response.

```ts
const request = { content: "Prepare the weekly report.", idempotencyKey: "weekly:42" };
const receipt = await agent.invoke(request, { waitMs: 0 });
const messageId = receipt.id;

// On another worker, using a handle to the same instance and the saved ID:
const current = await agent.messages.get(messageId, { waitMs: 5_000 });
console.log(current.status, current.sessionId);
```

Save the request key before sending and the message ID once known. Switching between `invoke` and `stream` or changing the wait does not change the input. Use the [operation and confirmed progress](operability.md#diagnose-a-failure), not an error code or retry hint alone, to select the next action. This contract does not select new error fields.

| Observation | Safe next step |
| --- | --- |
| Confirmed refusal before admission | This attempt admitted no new input. Correct the request or address the reported blocker. |
| Check whether a request was accepted | Use an authorized read. If the caller omitted `sessionId` and lost the first receipt, the key alone is insufficient for `messages.get`. Without authoritative evidence, report acceptance as unknown. Do not submit input to check. |
| Still want the work accepted | Within the [retry window](session-model.md#retries-and-identity-reuse), repeat the identical request with its original target and key. This can admit work for the first time. Without a reliable match, reconcile before resending. |
| Caller aborts or observation fails | Keep any known receipt and key. Look up the original message if identified, even when the error is `unconfirmed`. Otherwise treat a submission that could have reached the worker as uncertain. |
| Accepted message reports `failed` | Inspect its error and any interrupted calls. A retry with the same key retrieves the failure; it does not restart work. |

## Stream a reply

```ts
for await (const event of agent.stream({ content: "Summarize the release notes." })) {
  if (event.type === "message") console.log(event.message.id, event.message.interrupts);
  if (event.type === "delta" && event.channel === "text") process.stdout.write(event.text);
  if (event.type === "interrupt_requested") console.log(event.interrupt.summary);
  if (event.type === "done") console.log(event.message.status, event.message.error);
  if (event.type === "stream_error") console.error(event.error);
}
```

The first event after admission identifies the message. Follow only authorized activity for this input, including a shared answer. Sharing event types with `sessions.events` does not grant session access. Omit unrelated entries, drafts, queue details, usage and metadata. If a required [waiting snapshot](durability.md#observable-outcomes) cannot be shared in full, refuse the read or end an established stream with `stream_error` without disclosing protected details.

The [released message stream](../docs/agent-api.md#streaming-and-reconnection) can stay open across a decision. This proposal changes that behavior: `stream` ends observation with one of:

- `done` with the terminal outcome, including on a retry of settled work. Live deltas need not replay.
- A `message` snapshot with the full pending set, or a `queued` snapshot when a predecessor blocks this input [as above](#submit-wait-and-reconnect). Neither settles the message. An ordinary queue acknowledgment or a single `interrupt_requested` event is insufficient.
- `stream_error` for delivery failure on an established stream.

Disconnecting does not cancel. Reconnect with `messages.get(id)` for status or `sessions.events(sessionId, { after })` for [committed session history](durability.md#durable-conversation). Never resubmit just to observe.

## Follow a session

`sessions.events` observes an authorized session, not a particular message. It does not submit input. Reading one receipt does not grant access to the whole session. Authorize every attachment, including retries. A session can continue after one message's `done`.

1. **Replay entries.** Omit `after` for no backlog, use `"start"` for all retained entries, or pass the last applied public entry ID for the strictly later entries. The cursor belongs to the selected instance and session. Reject an unavailable cursor before opening the stream. Only entry events set the SSE ID. HTTP `Last-Event-ID` takes precedence over `after`. The client may have received an entry it has not yet applied. When reconnecting from a saved cursor, omit the header or set it to that same cursor.
2. **Send current state.** Follow replay with a `state` snapshot at the transition to live observation. Include the outstanding waits and queue within scope. A session snapshot does not replace a message lookup.
3. **Continue live.** Deliver subsequent committed entries in history order without a gap or overlap at the transition. Live deltas, progress, decision notifications and `done` are not a replay log. A commit during replay must appear on one side of the transition, or the observer must learn that continuity was lost.

A refusal rejects the first read. On a delivery failure after attachment, report `stream_error` and end that observation. A broken connection can prevent the final frame reaching the client; treat unexpected EOF as interrupted delivery. An explicit abort or iterator return releases only that subscription. See [reconnecting a view](operability.md#reconnect-without-sending-work).

## Control the right work

- **Follow up:** `invoke` with an existing session queues by default. `whenBusy: "reject"` refuses a busy session without accepting input.
- **Redirect:** `messages.steer(id, input)` returns a distinct message on acceptance. The [targeting rule](execution-model.md#admission-and-steering) prevents a late instruction from becoming someone else's follow-up.
- **Respond:** `messages.resolve(id, decision)` targets the owning message and a specific interrupt. A [confirmed response](harness-contract.md#matching-a-response) returns the owning message, which may still be waiting on other questions. It does not promise execution or success. Retry with the same key and unchanged decision. Use `messages.get` to follow subsequent work. A responder label is not proof of authorization.
- **Stop the session:** `sessions.cancel(id)` returns the IDs covered by the [committed stop](session-model.md#admission-and-control). It can include work admitted since the caller last looked. Do not use it for [withdrawal or stopping just one answer](operability.md#intervene-in-the-intended-work). This candidate API exposes neither narrower operation.

## Acceptance cases

Apply the [capability rules](harness-contract.md#capability-requirements) with the same caller against embedded and HTTP handles. Use a deterministic harness and an independent tool log.

1. Complete the [first call](#first-call), including a successful tool-only answer. Continue the returned session and verify the updated file. An unknown explicit session ID must fail without creating a session.
2. Hold progress past the wait limit. Read the same nonterminal message, then release the work. Aborting a wait must not cancel it. An interrupt returns without waiting for a decision. Queue B before and after A parks. Default invocation and streaming return B queued without exposing A. Verify a bounded wait expires queued or observes B after A resumes. No new submission is needed.
3. Lose the first response, retry with the same key through the other observation method, then reopen. The original ID retrieves the result without a duplicate tool dispatch.
4. Disconnect mid-stream. Recover committed entries and status. A stream delivery error must not turn into a failed message or expose another message's deltas.
5. Race a steer against completion and a queued follow-up. Confirm incorporation in the intended work or explicit non-delivery. Never apply it to the follow-up.
6. Exercise [shared waits](durability.md#claim-to-test-matrix) with two pending approvals. Reject a decision for the wrong owner and an unauthorized lookup by ID. Repeat an accepted decision after replacement without a second dispatch. Reject a changed answer under the same key. Mix approval and input requests, resolve the last approval and verify `input_required` with only the remaining inputs. Reject a missing input schema, empty waits, success with errors or interrupts, pending answers and nonterminal `done`.
7. Cancel active and queued messages together. Verify affected IDs and unchanged results in another session. Reopen and reject late decisions for canceled work.
