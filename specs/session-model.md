---
title: Agent session model
status: proposed
---

# Agent session model

> **Proposed contract.** See the [released Agent API](../docs/agent-api.md) for current behavior. See the [Agent API proposal](agent-api.md#submit-wait-and-reconnect) for caller operations.

A **session** groups messages that share a conversation history and a scope for control within one agent instance. Reuse a session when the next message should continue the same thread. Start a fresh one when it needs independent history, steering, or cancellation.

A session can be empty, contain a single scheduled request, or span many [executions](execution-model.md). No participant has to be human. Closing a connection, replacing a worker, or finishing an execution does not end the session.

## Choosing a session

`sessionId` identifies an existing conversation history. `sessionKey` binds an external thread without letting a caller allocate a session ID.

| Caller intent | Operation | Contract |
| --- | --- | --- |
| Start fresh | Omit both selectors | Allocate a session for new input. Return its ID with the message. A retry is not new input. |
| Continue | Pass `sessionId` | Require that session. Never substitute the latest history or create a replacement. |
| Follow an external thread | Pass `sessionKey` | Bind the name to one session on the first authorized admission. Subsequent inputs use that session. |
| Configure a session or fork before sending | Call `sessions.create(options)` | Allocate a new ID. Never accept a caller-selected ID or submit work. |

```ts
const ticket = await agent.sessions.create({
  title: "Ticket 42",
  idempotencyKey: "provision:ticket:42",
  model: "company/reasoning",
});
const reply = await agent.invoke({ sessionId: ticket.id, content: "Check the shipment." });
```

Retry a lost creation response with the same creation key and options. Within the [retry window](#retries-and-identity-reuse), the same creation key returns the original session without reapplying settings. Conflicting options must be refused. Use a separate key for each new message.

An external thread name identifies one lifetime within the instance and its authorized caller namespace. Distinct events in the same chat thread use the same `sessionKey` and different event keys. Redelivery of one event reuses its key. A standalone job needs no thread name. Concurrent first inputs for one thread must agree on a single [binding](storage.md#first-invocation-without-a-session-id).

Use a thread key only if it identifies one history for its lifetime. If a source reuses names, the application must distinguish generations. A title is display text. Changing it cannot redirect a request. Neither an ID nor a request key grants access.

In the [X Growth Agent](reference-agent.md#one-cycle-across-three-workers), publication and measurement share an instance so they can reuse files. Measurement uses a fresh session so it reads the saved evidence without inheriting the research conversation. Another measurement request could continue that session. The scheduler does not determine the boundary.

## What carries forward

| Scope | What belongs there |
| --- | --- |
| Instance | Agent identity, program selection, access to shared resources, and any shared workspace |
| Session | Ordered committed entries, live settings, session usage, and which messages are pending or active together |
| Message | Submission identity, status, and outcome, even when a steering message shares an answer |
| Execution | Inputs taken together, confirmed progress, decisions, consumed steps, and evidence needed to resume |
| Harness | How to select, summarize, and assemble context for the next model call |

A new session does not inherit another session's history by default. A harness may use only part of the history, and an application may supply additional context. Compaction must not erase pending work or make a prior action eligible for replay. The [conversation contract](durability.md#durable-conversation) governs replay, cursor validity, and live-only updates.

Session access controls do not isolate shared files, credentials, or external accounts. The host must authorize the selected instance and session before reading or changing them. Use separate resource and access boundaries for mutually untrusted users.

## When settings change

`sessions.update` accepts only `title`, `model` and `thinkingLevel`. Store explicit intent even when it matches the current default; omission preserves an override and `null` clears it. Change titles without affecting execution. Change execution settings while idle or at a [verified safe boundary](runtime-mutability.md#which-settings-apply); otherwise refuse the whole patch. The program and trusted host own instructions, tool selection and budgets.

## Admission and control

The session gives `whenBusy` a target. A follow-up waits behind work in that thread. A [steering message](execution-model.md#admission-and-steering) targets work that is still processing the specified message in that thread. A normal message cannot resolve a pending interrupt. Match each response to the authorized session and outstanding request.

`agent.sessions.cancel(id)` stops the session's active, waiting, and queued work at the cancellation commit. Return the affected message IDs. A racing submission is either included or admitted afterward. The session remains usable. A second cancel targets the work present at that later commit. Never automatically retry an unconfirmed session cancellation. Cancellation cannot revoke an external effect, cancel another session, or prevent a future scheduler delivery.

An unrelated follow-up queued behind a decision stays `queued`. See [when the caller stops waiting](agent-api.md#submit-wait-and-reconnect). A decision in one session does not put another session into a waiting status. This does not promise parallel execution or dedicated resources. A session's [current activity](domain-model.md#observable-state) is independent of its past outcomes and of worker availability.

## Retries and identity reuse

Scope a request key to the instance, the stable caller namespace authorized by the host, the operation and the original target. Credential rotation alone does not change that namespace. Check current access on every read and retry.

- **Ordinary input:** `invoke` and `stream` share a scope. Preserve the original selector: neither selector, one `sessionKey`, or one `sessionId`. Within the retry window and caller namespace, a key can identify only one ordinary input in a given session. If a different selector resolves to that same session with the same key, refuse the write as a conflict in either order, even for identical content. Independent sessions can use the same key. Resolve any [CLI shortcut](agent-api.md#cli) before submission. Its resulting `sessionId` is the original selector; never resolve the shortcut again for a retry.
- **Other operations:** session creation has its own scope. A steer targets its original message. The [interrupt ID](harness-contract.md#matching-a-response) itself identifies the decision; no separate key.
- **Equivalence:** refuse a changed request under the same scoped key. For ordinary input, compare validated content in order (including inline image bytes and MIME type), metadata by field and effective busy policy. A string and a single equivalent text part match. Compare the original request before applying current settings or expanding prompts. For named input, compare prompt name, JSON arguments by value (object member order is irrelevant) and ordered skill selection. Retain the composed input and sufficient original intent; on a match never re-expand a prompt or require a removed template. Observation options, transport and subsequent changes to the program do not change the request.

To check admission without submitting, read by message ID or by the ordinary input key with its original selector. A key alone addresses only a request sent without either selector. Never search other scopes or fall back to a different target. A miss cannot rule out a request still in transit.

The deployment must state how long it can recognize a retry, including the lookup for a first invocation. Within that scope and window:

- A retry finds the original message without reapplying settings or restarting work. A later settings update must survive a retry of an older invocation.
- Retrying a request for a deleted session must not create or enter a replacement. Refuse if the original is no longer available.
- A lookup failure is not evidence of first use or deletion. Never replace inaccessible state.

Outside that window, reconcile by saved IDs or application records before resubmitting work with external effects. Expiry of a lookup does not cancel a message or delete its history. The [application](architecture.md#external-actions) decides whether a new submission is appropriate.

Today, `invoke` can reapply old session settings on a duplicate request and can run a keyed request again after deletion, even when the original invocation supplied no conversation name. Preventing these outcomes is a target, not a released guarantee.

## Fork and delete

A **fork** creates an independent session. At creation, take the committed history through the specified public entry, inclusive, or through the committed head if omitted. Refuse an unknown cut. In the same operation, copy the source's **current explicit execution overrides**, then apply the child's overrides. A historical cut selects history, not historical settings. A recognized creation retry returns the same fork without capturing a later head or reapplying settings.

Do not inherit the title, queue, active execution, pending decisions, consumed steps, usage or authority. Inherited entries are not new submissions. A fork does not rewind shared files or follow later source changes. Do not replay tools or record context repair placeholders as actual results.

**Deletion** must fail if the session has unfinished work at the deletion commit. To stop work first, explicitly call [cancel](#admission-and-control), then delete. An input admitted in between can prevent deletion. Never implicitly cancel or force deletion.

Retire the session ID and any external thread binding. Reject reuse even after request keys expire or a [backup is restored](storage.md#references-after-restore). Late decisions and writes cannot revive the session. A backend that cannot enforce retirement must refuse the affected operation. Deletion leaves the agent, shared files and cumulative instance usage and independent forks intact. It does not promise physical erasure or external rollback.

## Acceptance cases

Apply the [capability rules](harness-contract.md#capability-requirements) with equivalent embedded and HTTP callers. Inspect IDs, entries, settings, and an independent tool log.

1. Send two independent jobs without selectors. Verify distinct sessions. Retry the first with its original key after reopening. Recover the original submission without another tool call. Refuse changed content and a switch to its generated session ID with that key. For an existing thread, submit the same key by name and by session ID in both orders and concurrently. Expect one admission, one conflict and one tool call. Only the winning selector finds the receipt by key. Repeat in independent sessions and verify both inputs run.
2. Reject a caller-supplied session ID. Race retries of the same creation; verify one ID and a conflict on changed options. Rename the title and reopen. Verify isolation from another instance using the same ID.
3. Pause A for input and queue a follow-up. Submit to B. Cancel A and verify both stopped IDs, no change to B, and successful subsequent work in A. Do not require B to run concurrently.
4. Fork a waiting session at an earlier entry after changing its settings. Verify the exact prefix, current explicit overrides and child changes. Advance the source and retry the same creation. Verify the original fork and no inherited pending work, authority or usage. The fork cannot claim the source message or resolve its interrupt. Shared files remain current.
5. Create with an explicit model equal to the default, then change the default. Verify only inherited choices follow. Clear the override and retry both creation and input. Verify no restored override, duplicated input or reset budget.
6. Race two first inputs to one external thread. Verify a single history. Refuse deletion while work remains, including new work racing deletion after a stop. Once deleted, reject late delivery, old IDs and retries. Expire the key and verify that neither the ID nor the thread name can be rebound. An old cancel cannot affect a new generation.
7. Compact a long history, disconnect, and reopen. Verify ordered recovery from a retained cursor, explicit refusal of an invalid cursor, and no tool dispatch from reading history.
