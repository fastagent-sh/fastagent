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
| What happened to a tool call? | The native dispatch record and any confirmed result for that call. A repair notice is not a result returned by the tool. |
| What may callers observe as final? | The [settled disposition](durability.md#observable-outcomes) of each message, after accounting for outstanding decisions, required saves and controls. A native result can suffice when it establishes all of these facts. |

Each fact has one authority. Indexes, caches and public views may be rebuilt from it. If native evidence suffices, do not require a second durable copy. If it does not, retain only the missing facts and their association with the work. See [choosing the commit](storage.md#choosing-the-commit) and [write ownership](storage.md#write-ownership). This contract prescribes no common session format, event log, checkpoint API or execution store.

## Capability requirements

| Scope | Obligation |
| --- | --- |
| Required | Preserve identity, admission, input order, confirmed progress, recovery, cancellation, observation and settlement for accepted work. |
| Conditional | When the program or deployment requires a capability, or the integration accepts its use, honor the entire contract. Examples include tool execution, interrupts, step limits, live settings and durable files. |
| Optional | Targeted steering and manual compaction may be unavailable. Refuse unsupported operations before they change work. Once supported, their guarantees apply. |

Apply these rules to every acceptance case and matrix, per harness, backend and binding:

- Verify required behavior and every supported capability with positive cases. A missing required behavior disqualifies the integration.
- For an unavailable capability, test explicit refusal. Reject a known unmet program or deployment requirement before activation or admission. Refuse an unsupported optional operation without changing work. Neither refusal passes a positive case.
- If a case combines capabilities, still test the supported parts. For example, verify queue recovery without steering, then test that unsupported steering is refused.
- A replacement cannot downgrade an accepted obligation. Preserve the work and report any blocker.

### Code Mode

A harness may let the model write a program that calls tools and returns selected results. The harness or its extension owns the language, tool discovery, program execution, nested calls and any replay. FastAgent binds the permitted resources and accounts for the work. Running a program does not grant access to a shell, workspace, credentials or additional tools.

Qualify batching, in-flight recovery and [durable scratchpad values](storage.md#program-state) separately. An application that requires a particular language, isolation boundary or retention guarantee needs a compatible integration. Reject known mismatches before use. Do not silently substitute another execution environment or require every harness to support the same program.

Check [callability for the actual caller](runtime-mutability.md#which-settings-apply) and apply the [dispatch rules](#advancing-work) to each new call, including one reached after replay. Reusing a confirmed result is not a new dispatch. If a nested call needs an [interaction](#interaction-capabilities) the integration cannot preserve, refuse that call before the dependent action. Stopping the program does not undo calls already made.

### Interaction capabilities

**The harness owns the interaction. FastAgent exposes the request and delivers the response.** An application chooses how to present it and who may answer. The integration uses the harness's native protocol, or a harness-specific extension, to meet the public contract. The shared runtime never reconstructs a tool's call stack.

Qualify each supported interaction by what happens **after the original worker disappears**:

| Native behavior | What FastAgent can infer |
| --- | --- |
| A callback waits for a reply, or a client can reconnect to a live driver | The question is reachable now. Neither establishes a recoverable wait. |
| A question remains answerable after the tool finishes | A later answer may be new input. It does not authorize an action or resume that tool. |
| The same work remains blocked and a replacement can apply the answer to it | A candidate for a durable interrupt, subject to the identity, decision and recovery checks below. |

Assess pre-dispatch approval and structured input independently. Supporting a single call does not establish support for concurrent questions, successive questions or arbitrary in-tool suspension. A notification, optional suggestion or model question in a finished answer does not by itself put a message into a waiting status.

If a tool discovers a need for interaction only at runtime, fail the unsupported request explicitly before publishing a wait or performing the dependent action. Never substitute a live-only callback, automatic approval or unrelated follow-up. If a confirmed wait cannot be resumed, keep it and report the blocker. These checks require no public capability registry.

## Joining two commits

For example, A waits for approval and B is queued. After A settles, a worker delivers B to the harness and disappears before recording the handoff. The replacement must distinguish an undelivered B from an already accepted B, even without a caller key. It must not wait for C to arrive, let C overtake B or send B twice.

For runtime-to-harness delivery, use one commit where possible. Across separate commits, establish a stable delivery identity before sending. The receiver must recognize it even if the sender loses the confirmation. Reconcile with the receiver before retrying, including when delivering decisions. If the outcome cannot be established and redelivery is unsafe, stop and expose the uncertainty. Safe refusal does not count as successful recovery.

## Reconciling partial commits

Authority belongs to a fact, not a component. Correlate the same work and operation before repairing a view. A native repair describes an interrupted log; it need not describe what a tool actually did.

| Evidence after replacement | Safe next action |
| --- | --- |
| Accepted input, confirmed not delivered | Deliver it in order unless stopped. |
| Sender still shows queued, receiver confirms incorporation | Repair the association. Do not deliver again. |
| Native turn interrupted, a committed wait is unresolved | Preserve the wait and block dependent actions. Do not publish a synthetic result as the outcome. |
| Confirmed native answer, no public outcome | Reuse the answer and finish outstanding obligations. Do not generate it again. |
| Cancellation committed first, native result arrives late | Retain the dispatch evidence and any confirmed result without restarting the work or replacing its canceled outcome. |
| Tool possibly dispatched, result unconfirmed | Apply the [same-call recovery rules](architecture.md#external-actions). Do not substitute a new call for the interrupted one. |
| Public outcome committed, native work remains | Never reopen the message. Check whether the remaining work is independently authorized before continuing it. |

## Interrupts without a second execution loop

**One driver advances the work.** An interrupt changes what that driver may do next. It does not transfer execution to a second scheduler. For example, A waits for a decision while B is queued. Resolving A must neither resubmit A as a follow-up nor require the caller to resubmit B.

- **FastAgent** enforces the host's access rules, matches the question and validates the reply. Confirm at most one decision using [authoritative evidence](#responsibility-and-authority), which may be entirely native. Project the same pending set and outcomes to reads, waits and streams. A decision receipt confirms the decision, not that the tool ran.
- **The integration** connects the decision to the correct native operation. It reconciles any interrupted handoff, enforces current dispatch checks and wakes eligible work. Prefer a native wait and inbox. If delivery must be deferred, retain the accepted input once and use the [original delivery identity](#joining-two-commits). Do not maintain another runnable copy after native acceptance.
- **The harness** drives the next tool or model step. Preserve the original execution, budget and input relationships even if the harness needs another native turn. An internal wake must not become a public message, a model-visible user instruction or a second tool result. A tool result that means “waiting” must never appear as success.

### Matching a response

1. **Observe.** Publish the confirmed question, its owner, safe prompt or summary and allowed response shape. Reuse a native ID if it identifies the same question unambiguously across replacement. Otherwise bind it to the operation and question. A connection request ID or tool call ID alone may be too short-lived or too broad. Seeing the same pending question in a snapshot and an event must not create a second request.
2. **Respond.** Check access, owner, question, action and payload. Reject invalid replies without consuming the wait. A recognized [retry](session-model.md#retries-and-identity-reuse) must match the original response. Reject conflicting reuse even if the native receiver would treat either payload as a duplicate. Refuse new responses to closed, superseded or canceled requests.
3. **Reconcile.** If confirmation is lost, distinguish the accepted decision from its delivery and the later tool result. A transport acknowledgment or a vanished prompt proves neither acceptance nor execution. Reconcile a pending delivery [before retrying](#joining-two-commits). Reconnecting a viewer must never answer a question.

### Tool re-entry

The harness or its integration supplies the tool context behind `api.requestInput()`. The shared runtime routes the answer; it does not invoke the tool again. A model asking a question through a dedicated tool is not evidence that arbitrary tools can suspend mid-call.

Distinguish **approval before dispatch** from **input inside a tool**. A tool can have done work before asking a question. Resuming an async function after process loss may require re-entering it from the beginning. Do not promise to restore its stack. The tool must make repeated setup safe or retain its own progress. Require [safe re-entry](architecture.md#external-actions) before invoking the body again.

Match each response to its specific question within the call. A later question can have the same schema. Preserve earlier answers or equivalent progress across another wait. If a changed question cannot be matched safely, stop rather than applying the next reply to the first compatible prompt. Refuse unsupported modes before relying on them; preserve any wait already confirmed.

## Advancing work

- **Admission and control.** Follow the [admission and steering rules](execution-model.md#admission-and-steering). Preserve queue order and the target of each steer. Refuse unsupported targeting before acceptance. A failed predecessor must not strand eligible follow-ups. Acknowledge [session cancellation](session-model.md#admission-and-control) only once a replacement will honor it; draining a running tool can take longer.
- **Requests and limits.** Apply [live settings](runtime-mutability.md#which-settings-apply) at their own boundaries. Document what a step consumes. Recover the [execution budget](execution-model.md#step-budget) across retries, native turns, waits and worker attempts. Retrying an unconfirmed attempt is distinct from starting a new step.
- **Dispatch.** Before starting or resuming an action, enforce current argument validation, required decisions, resources, isolation and authority. Cover initial dispatch, nested calls, approval wake, tool wake and replay. A prior check suffices only while still valid. Apply the [dispatch boundary](execution-model.md#recovery-contract) to each path. If required persistence fails, do not enter the tool.
- **Interrupts.** Preserve a required wait and the inputs it blocks before publishing it. An interrupted transition into a wait must never appear as success. Resolve only the matching request, restore remaining waits and deliver the decision to the original work. Losing a hook, process or connection does not remove the obligation.
- **Settlement.** Apply the [commit boundary](architecture.md#the-commit-boundary) before releasing dependent work as well as before reporting success. A placeholder, idle notification or internal stop is insufficient.

## Compatibility and observation

Follow the [recovery sequence](architecture.md#opening-and-recovering-an-instance) before allowing a native driver to mutate state or start work. Distinguish [caller, program and instance portability](portability.md#choosing-a-harness). Reusing the Agent API across harnesses does not imply migration of history or unfinished execution. An unreadable continuation or an empty foreign namespace is not a new instance.

Authorized inspection of confirmed state must not activate work. Keep [committed history](durability.md#durable-conversation) distinct from model context, including after compaction or fork. Derive reads, waits and streams from the same settlement rules. Apply the [session cursor](agent-api.md#follow-a-session) to public entries, even when one native event projects several results. A private placeholder or wake must not become a second public result.

Use native observation and retained history where possible. A consistent snapshot with a watch, or a subscription with a verified history boundary, can bridge replay and live delivery. Do not require a second durable event log.

Bound buffering per observer, including during replay. Coalesce replaceable progress or state updates only when the resulting view remains correct. Never silently drop committed entries, splice text across attempts or retain an unbounded set of seen IDs. If a viewer falls too far behind, end its stream with `stream_error` and allow [reconnection](operability.md#reconnect-without-sending-work). Release its subscriptions and buffers without canceling work or waiting for that viewer to drain.

## Native integrations

[Pi Durable](integrations/pi-durable.md) can commit an input and its public association together and park a native task. [DSH](integrations/dsh.md) can reconstruct the inbox and model history from session events, with explicit persistence barriers where a durable fact is required. Both must honor the same observable boundaries; neither needs to implement a second copy of the Agent API.

## Conformance cases

These cases refine the [durability matrix](durability.md#claim-to-test-matrix). Run a no-fault control and replace the worker without cleanup on either side of the relevant commit. Compare receipts, entries, actual model inputs and an independent destination log. Report results by [capability](#capability-requirements). An atomic commit with no intermediate failure window must show all-or-nothing behavior.

| Case | Boundary | Pass condition |
| --- | --- | --- |
| H1 | Fail admission before commit. Separately lose the response after commit | No phantom receipt on failure. A keyed retry finds the original input after response loss. |
| H2 | Accept B behind active A; stop before B reaches the harness | Once eligible, B runs without another submission. Later C cannot pass it. Repeat with waiting A if supported. |
| H3 | Lose delivery confirmation; interrupt recovery again | With and without a caller key, one incorporation and one fixture action for B. |
| H4 | Delay or fail the required dispatch commit. Crash inside a non-repeatable tool. For a replay-safe call compare retained and revoked authority on replacement. Cover wake and nested calls. | No entry before commit or after revocation. Retain the original call identity and possible dispatch even when re-entry is refused. |
| H5 | Stop after confirming a tool result; exercise native repair. For resumable programs, stop between two nested calls and again after the script result commits. | Reuse confirmed results without repeating calls. An incompatible replay cannot start fresh work under the old operation. |
| H6 | Disconnect a viewer, then separately replace the worker. Stop while establishing a shared wait; repeat with native repair before setup | No early terminal result or dependent action. Recover the wait or report the blocker. Preserve confirmed IDs and owners. Reads, waits and streams agree. A durable wait alone needs no live worker. |
| H7 | Retry a decision after commit and after native completion. Change the reply under the same key. Test independent calls, joint prerequisites, revocation and successive same-schema questions | Reject conflicts. Only authorized actions run, once in the fixture. Each answer reaches its own question after replacement. Remaining waits stay visible. |
| H8 | Lose continuation confirmation. Interrupt recovery again after an inbox claim and before the next model request, with B queued behind A | Continue A once before B. No invented user prompt, lost B, duplicate dispatch or contradictory result for one call. |
| H9 | Stop immediately after cancellation returns. Deliver a late tool result | No new steps or revival. Preserve earlier dispatch evidence and confirmed results. Other sessions remain usable. |
| H10 | Stop between a final native answer and public settlement. Hold a required save and read each shared receipt | Finish the save and settlement without another model call. No conflicting overwrite or early success. Reads, waits and streams agree. |
| H11 | Queue B and steer A with S. Stop before incorporation and separately race A's final response | Incorporate S into A or cancel an accepted S without an entry if A ends first. Never deliver S to B. |
| H12 | Interrupt preparation, the first attempt and a retry. Repeat across turns, waits and limit changes | Check charge boundaries, settings and remaining steps against actual requests and actions. A new attempt does not reset usage. |
