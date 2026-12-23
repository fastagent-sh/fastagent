---
title: Agent session model
status: proposed
---

# Agent session model

> **Proposed contract.** See the [released Agent API](../docs/agent-api.md) for current behavior. Changes to retry and deletion semantics require separate review.

A **session** groups messages that share a conversation history and a scope for control within one agent instance. Reuse a session when the next message should continue the same thread. Start a fresh one when it needs independent history, steering, or cancellation.

A session can be empty, contain a single scheduled request, or span many [executions](execution-model.md). No participant has to be human. Closing a connection, replacing a worker, or finishing an execution does not end the session.

## Choosing a session

The [proposed API](agent-api.md#shared-typescript-interface) has one session identifier. A conversation is the exchange recorded there. The caller does not have to predict whether a one-off request will need a follow-up.

| Caller intent | Operation | Contract |
| --- | --- | --- |
| Start fresh | Omit `sessionId` on `invoke` or `stream` | Allocate a session for new input. Return its ID with the message. A retry is not new input. |
| Continue | Pass `sessionId` | Require that session. Never substitute the latest history or create a replacement. |
| Configure or identify a session before sending | Call `sessions.create(options)` | Generate an ID by default or accept an application-provided ID at creation only. Submit no work. |

```ts
const ticket = await agent.sessions.create({
  id: "ticket:42",
  idempotencyKey: "provision:ticket:42",
  maxSteps: 10,
});
const reply = await agent.invoke({ sessionId: ticket.id, content: "Check the shipment." });
```

Creation is strict. Concurrent independent creates for the same ID cannot both succeed. The loser gets a conflict, not access to the winner. Retry a lost creation response with the same creation key and options. Within the [retry window](#retries-and-identity-reuse), the same creation key returns the original session without reapplying settings. Conflicting options must be refused. Use a separate key for each new message.

Use an application ID only if it identifies one history for its lifetime. Map reusable business names to distinct IDs in the application. A title is display text. Changing it cannot redirect a request. Neither an ID nor a request key grants access.

In the [X Growth Agent](reference-agent.md#one-cycle-across-three-workers), publication and measurement share an instance so they can reuse files. Measurement uses a fresh session so it reads the saved evidence without inheriting the research conversation. Another measurement request could continue that session. The scheduler does not determine the boundary.

## What carries forward

| Scope | What belongs there |
| --- | --- |
| Instance | Agent identity, definition selection, access to shared resources, and any shared workspace |
| Session | Ordered committed entries, live settings, session usage, and which messages are pending or active together |
| Message | Submission identity, status, and outcome, even when a steering message shares an answer |
| Execution | Inputs taken together, confirmed progress, decisions, consumed steps, and evidence needed to resume |
| Harness | How to select, summarize, and assemble context for the next model call |

A new session does not inherit another session's history by default. A harness may use only part of the history, and an application may supply additional context. Compaction must not erase pending work or make a prior action eligible for replay. The [conversation contract](durability.md#durable-conversation) governs replay, cursor validity, and live-only updates.

Session access controls do not isolate shared files, credentials, or external accounts. The host must authorize the selected instance and session before reading or changing them. Use separate resource and access boundaries for mutually untrusted users.

## When settings change

`sessions.update` affects this session's active and future work at [field-specific boundaries](runtime-mutability.md#which-settings-apply). If A waits for approval and B is queued, switching models changes A's next unprepared request and B's subsequent requests. The pending decision still belongs to A. Changing `maxSteps` adjusts A's limit without restoring spent steps. When B starts a new execution, its count starts at zero.

## Admission and control

The session gives `whenBusy` a target. A follow-up waits behind work in that thread. A [steering message](execution-model.md#admission-and-steering) targets work that is still processing the specified message in that thread. A normal message cannot resolve a pending interrupt. Match each response to the authorized session and outstanding request.

`agent.sessions.cancel(id)` stops the session's active, waiting, and queued work at the cancellation commit. Return the affected message IDs. A racing submission is either included or admitted afterward. The session remains usable. A second cancel targets the work present at that later commit. Never automatically retry an unconfirmed session cancellation. Cancellation cannot revoke an external effect, cancel another session, or prevent a future scheduler delivery.

An unrelated follow-up queued behind a decision stays `queued`. See [when the caller stops waiting](agent-api.md#submit-wait-and-reconnect). A decision in one session does not put another session into a waiting status. This does not promise parallel execution or dedicated resources. A session's [current activity](domain-model.md#observable-state) is independent of its past outcomes and of worker availability.

## Retries and identity reuse

An idempotency key identifies a request within its instance, operation, and target. Creating a session, sending input, steering a message, and resolving an interrupt are distinct operations. Both input methods share one key scope. The same key in two independent sessions does not link their work. If the caller omitted the session ID, retry with it still omitted. [First-invocation lookup](storage.md#first-invocation-without-a-session-id) must work before the caller knows that ID.

The deployment must state how long it can recognize a retry, including the lookup for a first invocation. Within that scope and window:

- A retry finds the original message without reapplying settings or restarting work. A later settings update must survive a retry of an older invocation.
- Retrying a request for a deleted session must not create or enter a replacement. Refuse if the original is no longer available.
- A lookup failure is not evidence of first use or deletion. Never replace inaccessible state. Check authorization again on retries.

Outside that window, reconcile by saved IDs or application records before resubmitting work with external effects. Expiry of a lookup does not cancel a message or delete its history. The [application](architecture.md#external-actions) decides whether a new submission is appropriate.

Today, `invoke` can reapply old session settings on a duplicate request and can run a keyed request again after deletion, even when the original invocation supplied no conversation name. Preventing these outcomes is a target, not a released guarantee.

## Fork and delete

A **fork** creates a new session from a selected prefix of committed history. The source can continue independently. Inherited entries describe past events; they are not new submissions. The fork has no source queue, active execution, pending decisions, or authority to repeat an action. It starts with its own usage. Forking does not snapshot or rewind the shared workspace.

**Deletion** retires the session ID. Reject attempts to recreate it, including after request keys expire: a delayed cancel must never hit a different session. A backend that cannot enforce this must refuse caller-chosen IDs. Before acknowledging deletion, stop outstanding work or refuse if it cannot be stopped safely. Late decisions and worker writes cannot revive it. Retirement also applies [after restoring a backup](storage.md#references-after-restore). Deletion does not delete the agent, shared files, or an independent fork. It does not promise physical erasure of backups or reversal of external writes.

## Acceptance cases

Apply the [capability rules](harness-contract.md#capability-requirements) with equivalent embedded and HTTP callers. Inspect IDs, entries, settings, and an independent tool log.

1. Send two independent jobs without session IDs. Verify distinct sessions. Retry the first with its original key after reopening. Recover the original submission without another tool call.
2. Race two creates with the same requested ID and distinct keys. Verify one creation and one conflict. Rename the title and reopen. Verify the original ID and isolation from another instance using the same ID.
3. Pause A for input and queue a follow-up. Submit to B. Cancel A and verify both stopped IDs, no change to B, and successful subsequent work in A. Do not require B to run concurrently.
4. Fork A while it waits. Compare the selected entries. The fork cannot retrieve the source message as its own, resolve A's interrupt, or dispatch its pending action. Shared files remain current.
5. Create with a step limit of 3, send one message, then update the limit to 7. Retry creation and submission with their respective keys. Verify one message, a limit of 7 and no reset of consumed steps.
6. Delete a session. Reject its old ID, a retained retry, and attempted ID reuse after key expiry. Map the same business name to a new ID. Verify an old cancel cannot affect the new session.
7. Compact a long history, disconnect, and reopen. Verify ordered recovery from a retained cursor, explicit refusal of an invalid cursor, and no tool dispatch from reading history.
