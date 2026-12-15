---
title: Agent session model
status: proposed
---

# Agent session model

> **Proposed contract.** See the [released Agent API](../docs/agent-api.md) for current behavior. Changes to retry and deletion semantics require separate review.

A **session** groups messages that share a conversation history and a scope for control within one agent instance. Reuse a session when the next message should continue the same thread. Start a fresh one when it needs independent history, steering, or cancellation.

A session can be empty, contain a single scheduled request, or span many [executions](execution-model.md). No participant has to be human. Closing a connection, replacing a worker, or finishing an execution does not end the session.

## Choosing a session

| Caller intent | How to invoke | What FastAgent does |
| --- | --- | --- |
| Run an independent request | Omit both selectors | Start a fresh session for a new submission. Return its ID with the message. |
| Continue a thread identified by the application | Pass `conversation: "ticket:42"` | Resolve that name within the instance. Create a session on first use. Concurrent first submissions must agree on one session. |
| Continue exactly this history | Pass `sessionId` | Require that specific session. Never fall back to a name, the latest session, or a new session. |

`conversation` and `sessionId` are mutually exclusive. A conversation is the exchange recorded in a session. The `conversation` argument is a name for routing, not a second resource. A display title can change without changing that route. Neither a name nor an ID grants access.

The caller need not create a session before `invoke`. A one-off job still gets a place to inspect its result, resolve an interrupt, or stop work. Omitting a selector does not make accepted work disposable. Save the returned session and message IDs for follow-up.

In the [X Growth Agent](reference-agent.md#one-cycle-across-three-workers), publication and measurement share an instance so they can reuse files. Measurement uses a fresh session so it reads the saved evidence without inheriting the research conversation. Another measurement request could continue that session. The scheduler does not determine the boundary.

## What carries forward

| Scope | What belongs there |
| --- | --- |
| Instance | Agent identity, definition selection, access to shared resources, and any shared workspace |
| Session | Ordered committed entries, settings for future work, session usage, and which messages are pending or active together |
| Message | Submission identity, status, and outcome, even when a steering message shares an answer |
| Execution | Inputs taken together, confirmed progress, decisions, remaining limits, and evidence needed to resume |
| Harness | How to select, summarize, and assemble context for the next model call |

A new session does not inherit another session's history by default. A harness may use only part of the history, and an application may supply additional context. Compaction must not erase pending work or make a prior action eligible for replay. A client resuming from a retained cursor can recover committed entries in order. Report an unavailable cursor explicitly. Live token deltas need not survive.

Session access controls do not isolate shared files, credentials, or external accounts. The host must authorize the selected instance and session before reading or changing them. Use separate resource and access boundaries for mutually untrusted users.

## Admission and control

The session gives `whenBusy` a target. A follow-up waits behind work in that thread. A [steering message](execution-model.md#admission-and-steering) can affect only that thread. A normal message cannot resolve a pending interrupt. Match each response to the authorized session and outstanding request.

`agent.sessions.cancel(id)` stops the session's active, waiting, and queued work at the cancellation commit. Return the affected message IDs. A racing submission is either included or admitted afterward. The session remains usable. Cancellation cannot revoke an external effect, cancel another session, or prevent a future scheduler delivery.

A pending decision in A must not cause B to report that it needs input or approval. This does not promise parallel execution or dedicated resources. A session's [current activity](domain-model.md#observable-state) is independent of its past outcomes and of worker availability.

## Retries and name reuse

An idempotency key identifies a submission within its instance and target. The same key in two independent sessions does not link their work. Use a new key for a new request, even in the same conversation. Retry the original request with the same selector and key. If no selector was given, matching must work before the caller knows the session ID.

The deployment must state how long it can recognize a retry, including the lookup for a first invocation. Within that scope and window:

- A retry finds the original message without reapplying settings or restarting work. A later settings update must survive a retry of an older invocation.
- A new request may reuse a name after explicit deletion, with a new session ID and empty history. An identifiable retry of the old request must not create or enter the replacement. Refuse if the original is no longer available.
- A lookup failure is not evidence of first use or deletion. Never replace inaccessible state. Check authorization again on retries.

Outside that window, reconcile by saved IDs or application records before resubmitting work with external effects. Expiry of a lookup does not cancel a message or delete its history. [External actions](architecture.md#external-actions) still need their own retry contract.

Today, `invoke` can reapply old session settings on a duplicate request and can run a named request again after deletion. Preventing these outcomes is a target, not a released guarantee.

## Fork and delete

A **fork** creates a new session from a selected prefix of committed history. The source can continue independently. Inherited entries describe past events; they are not new submissions. The fork has no source queue, active execution, pending decisions, or authority to repeat an action. It starts with its own usage. Forking does not snapshot or rewind the shared workspace.

**Deletion** retires the session ID. Before acknowledging deletion, stop outstanding work or refuse if it cannot be stopped safely. Late decisions and worker writes cannot revive it. Deletion does not delete the agent, shared files, or an independent fork. It does not promise physical erasure of backups or reversal of external writes.

## Acceptance cases

Use equivalent embedded and HTTP callers. Inspect IDs, entries, settings, and an independent tool log.

1. Send two independent jobs without selectors. Verify distinct sessions. Retry the first with its original key after reopening. Recover the original submission without another tool call.
2. Race first use of a name with distinct requests. Verify one session and both messages. Rename the title and reopen. The name still resolves to that ID. Repeat on another instance and verify isolation.
3. Pause A for input and queue a follow-up. Submit to B. Cancel A and verify both stopped IDs, no change to B, and successful subsequent work in A. Do not require B to run concurrently.
4. Fork A while it waits. Compare the selected entries. The fork cannot retrieve the source message as its own, resolve A's interrupt, or dispatch its pending action. Shared files remain current.
5. Set a step limit of 3 on first invocation, change it to 7, then retry the first request. Verify one message and a limit of 7 for future work.
6. Delete a named session. Reject its old ID and a retained retry. Submit a new request with the same name and a new key. Verify a new ID. Retry the old request again and verify no entries or actions in the replacement.
7. Compact a long history, disconnect, and reopen. Verify ordered recovery from a retained cursor, explicit refusal of an invalid cursor, and no tool dispatch from reading history.
