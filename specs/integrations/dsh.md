---
title: DSH integration
status: proposed
---

# DSH integration

> **Proposed design.** DSH owns its loop, native session and event history. FastAgent coordinates admission, delivery and public outcomes with that history. The [released adapter](../../packages/harness-dsh/src/agent.ts) is not evidence that the recovery cases below pass.

## Activation and input

Use session persistence and the native inbox projection. Inspect committed events without starting an agent. Establish ownership before opening for execution. Install scoped settings, tool restrictions, listeners and dispatch checks in agent setup before prompt assembly. Setup composes the agent; drive it only after successful initialization. A failed setup must leave pending work recoverable.

A recoverable admission identifies the original input, its order, mode, target and public receipt. If an admission record precedes native delivery, use that same identity in the DSH message source. Do not expose provisional IDs or request keys through memory indexes. On an ambiguous write, check storage before retrying.

On recovery, compare each admission with the committed session, not just a cached `running` flag:

| Evidence | Action |
| --- | --- |
| Accepted but not delivered | Deliver once in admission order, unless already canceled. |
| Pending in the native inbox | Preserve its identity and target. Arrange a wake when eligible; restoring a pending item alone does not prove the driver will run. |
| Claimed but no committed user batch | Reconcile the claim with the accepted input. A splice or `agent/pre-step` alone is not incorporation. |
| Incorporated with unfinished work | Resume using the confirmed results, remaining limits and outstanding controls. Do not append the user's input again. |
| Confirmed answer and corresponding completed turn | Finish pending [settlement](../durability.md#observable-outcomes) without a new model call. Exclude interrupted turns, internal stops and unresolved waits. |

An event can describe a different input in the same session. Correlate the entire batch before recovering each receipt. Never clear and repopulate an inbox from a stale snapshot. A recovery wake must not create a new public message or let an ordinary follow-up join earlier work. Retain enough evidence to reconcile a crash during the wake itself.

## Which facts survive

A synchronous `session/event` can precede persistence. Use the configured backend's durability barrier, such as `ctx.sessions.flush(session)`, where a guarantee depends on a pending append. Do not require a separate flush for every event if a confirmed batch already covers it.

- **Actions.** Before dispatch of a non-repeatable tool, confirm the corresponding `tool/call` or equivalent intent. On failure, do not dispatch. DSH can distinguish `TOOL_NOT_STARTED` from `TOOL_OUTCOME_UNKNOWN` only if the integration enforces this ordering. Without trustworthy evidence, treat a possible effect as unknown. Reuse committed results.
- **Decisions.** A live approval listener can ask a question but cannot by itself preserve an outstanding wait. Keep the request, owner, dependent messages, operation and continuation recoverable without the listener. Verify the decision and current authority before proceeding. If native repair closes an interrupted turn, do not treat that closure as the outcome of a parked operation.
- **Cancellation.** A driver abort stops live activity. Confirm a stop covering active, waiting and queued inputs before returning their IDs. Consult it before releasing the inbox on restart. Neither a late turn end nor a new worker can override it.
- **Publication.** Use confirmed native results to repair incomplete public views. If the answer was saved but its message update failed, reconcile the remaining obligations instead of calling `followup()` to regenerate it. A model delta or an in-memory projection cannot prove persistence.

## Native boundaries

Use `nextStep` and `nextTurn` for their respective input modes. Admission to `nextStep` alone does not constrain the eventual turn. Reject unsupported [targeted steering](../execution-model.md#admission-and-steering); never restore a steer as an ordinary follow-up.

Use the pre-step boundary for [budget checks](../execution-model.md#step-budget), accounting for earlier confirmed usage even when the native turn number changes. A proposal rejected before entry does not consume a step. Preserve the selection for a prepared request and apply [session updates](../runtime-mutability.md#which-settings-apply) to later requests.

Project history from committed session events. Keep the model surface separate. Replacing it with a message count is not a summary. If no meaningful compaction strategy is available, report that before altering context. A fork may inherit history but not inbox ownership, pending decisions or authority to advance the parent.

## Integration checks

Run [H1–H12](../harness-contract.md#conformance-cases). In particular:

- Reject setup with retained inbox input. Restore access and verify one incorporation, with restrictions in force before the first request. Include both input modes and a crash between claim and incorporation.
- Delay persistence of a dispatch intent. Check the independent destination before releasing the barrier and after an immediate crash in the tool. Verify the recovery guidance as well as the action count.
- Fail an admission write and retry on the same worker and a replacement. Separately stop between native completion and public settlement. Compare the original answer, durable entries and model request count.
- Stop after a cancellation receipt or during the second step of a limited turn. Verify the next worker honors the stop or the remaining limit. Test slow observers and the actual next model context after compaction.
