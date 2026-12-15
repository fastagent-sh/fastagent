---
title: Harness contract
status: proposed
---

# Harness contract

> **Proposed behavior.** This contract applies to work accepted through FastAgent. It neither changes the [released provider interface](../packages/fastagent/src/harness.ts) nor requires a public execution resource.

**The harness runs the agent. FastAgent accounts for the work.** A compatible integration lets a replacement determine what input was taken, what was confirmed and what can safely happen next without coordinating a second agent loop.

## Responsibility and authority

A harness chooses its loop, model routing, context, tool scheduling, retry strategy and step boundaries. It applies application policy, including whether to ask for approval. FastAgent owns the [public contract](agent-api.md), instance lifecycle, authority to advance work, resource binding and publication of outcomes. The integration maps between those behaviors. It can use native transactions, extensions, plugins or storage; a notification alone cannot establish a durable fact.

| Question | Authoritative evidence |
| --- | --- |
| What was accepted? | The committed admission identifying the message, target, input, disposition and any caller key. A native submission can be that admission. |
| Which inputs are being processed together? | The harness's recorded incorporation of those inputs into a continuation. Removal from an inbox alone is insufficient. |
| What progress can be reused? | Confirmed native results and step usage, including any additional information needed to continue across native turns. |
| What blocks or stops work? | A recoverable wait, matching decision or committed cancellation covering the affected work. A live callback or abort signal is insufficient. |
| Did an external action succeed? | Evidence the tool or destination recognizes. An intent, approval or missing tool result cannot establish success. |
| What may callers observe as final? | The [settled disposition](durability.md#observable-outcomes) of each message, after accounting for outstanding decisions, required saves and controls. A native result can suffice when it establishes all of these facts. |

Each fact has one authority. Indexes, caches and public views may be rebuilt from it. If native evidence suffices, do not require a second durable copy. If it does not, retain only the missing facts and their association with the work. This contract prescribes no common session format, event log, checkpoint API or execution store.

## Joining two commits

For example, A waits for approval and B is queued. After A settles, a worker delivers B to the harness and disappears before recording the handoff. The replacement must distinguish an undelivered B from an already accepted B, even without a caller key. It must not wait for C to arrive, let C overtake B or send B twice.

Use one commit where possible. Across separate commits, establish a stable association before delivery and reconcile against the receiving side on recovery. The same rule applies to continuing after a decision. A local ID assigned only after delivery leaves an unrecoverable gap. If the receiver cannot establish the outcome or safely deduplicate delivery, stop and expose the uncertainty. Safe refusal does not count as successful recovery.

## Advancing work

- **Admission and control.** Follow the [admission and steering rules](execution-model.md#admission-and-steering). Preserve queue order and the target of each steer. Refuse unsupported targeting before acceptance. A failed predecessor must not strand eligible follow-ups. Acknowledge [session cancellation](session-model.md#admission-and-control) only once a replacement will honor it; draining a running tool can take longer.
- **Requests and limits.** Apply [live settings](runtime-mutability.md#which-settings-apply) at their own boundaries. Document what a step consumes. Recover the [execution budget](execution-model.md#step-budget) across retries, native turns, waits and worker attempts. Retrying an unconfirmed attempt is distinct from starting a new step.
- **Dispatch.** Verify required resources and current authority where the action runs. Before a non-repeatable action can start, make possible dispatch recognizable after a crash. A failed persistence barrier must prevent dispatch. If an action may have run, preserve that uncertainty for the harness and caller; follow the [external action rules](architecture.md#external-actions).
- **Interrupts.** Preserve a required wait and the inputs it blocks before publishing it. An interrupted transition into a wait must never appear as success. Resolve only the matching request, restore remaining waits and deliver the decision to the original work. Losing a hook, process or connection does not remove the obligation.
- **Settlement.** On recovery, reconcile a confirmed native outcome before running the loop. If only publication or a [required save](workspace.md#when-a-write-counts-as-saved) remains, finish that obligation without regenerating the answer. A placeholder, idle notification or internal stop is not proof of completion.

## Compatibility and observation

Before starting or resuming dependent work, establish [instance identity, execution authority and compatibility](architecture.md#opening-and-recovering-an-instance). Missing required behavior must be reported, never silently emulated with weaker semantics. An optional operation the integration cannot perform must fail explicitly without changing the work. Reusing the Agent API across harnesses does not imply migration of history or unfinished execution. An unreadable continuation or an empty foreign namespace is not a new instance.

Authorized inspection of confirmed state must not activate work. Keep [committed history](durability.md#durable-conversation) distinct from model context, including after compaction or fork. Derive reads, waits and streams from the same settlement rules. Bound pending live output per observer; if an established stream falls behind beyond recovery, report `stream_error` and allow [reconnection](agent-api.md#stream-a-reply). Detaching an observer never cancels work.

## Native integrations

[Pi Durable](integrations/pi-durable.md) can commit an input and its public association together and park a native task. [DSH](integrations/dsh.md) can reconstruct the inbox and model history from session events, with explicit persistence barriers where a durable fact is required. Both must honor the same observable boundaries; neither needs to implement a second copy of the Agent API.

## Conformance cases

These cases refine the [durability matrix](durability.md#claim-to-test-matrix). Run a no-fault control, pause on the named boundary and replace the worker without cleanup on either side of the commit. Use the same retained resources. Compare original receipts, entries, actual model inputs and an independent destination log. Check each claimed harness, backend and binding. Unsupported cases are not passes.

| Case | Boundary | Pass condition |
| --- | --- | --- |
| H1 | Fail the admission write, then retry the key | No uncommitted receipt in memory or on reopen. A lost reply after commit finds the original input. |
| H2 | Accept B behind waiting A; stop before B reaches the harness | Once A settles, B runs without another submission. Later C cannot pass it. |
| H3 | Deliver B, then lose the sender's handoff update | With and without a caller key, one incorporation and one fixture action for B. |
| H4 | Fail dispatch persistence, then separately lose the worker immediately after an external write | No dispatch on failed persistence. A recorded destination effect without a result is never described as not started. |
| H5 | Stop after confirming a tool result | The next request uses that result. The tool does not run again. |
| H6 | Stop while establishing a shared wait | No early terminal result or action. Recover the wait or report the blocker. After acknowledgment the same interrupt IDs and owners remain. |
| H7 | Commit a decision before dispatch; repeat the decision | One authoritative decision. No second dispatch or lost sibling wait. Recheck access before acting. |
| H8 | Admit a continuation before recording its association | Continue the same work once. Never supply both a known result and an interruption for the same call. |
| H9 | Lose the worker immediately after cancellation returns | No new steps for stopped IDs. A late result cannot revive them. Other sessions remain usable. |
| H10 | Commit a final native answer before public settlement | Finish settlement using that answer. No new model request. Read, wait and stream agree. |
| H11 | Queue B and steer A with S; stop before incorporation | Incorporate S into A or cancel it without an entry if A ends first. Never deliver S to B. |
| H12 | Stop with one step left, then repeat with a decision and a settings change | Reuse consumed steps and prepared settings. Count actual logical steps, not just the final status. |
