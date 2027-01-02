---
title: Harness contract
status: proposed
---

# Harness contract

> **Proposed behavior.** Qualify a program, harness, configuration, storage backend and access path together. These are observable requirements, not a provider SDK or a change to the [released interface](../packages/fastagent/src/harness.ts).

**The harness accepts and advances work.** A replacement must be able to determine which inputs were taken, what was confirmed and what can safely happen next. A native extension can supply behavior at the point where the harness makes a decision.

## Responsibility and authority

The host verifies the instance and binds resources for the activation. The harness chooses its loop, routing, context, scheduling, retry strategy and step boundaries. It applies application policy, including whether to request approval. An [Agent API binding](agent-api.md) validates authorized requests and projects native commitments. A notification alone cannot establish a durable fact.

| Question | Authoritative evidence |
| --- | --- |
| What was accepted? | The harness's committed acceptance identifying the input, target, order, disposition and any supplied retry key. A public receipt must refer to that same work. |
| Which inputs are being processed together? | The harness's recorded incorporation of those inputs into a continuation. Removal from an inbox alone is insufficient. |
| What progress can be reused? | Confirmed native results and step usage, including any additional information needed to continue across native turns. |
| What blocks or stops work? | A recoverable wait, matching decision or committed cancellation covering the affected work. A live callback or abort signal is insufficient. |
| What happened to a tool call? | The native dispatch record and any confirmed result for that call. A repair notice is not a result returned by the tool. |
| What may callers observe as final? | The [settled disposition](durability.md#observable-outcomes) of each message, after accounting for outstanding decisions, required saves and controls. A native result can suffice when it establishes all of these facts. |

Each fact has one authority. Indexes, caches and public views may be rebuilt from it. If native evidence suffices, do not require a second durable copy. If it does not, retain only the missing facts and their association with the work. See [choosing the commit](storage.md#choosing-the-commit) and [write ownership](storage.md#write-ownership). This contract prescribes no common session format, event log, checkpoint API or execution store.

## Capability requirements

Evaluate three claims separately:

1. **Host compatibility.** The host can [activate and release](instance-opening.md#opening-contract) the native program safely. This alone says nothing about interrupted work.
2. **Durable execution.** The native program meets the required behavior below across worker loss. Verify its actual execution paths, including any required extensions.
3. **Agent API behavior.** A binding also meets the [caller contract](agent-api.md#acceptance-cases) for receipts, observation and control. Native access alone does not establish this. A narrower business endpoint does not qualify as the Agent API.

| Scope | Obligation |
| --- | --- |
| Required | Preserve identity, admission, input order, confirmed progress, recovery, session cancellation, observation and settlement for accepted work. |
| Conditional | When the program or deployment requires a capability, or the integration accepts its use, honor the entire contract. Examples include tool execution, interrupts, step limits, live settings and durable files. |
| Optional | Targeted steering, queued withdrawal and manual compaction may be unavailable. Refuse unsupported operations before they change work. Once supported, their guarantees apply. |

Apply these rules to every acceptance case and matrix, per harness, backend and binding:

- Verify required behavior and every supported capability with positive cases. A missing required behavior disqualifies the integration.
- For an unavailable capability, test explicit refusal. Reject a known unmet requirement before promising dependent behavior. Keep unrelated work available where it can be safely separated. Refuse an unsupported optional operation without changing work. Neither refusal passes a positive case.
- If a case combines capabilities, still test the supported parts. For example, verify queue recovery without steering, then test that unsupported steering is refused.
- A replacement cannot downgrade an accepted obligation. Preserve the work and report any blocker.

### Code Mode

A harness may let the model write a program that calls tools and returns selected results. The harness or its extension owns the language, tool discovery, program execution, nested calls and any replay. The host binds permitted resources. The harness accounts for the work. Running a program does not grant access to a shell, workspace, credentials or additional tools.

Qualify batching, in-flight recovery and [durable scratchpad values](storage.md#program-state) separately. An application that requires a particular language, isolation boundary or retention guarantee needs a compatible integration. Reject known mismatches before use. Do not silently substitute another execution environment or require every harness to support the same program.

Check [callability for the actual caller](runtime-mutability.md#which-settings-apply) and apply the [dispatch rules](#advancing-work) to each new call, including one reached after replay. Reusing a confirmed result is not a new dispatch. If a nested call needs an [interaction](#interaction-capabilities) the integration cannot preserve, refuse that call before the dependent action. Stopping the program does not undo calls already made.

### Interaction capabilities

**The harness owns the interaction. The Agent API binding exposes the request and delivers the response.** An application chooses how to present it and who may answer. The integration uses the harness's native protocol, or a harness-specific extension, to meet the public contract. The shared runtime never reconstructs a tool's call stack. `interrupts.resolve` belongs to Agent Access, not a mandatory tool authoring API. One opaque question ID identifies the owner and operation; neither a tool call ID nor a session ID is enough.

Qualify each supported interaction by what happens **after the original worker disappears**:

| Native behavior | What FastAgent can infer |
| --- | --- |
| A callback waits for a reply, or a client can reconnect to a live driver | The question is reachable now. Neither establishes a recoverable wait. |
| A question remains answerable after the tool finishes | A later answer may be new input. It does not authorize an action or resume that tool. |
| The same work remains blocked and a replacement can apply the answer to it | A candidate for a durable interrupt, subject to the identity, decision and recovery checks below. |

Assess pre-dispatch approval and structured input independently. Supporting a single call does not establish support for concurrent questions, successive questions or arbitrary in-tool suspension. A notification, optional suggestion or model question in a finished answer does not by itself put a message into a waiting status.

If a tool discovers a need for interaction only at runtime, fail the unsupported request explicitly before publishing a wait or performing the dependent action. Never substitute a live-only callback, automatic approval or unrelated follow-up. If a confirmed wait cannot be resumed, keep it and report the blocker. These checks require no public capability registry.

## Joining two commits

A waits for approval. The harness has accepted B behind A, but B has not entered the conversation. After A settles, a replacement must distinguish pending B from an input already incorporated into work, even without a caller key. It must not wait for C to arrive, let C overtake B or send B twice.

Use the native acceptance commit. Do not acknowledge work in a separate runtime queue. If the harness uses separate commits to hand off an input or decision internally, establish an identity its receiver recognizes before delivery. Reconcile lost confirmation with that receiver before retrying. If the outcome is unknown and redelivery is unsafe, block and expose the uncertainty. Safe refusal does not count as successful recovery.

## Reconciling partial commits

Authority belongs to a fact, not a component. Correlate the same work and operation before repairing a view. A native repair describes an interrupted log; it need not describe what a tool actually did.

| Evidence after replacement | Safe next action |
| --- | --- |
| Input accepted but not incorporated | Preserve it in the native queue. Advance it in order when eligible unless stopped. |
| A projection still shows queued, but incorporation is confirmed | Repair the view. Do not submit the input again. |
| Native turn interrupted, a committed wait is unresolved | Preserve the wait and block dependent actions. Do not publish a synthetic result as the outcome. |
| Confirmed native answer, no public outcome | Reuse the answer and finish outstanding obligations. Do not generate it again. |
| Cancellation committed first, native result arrives late | Retain the dispatch evidence and any confirmed result without restarting the work or replacing its canceled outcome. |
| Tool possibly dispatched, result unconfirmed | Apply the [same-call recovery rules](architecture.md#external-actions). Do not substitute a new call for the interrupted one. |
| Public outcome committed, native work remains | Never reopen the message. Check whether the remaining work is independently authorized before continuing it. |

## Interrupts without a second execution loop

**One driver advances the work.** An interrupt changes what that driver may do next. It does not transfer execution to a second scheduler. For example, A waits for a decision while B is queued. Resolving A must neither resubmit A as a follow-up nor require the caller to resubmit B.

- **The binding** enforces the host's access rules, matches the question and validates the reply. Project the same pending set and outcomes to reads, waits and streams. A decision receipt confirms the decision, not that the tool ran.
- **The harness or its native extension** commits at most one decision for that question, reconciles any [interrupted handoff](#joining-two-commits), checks current dispatch conditions and wakes eligible work. Preserve the execution, budget and input relationships across native turns. A wake must not become a public message, a model-visible user instruction or a second tool result. A waiting tool has not succeeded.

### Matching a response

1. **Observe.** Publish the confirmed question, its owner, safe prompt or summary and allowed response shape. Reuse a native ID if it identifies the same question unambiguously across replacement. Otherwise bind it to the operation and question. A connection request ID or tool call ID alone may be too short-lived or too broad. Seeing the same pending question in a snapshot and an event must not create a second request.
2. **Respond.** Check access, owner, question, action and payload. Reject invalid replies without consuming the wait. A recognized [retry](session-model.md#retries-and-identity-reuse) must match the original response. Reject conflicting reuse even if the native receiver would treat either payload as a duplicate. Refuse new responses to closed, superseded or canceled requests.
3. **Reconcile.** If confirmation is lost, distinguish the accepted decision from its delivery and the later tool result. A transport acknowledgment or a vanished prompt proves neither acceptance nor execution. Reconcile a pending delivery [before retrying](#joining-two-commits). Reconnecting a viewer must never answer a question.

### Tool re-entry

The harness or its integration supplies its native tool interaction context. Deliver the answer to that continuation. The host does not re-invoke the tool. A model asking a question through a dedicated tool is not evidence that arbitrary tools can suspend mid-call.

Distinguish **approval before dispatch** from **input inside a tool**. A tool can have done work before asking a question. Resuming an async function after process loss may require re-entering it from the beginning. Do not promise to restore its stack. The tool must make repeated setup safe or retain its own progress. Require [safe re-entry](architecture.md#external-actions) before invoking the body again.

Match each response to its specific question within the call. A later question can have the same schema. Preserve earlier answers or equivalent progress across another wait. If a changed question cannot be matched safely, stop rather than applying the next reply to the first compatible prompt. Refuse unsupported modes before relying on them; preserve any wait already confirmed.

## Advancing work

- **Admission and control.** Follow the [admission and steering rules](execution-model.md#admission-and-steering). Preserve queue order and the target of each steer. Refuse unsupported targeting before acceptance. A failed predecessor must not strand eligible follow-ups. Acknowledge [session cancellation](session-model.md#admission-and-control) only once a replacement will honor it; draining a running tool can take longer.
- **Requests and limits.** Apply [permitted settings](runtime-mutability.md#which-settings-apply) at their own boundaries. Document what a step consumes. Recover the [execution budget](execution-model.md#step-budget) across retries, native turns, waits and worker attempts. Keep prepared selections across worker loss even when a live update is refused. Retrying an unconfirmed attempt is distinct from starting a new step.
- **Dispatch.** Before starting or resuming an action, enforce current argument validation, required decisions, resources, isolation and authority. Cover initial dispatch, nested calls, approval wake, tool wake and replay. A prior check suffices only while still valid. Apply the [dispatch boundary](execution-model.md#recovery-contract) to each path. If required persistence fails, do not enter the tool.
- **Interrupts.** Preserve a required wait and the inputs it blocks before publishing it. An interrupted transition into a wait must never appear as success. Resolve only the matching request, restore remaining waits and deliver the decision to the original work. Losing a hook, process or connection does not remove the obligation.
- **Settlement.** Apply the [commit boundary](architecture.md#the-commit-boundary) before releasing dependent work as well as before reporting success. A placeholder, idle notification or internal stop is insufficient.

## Compatibility and observation

Follow the [recovery sequence](architecture.md#opening-and-recovering-an-instance) before allowing a native driver to mutate state or start work. Distinguish [caller, program and instance portability](portability.md#choosing-a-harness). Reusing the Agent API across harnesses does not imply migration of history or unfinished execution. An unreadable continuation or an empty foreign namespace is not a new instance.

Authorized inspection of confirmed state must not activate work. Keep [committed history](durability.md#durable-conversation) distinct from model context, including after compaction or fork. Derive reads, waits and streams from the same settlement rules. Apply the [session cursor](agent-api.md#follow-a-session) to public entries, even when one native event projects several results. A private placeholder or wake must not become a second public result.

Use native observation and retained history where possible. A consistent snapshot with a watch, or a subscription with a verified history boundary, can bridge replay and live delivery. Do not require a second durable event log.

Bound buffering per observer, including during replay. Coalesce replaceable progress or state updates only when the resulting view remains correct. Never silently drop committed entries, splice text across attempts or retain an unbounded set of seen IDs. If a viewer falls too far behind, end its stream with `stream_error` and allow [reconnection](operability.md#reconnect-without-sending-work). Release its subscriptions and buffers without canceling work or waiting for that viewer to drain.

## Native integrations

[Pi Durable](integrations/pi-durable.md) is the first reference candidate. [DSH](integrations/dsh.md) is an independent qualification candidate. Each document identifies native mechanisms and checks, not a support declaration. Apply the same guarantees where claimed without requiring identical capabilities or a shared execution protocol.

## Conformance cases

These cases refine the [durability matrix](durability.md#claim-to-test-matrix). Run a no-fault control and replace the worker without cleanup on either side of the relevant commit. Compare receipts, entries, actual model inputs and an independent destination log. Report results by [capability](#capability-requirements). An atomic commit with no intermediate failure window must show all-or-nothing behavior.

| Case | Boundary | Pass condition |
| --- | --- | --- |
| H1 | Fail admission before commit. Separately lose the response after commit | No phantom receipt on failure. A keyed retry finds the original input after response loss. |
| H2 | Kill the worker after the harness accepts B behind active A but before B is incorporated. Repeat with waiting A if supported. Separately admit a successor during stop cleanup. | Eligible work progresses without another submission. Later C cannot pass B. A confirmed stop covers only the inputs it targeted. |
| H3 | Lose acceptance confirmation, then interrupt recovery again after incorporation. Also lose confirmation at any separate native handoff. | With and without a caller key, recover the original B without caller redelivery. Verify one incorporation and one fixture action independently of model attempts. |
| H4 | Delay or fail the required dispatch commit. Crash inside a non-repeatable tool. For a replay-safe call compare retained and revoked authority on replacement. Cover wake and nested calls. | No entry before commit or after revocation. Retain the original call identity and possible dispatch even when re-entry is refused. |
| H5 | Stop after confirming a tool result; exercise native repair. For resumable programs, stop between two nested calls and again after the script result commits. | Reuse confirmed results without repeating calls. An incompatible replay cannot start fresh work under the old operation. |
| H6 | Disconnect a viewer, then separately replace the worker. Stop while establishing a shared wait; repeat with native repair before setup | No early terminal result or dependent action. Recover the wait or report the blocker. Preserve confirmed IDs and owners. Reads, waits and streams agree. A durable wait alone needs no live worker. |
| H7 | Retry a decision after commit and after native completion. Change the reply, reason or authenticated subject for the same interrupt ID. Test independent calls, joint prerequisites, revocation and successive same-schema questions | Reject conflicts. Only authorized actions run, once in the fixture. Each answer reaches its own question after replacement. Remaining waits stay visible. |
| H8 | Lose continuation confirmation. Interrupt recovery again after an inbox claim and before the next model request, with B queued behind A | Continue A once before B. No invented user prompt, lost B, duplicate dispatch or contradictory result for one call. |
| H9 | Stop immediately after cancellation returns. Deliver a late tool result | No new steps or revival. Preserve earlier dispatch evidence and confirmed results. Other sessions remain usable. |
| H10 | Stop between a final native answer and public settlement. Hold a required save and read each shared receipt | Finish the save and settlement without another model call. No conflicting overwrite or early success. Reads, waits and streams agree. |
| H11 | Queue B and steer A with S. Stop before incorporation and separately race A's final response | Incorporate S into A or cancel an accepted S without an entry if A ends first. Never deliver S to B. Race withdrawal of B with placement; an eligible survivor progresses without another submission. |
| H12 | Interrupt preparation, the first attempt and a retry. Repeat across turns, waits and limit changes | Check charge boundaries, settings and remaining steps against actual requests and actions. A new attempt does not reset usage. |
