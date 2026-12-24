---
title: DSH integration
status: proposed
---

# DSH integration

> **Proposed design.** DSH owns its loop, native session and event history. FastAgent coordinates admission, delivery and public outcomes with that history. The [released adapter](../../packages/harness-dsh/src/agent.ts) is not evidence that the recovery cases below pass.

## Native programs

Install [native plugins](../program-loading.md#what-the-author-supplies) in their intended Cordis scopes during instance activation, including recovery. [Initialization alone](../instance-opening.md#creation-contract) must not start plugins or require execution credentials. Creating or resuming a native DSH session is a separate operation. A plugin can still be pending after `await ctx.plugin(...)` if a required service is missing. Verify activation before dependent work and dispose the owning scope on failure or shutdown.

Derive discovery and selection from the native registry, including the effects of scoped registrations and step conditions. A global tool restriction need not hide an agent-local tool. Check the actual [caller and scope](../runtime-mutability.md#which-settings-apply); refuse a control that cannot be enforced. A list of bridged tools alone cannot establish what a plugin can invoke.

## Activation and input

Verify the [instance binding](../storage.md#default-local-database) and native schema version before creating tables or writing a format marker. A missing or unknown marker in a populated store does not authorize initialization. Keep any additional admission writes inside the store's own transaction.

Inspect the retained log and native inbox projection without starting an agent. Follow the [opening sequence](../architecture.md#opening-and-recovering-an-instance) before calling `ctx.agents.resume()`: it acquires a writer and can persist synthetic tool results, step ends and an interrupted turn end **before** `setup`. A rejected setup does not roll those writes back.

Where available, `ctx.sessionData.open(id, { mode: "read" })` can preview recovery without writing. Its view can already include synthetic closures. Compare it with the underlying persisted events when distinguishing an actual outcome from a repair. Preserve that evidence across a failed setup. Install scoped settings, restrictions, listeners and dispatch checks in setup. Do not drive the agent from setup. Reconcile the repaired history before a wake or new request. If setup fails, the next attempt must still find the original inputs and controls.

A recoverable admission identifies the original input, its order, mode, target and public receipt. If an admission record precedes native delivery, use that same identity in the DSH message source. Do not expose provisional IDs or request keys through memory indexes. On an ambiguous write, check storage before retrying.

For a [keyed first invocation](../storage.md#first-invocation-without-a-session-id), the accepting message can carry an instance-scoped first-request key distinct from ordinary session-scoped matching. Enforce uniqueness within the retry window. Commit public session metadata and the first receipt together before updating in-memory indexes. A prepared native header alone must not appear in the session list or start work.

On recovery, compare each admission with the committed session, not just a cached `running` flag:

| Evidence | Action |
| --- | --- |
| Accepted but not delivered | Deliver once in admission order, unless already canceled. |
| Pending in the native inbox | Preserve its identity and target. Arrange a wake when eligible; restoring a pending item alone does not prove the driver will run. |
| Claimed but no committed user batch | Reuse native claim recovery where available. Match returned items to the original admission before redelivery. A splice, `agent/pre-step` or `step/start` alone is not incorporation. |
| Incorporated with unfinished work | Resume using the confirmed results, remaining limits and outstanding controls. Do not append the user's input again. |
| Confirmed answer and corresponding completed turn | Finish pending [settlement](../durability.md#observable-outcomes) without a new model call. Exclude interrupted turns, internal stops and unresolved waits. |

An event can describe a different input in the same session. Correlate the entire batch before recovering each receipt. A recovered claim can reappear in `nextTurn` even if it came from `nextStep`. Never treat that placement as authorization to change a steering target. Never clear and repopulate an inbox from a stale snapshot. A recovery wake must not create a new public message or let an ordinary follow-up join earlier work. Retain enough evidence to reconcile a crash during the wake itself.

Do not enable an independent auto-resume driver that sends a continuation before FastAgent reconciles stops, targets, limits and decisions. A new turn is not proof that the original work may continue.

## Which facts survive

For [non-activating inspection](../operability.md#inspect-work-without-activating-it), read the stored messages, events and required controls without constructing an agent or bootstrapping the store. An empty in-memory active set after restart cannot establish that a session has no unfinished work. Preserve the distinction between a recorded outcome and a synthetic closure.

Apply [write ownership](../storage.md#write-ownership) to the native log and supplementary admission and control records alike. A synchronous `session/event` can precede persistence. Use the configured backend's durability barrier, such as `ctx.sessions.flush(session)`, where a guarantee depends on a pending append. Do not require a separate flush for every event if a confirmed batch already covers it.

- **Actions.** Before any tool dispatch, confirm the corresponding `tool/call` or [equivalent evidence](../execution-model.md#recovery-contract), including for replay-safe tools. On failure, do not dispatch. DSH can distinguish `TOOL_NOT_STARTED` from `TOOL_OUTCOME_UNKNOWN` only if the integration enforces this ordering. Never infer non-dispatch from an incomplete log. Reuse committed results.
- **Decisions.** A live listener cannot preserve an outstanding wait. Before recording a wait, ensure its question, owner, dependents, operation and continuation can survive native repair. A synthetic `TOOL_OUTCOME_UNKNOWN` cannot resolve a recorded wait or override a confirmed result. A wait alone cannot rule out earlier dispatch. Reconcile by call and operation before projecting the next model context or public history; never present contradictory results for one call. If this cannot be done safely, block recovery. Do not advertise durable interrupts until this path is verified.
- **Cancellation.** A driver abort requests a live stop. Confirm a session stop covering active, waiting and queued inputs before returning their IDs. Consult it before releasing the inbox on restart. For [narrower controls](../operability.md#intervene-in-the-intended-work), `inbox.remove(id)` targets pending input. `keepInbox` can preserve both a follow-up and a steer for the stopped turn. Do not let that steer reach the follow-up.
- **Publication.** Use confirmed native results to repair incomplete public views. If the answer was saved but its message update failed, reconcile the remaining obligations instead of calling `followup()` to regenerate it. A model delta or an in-memory projection cannot prove persistence.

## Resuming a decision

A live approval listener can hold the tool inside the original turn. The native `approval/asked` and `approval/decided` events can record a question and its answer. Neither restores the waiting listener. A `tool/call` may precede the question itself. Do not infer that the approved action ran, or that it is safe to run, from this order.

After replacement, distinguish three cases before a repairing open:

- **No decision:** preserve the wait. Do not release the inbox or let a synthetic result answer the question.
- **Decision but no confirmed result:** reconcile dispatch. Use a supported native execution path only if it retains the required agent scope, validation, isolation and authority. An unscoped replay is not a substitute. If continuation is unsafe, report the blocker.
- **Confirmed result:** preserve one result for the original call through repair. A new turn may be needed to continue the model. A log closer or an idle agent is not evidence that this request happened.

Keep the [wake separate from ordinary inputs](../harness-contract.md#interrupts-without-a-second-execution-loop). Appending a wake behind B can let B overtake A. Reordering the live inbox is insufficient: after a second crash, identify both B and whether A still needs a request, even if the wake has disappeared. Do not enable this mode until those cases and the original budget are recoverable.

### Questions that outlive a tool

Distinguish an answer delivered to an open `ask_user_question` call from an answer to a **continued** question. Where DSH supports timed questions, its projection can reconstruct answerable questions from the native log. A late answer can enter the inbox as a `user-question-reply` after the original call ended. It does not replace that call's result. A queued reply is not proof of incorporation.

Do not map that path to `messages.resolve` for a suspended operation or use it for approval. Check the [actual interaction capability](../harness-contract.md#interaction-capabilities) before promising a blocking wait. Verify the tool schema, retained question and answer IDs, next model input and whether the original operation can still continue.

## Programmatic tool calling

Where available, DSH's PTC (programmatic tool calling) registry exposes a program tool such as `run_code` and binds a scoped set of functions. The provider determines the language, execution environment and limits. Verify confinement where the program runs. A Node process with filesystem policy is not interchangeable with a JavaScript interpreter that exposes only selected host functions.

Treat retained variables in the Node provider as [live program state](../storage.md#program-state). They may survive calls for the same owner but not release or replacement. A session log of programs and dispatches does not restore their memory. Offer batching independently of durable values or resumable programs. If the application requires either guarantee, verify a supporting extension or refuse that configuration.

## Native boundaries

Use `nextStep` and `nextTurn` for their respective input modes. Admission to `nextStep` alone does not constrain the eventual turn. Reject unsupported [targeted steering](../execution-model.md#admission-and-steering); never restore a steer as an ordinary follow-up.

Check the [execution budget](../execution-model.md#step-budget) at `agent/pre-step`. Charge one logical model step, including its tool batch, when committing the first attempt for dispatch. Neither an inbox claim nor `step/start` alone proves this: preparation can still fail. Preserve the charge and selection before sending the request. Reuse both on retry, even across native turns. A turn-local step number or a synthetic step end cannot establish prior consumption. Apply [session updates](../runtime-mutability.md#which-settings-apply) to later requests.

Project history from committed session events. Keep the model surface separate. Replacing it with a message count is not a summary. If no meaningful compaction strategy is available, report that before altering context. A fork may inherit history but not inbox ownership, pending decisions or authority to advance the parent.

## Integration checks

Apply [H1–H12](../harness-contract.md#conformance-cases) by [capability](../harness-contract.md#capability-requirements). In particular:

- Reject setup with retained inbox input. Restore access and verify one incorporation, with restrictions in force before the first request. Include both input modes, a mixed batch, and crashes on either side of `step/start` before the user batch commits. Compare the raw log, read-only view, restored inbox and actual model input.
- Persist a wait with an open native call. Restart, reject setup after repair, then restart again. Inspect the durable log before and after each open, the next model input and the public wait. No extra decision, fabricated success or repeated action is allowed.
- Delay persistence of a dispatch intent. Check tool-body entries before releasing the barrier and after an immediate crash in the tool. Compare the next model input with the actual dispatch record. No false `TOOL_NOT_STARTED` or unsafe replay.
- Fail an admission write and retry on the same worker and a replacement. Separately stop between native completion and public settlement. Compare the original answer, durable entries and model request count.
- Stop after a cancellation receipt or during the second step of a limited turn. Verify the next worker honors the stop or the remaining limit. Test slow observers and the actual next model context after compaction.
