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

Each fact has one authority. Indexes, caches and public views may be rebuilt from it. If native evidence suffices, do not require a second durable copy. If it does not, retain only the missing facts and their association with the work. See [choosing the commit](storage.md#choosing-the-commit) and [write ownership](storage.md#write-ownership). This contract prescribes no common session format, event log, checkpoint API or execution store.

## Capability requirements

| Scope | Obligation |
| --- | --- |
| Required | Preserve identity, admission, input order, confirmed progress, recovery, cancellation, observation and settlement for accepted work. |
| Conditional | When the program or deployment requires a capability, or the integration accepts its use, honor the entire contract. Examples include tool effects, interrupts, step limits, live settings and durable files. |
| Optional | Targeted steering and manual compaction may be unavailable. Refuse unsupported operations before they change work. Once supported, their guarantees apply. |

Check known requirements before admission or activation. If a required capability disappears, protect existing work and report the blocker. A replacement cannot reclassify an outstanding obligation as optional.

## Joining two commits

For example, A waits for approval and B is queued. After A settles, a worker delivers B to the harness and disappears before recording the handoff. The replacement must distinguish an undelivered B from an already accepted B, even without a caller key. It must not wait for C to arrive, let C overtake B or send B twice.

Use one commit where possible. Across separate commits, establish a stable delivery identity before sending. The receiver must recognize it even if the sender loses the confirmation. Reconcile with the receiver before retrying, including when delivering decisions. If the outcome cannot be established and redelivery is unsafe, stop and expose the uncertainty. Safe refusal does not count as successful recovery.

## Reconciling partial commits

Authority belongs to a fact, not a component. Correlate the same work and operation before repairing a view. A native repair describes an interrupted log; it need not describe what a tool actually did.

| Evidence after replacement | Safe next action |
| --- | --- |
| Accepted input, confirmed not delivered | Deliver it in order unless stopped. |
| Sender still shows queued, receiver confirms incorporation | Repair the association. Do not deliver again. |
| Native turn interrupted, a committed wait is unresolved | Preserve the wait and block dependent actions. Do not publish a synthetic result as the outcome. |
| Confirmed native answer, no public outcome | Reuse the answer and finish outstanding obligations. Do not generate it again. |
| Cancellation committed first, native result arrives late | Retain effect evidence without restarting the work or replacing its canceled outcome. |
| Dispatch possible, result unknown | Apply the [external action rules](architecture.md#external-actions). |
| Public outcome committed, native work remains | Never reopen the message. Check whether the remaining work is independently authorized before continuing it. |

## Interrupts without a second execution loop

**One driver advances the work.** An interrupt changes what that driver may do next. It does not transfer execution to a second scheduler. For example, A waits for a decision while B is queued. Resolving A must neither resubmit A as a follow-up nor require the caller to resubmit B.

- **FastAgent** verifies the responder, matches the question, validates the reply and commits at most one decision. Project the same pending set and outcomes to reads, waits and streams. A decision receipt confirms the decision, not that the tool ran.
- **The integration** connects the decision to the correct native operation. It reconciles any interrupted handoff, enforces current dispatch checks and wakes eligible work. Prefer a native wait and inbox. If delivery must be deferred, retain the accepted input once and use the [original delivery identity](#joining-two-commits). Do not maintain another runnable copy after native acceptance.
- **The harness** drives the next tool or model step. Preserve the original execution, budget and input relationships even if the harness needs another native turn. An internal wake must not become a public message, a model-visible user instruction or a second tool result. A tool result that means “waiting” must never appear as success.

Distinguish **approval before dispatch** from **input inside a tool**. A tool can have done work before asking a question. Resuming an async function after process loss may require re-entering it from the beginning. Do not promise to restore its stack. The tool must make repeated setup safe or retain its own progress. The integration must not restart a possibly effective operation without [safe re-entry evidence](architecture.md#external-actions).

Match each response to its specific question within the call. A later question can have the same schema. Preserve earlier answers or equivalent progress across another wait. If a changed question cannot be matched safely, stop rather than applying the next reply to the first compatible prompt. Refuse unsupported modes before relying on them; preserve any wait already confirmed.

## Advancing work

- **Admission and control.** Follow the [admission and steering rules](execution-model.md#admission-and-steering). Preserve queue order and the target of each steer. Refuse unsupported targeting before acceptance. A failed predecessor must not strand eligible follow-ups. Acknowledge [session cancellation](session-model.md#admission-and-control) only once a replacement will honor it; draining a running tool can take longer.
- **Requests and limits.** Apply [live settings](runtime-mutability.md#which-settings-apply) at their own boundaries. Document what a step consumes. Recover the [execution budget](execution-model.md#step-budget) across retries, native turns, waits and worker attempts. Retrying an unconfirmed attempt is distinct from starting a new step.
- **Dispatch.** Before starting or resuming an action, enforce current argument validation, required decisions, resources, isolation and authority. Cover initial dispatch, nested calls, approval wake, tool wake and replay. A prior check suffices only while still valid. Before a non-repeatable action can start, make possible dispatch recognizable after a crash. A failed persistence barrier must prevent dispatch.
- **Interrupts.** Preserve a required wait and the inputs it blocks before publishing it. An interrupted transition into a wait must never appear as success. Resolve only the matching request, restore remaining waits and deliver the decision to the original work. Losing a hook, process or connection does not remove the obligation.
- **Settlement.** Apply the [commit boundary](architecture.md#the-commit-boundary) before releasing dependent work as well as before reporting success. A placeholder, idle notification or internal stop is insufficient.

## Compatibility and observation

Follow the [recovery sequence](architecture.md#opening-and-recovering-an-instance) before allowing a native driver to mutate state or start work. Reusing the Agent API across harnesses does not imply migration of history or unfinished execution. An unreadable continuation or an empty foreign namespace is not a new instance.

Authorized inspection of confirmed state must not activate work. Keep [committed history](durability.md#durable-conversation) distinct from model context, including after compaction or fork. Derive reads, waits and streams from the same settlement rules. Bound pending live output per observer; if an established stream falls behind beyond recovery, report `stream_error` and allow [reconnection](agent-api.md#stream-a-reply). Detaching an observer never cancels work.

## Native integrations

[Pi Durable](integrations/pi-durable.md) can commit an input and its public association together and park a native task. [DSH](integrations/dsh.md) can reconstruct the inbox and model history from session events, with explicit persistence barriers where a durable fact is required. Both must honor the same observable boundaries; neither needs to implement a second copy of the Agent API.

## Conformance cases

These cases refine the [durability matrix](durability.md#claim-to-test-matrix). Run a no-fault control and replace the worker without cleanup on either side of the relevant commit. Compare receipts, entries, actual model inputs and an independent destination log. Report the supported scope per harness, backend and binding. Test explicit refusal for unsupported operations; never count it as passing a positive case. An atomic commit with no intermediate failure window must show all-or-nothing behavior.

| Case | Boundary | Pass condition |
| --- | --- | --- |
| H1 | Fail admission before commit. Separately lose the response after commit | No phantom receipt on failure. A keyed retry finds the original input after response loss. |
| H2 | Accept B behind active A; stop before B reaches the harness | Once eligible, B runs without another submission. Later C cannot pass it. Repeat with waiting A if supported. |
| H3 | Lose delivery confirmation; interrupt recovery again | With and without a caller key, one incorporation and one fixture action for B. |
| H4 | Fail intent persistence or stop immediately after a write. Repeat on wake, replay and nested calls | No dispatch on failed persistence or revoked access. Never classify a possible effect as not started. |
| H5 | Stop after confirming a tool result; exercise native repair | Reuse the confirmed result, not a synthetic interruption. No duplicate tool call. |
| H6 | Stop while establishing a shared wait; repeat with native repair before setup | No early terminal result or dependent action. Recover the wait or report the blocker. Preserve confirmed IDs and owners. Reads, waits and streams agree. A durable wait alone needs no live worker. |
| H7 | Repeat a decision after commit. Test independent calls, a joint prerequisite, revocation and two successive same-schema questions | Only authorized actions run, once in the fixture. Each answer reaches its own question after replacement. Remaining waits stay visible. |
| H8 | Lose continuation confirmation. Interrupt recovery again after an inbox claim and before the next model request, with B queued behind A | Continue A once before B. No invented user prompt, lost B, repeated effect or contradictory result for one call. |
| H9 | Stop immediately after cancellation returns. Deliver a late tool result | No new steps or revival. Preserve evidence of earlier effects. Other sessions remain usable. |
| H10 | Stop between a final native answer and public settlement. Hold a required save and read each shared receipt | Finish the save and settlement without another model call. No conflicting overwrite or early success. Reads, waits and streams agree. |
| H11 | Queue B and steer A with S. Stop before incorporation and separately race A's final response | Incorporate S into A or cancel an accepted S without an entry if A ends first. Never deliver S to B. |
| H12 | Interrupt preparation, the first attempt and a retry. Repeat across turns, waits and limit changes | Check charge boundaries, settings and remaining steps against actual requests and actions. A new attempt does not reset usage. |
