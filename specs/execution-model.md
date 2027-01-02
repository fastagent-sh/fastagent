---
title: Agent execution model
status: proposed
---

# Agent execution model

> **Proposed contract.** This defines what FastAgent must preserve across interruptions. It adds no operations, identifiers, or statuses to the [released Agent API](../docs/agent-api.md).

An **execution** is a unit of work that an agent instance can resume as a whole. It starts when the agent takes accepted input for processing and ends when the harness commits its terminal disposition. A worker can stop, a decision can take days, and another worker can finish the same execution.

**The harness accepts work.** Acceptance is the first durable commitment to account for that input, including time in a queue. The harness must be able to identify what is pending, what progress is confirmed, what prevents continuation or how the work ended. A gateway that receives an event earlier owns its delivery until then. An Agent API receipt reports native acceptance; it cannot precede it.

## Where one execution ends and another begins

The test is whether the agent continues unfinished work or takes on new work. Neither a network request nor a change of worker decides this.

| Event | Effect on work |
| --- | --- |
| A caller submits an ordinary message | Acceptance makes the message durable. Taking it for processing starts an execution. It may wait in a queue or be canceled before it starts. |
| A caller sends a steering message | Once accepted, it has its own receipt. If incorporated at a supported step, it joins the active execution and can share its answer. |
| A reviewer resolves a pending interrupt | The decision belongs to the existing execution. It is neither a new user message nor a new execution. |
| A model call retries, a tool runs, or a replacement worker resumes | The same execution continues. A worker attempt is one worker's effort to advance it. |
| A caller retries with the same key and target within the [retry window](session-model.md#retries-and-identity-reuse), reconnects, or reads history | Return the existing work or its outcome, or refuse if unavailable. Do not run it again. |
| An application requests more work after a terminal outcome | A new submission can start a new execution, even in the same session and for the same business task. |

For the [X Growth Agent](reference-agent.md#one-cycle-across-three-workers), workers 1 and 2 share **one** execution: create the draft, then publish. The application's six-hour schedule holds no execution open. Worker 3 takes the measurement request and starts **another** execution on the same instance. A redelivery within the retry window with the same target and key must not start a third.

## Messages and sessions

A **message** tracks one accepted submission. It answers “what happened to my input?” An execution answers “what work must resume together?” Multiple messages can share a continuation without losing their individual identities or outcomes.

```text
Session A receives M1 (research), M2 (follow-up), then M3 (steer).

Execution 1: take M1 → incorporate M3 → wait for input → resume → answer M1 and M3
Execution 2:                                                     take M2 → answer M2
```

An execution through the message API stays in one [session](session-model.md), including when `invoke` selects or creates it for the caller. An event from a scheduler can use this same path. A trusted host can use a native program without this API. That does not introduce a sessionless submission path in the API.

In the [proposed interface](agent-api.md#shared-typescript-interface), one message ID locates the submission on the same instance. It is not a handle to cancel every input that shares its execution. A business task can span many executions and remains application-defined.

## Admission and steering

- **Refused:** no input accepted. For example, `whenBusy: "reject"` on a busy session leaves no queued message. A missing response or `unconfirmed` error is not evidence of refusal.
- **Accepted:** the [acceptance commit](architecture.md#the-commit-boundary) precedes acknowledgment. Within the [retry window](session-model.md#retries-and-identity-reuse), retrying the same request with its key must find the same message or refuse if retired, even if the first request also created a session. A retry may observe a later status.
- **Queued:** preserve pending input and its admission order across replacement. Ordinary follow-ups wait their turn. They must not become steering instructions during recovery.
- **Steering:** `messages.steer(id, input)` targets only the execution currently processing that message. Refuse an inactive target or a harness that cannot enforce the target. Never interpret this instruction as an interrupt response or an ordinary follow-up. Its input is content, not an implicit prompt invocation or skill activation.

Acceptance gives a steer its own message ID. At the next supported step, confirm the target still owns the work and record incorporation with the steering message's entry. A queued steer has not yet been applied. If the target finishes before incorporation, settle the steer as `canceled` without an entry. Within the retry window, a keyed retry must return the original steering message before checking whether the target is still active. Never retarget the instruction.

**Withdrawal** is an optional control on an input that has not been incorporated. Serialize withdrawal against incorporation. Only the winner can take effect. Do not treat an arbitrary settled status as evidence of withdrawal, invent a user entry or abort shared work. A stopped or withdrawn input must not strand remaining eligible work.

The target [conflict rule](architecture.md#failure-boundaries) would refuse reuse of a request key with different input. Today `messages.send` returns the original message when the same key is reused with different content in the same session. Changing this behavior requires separate Agent API review.

## Step budget

The harness defines the unit and the point at which it counts as consumed. For a finite limit check `max(0, maxSteps - consumedSteps)` before allowing another step. Preparing a request or rejecting a proposed step alone consumes nothing. Make the charge recoverable when the integration enters its unit and before it dispatches the work that unit covers. A replacement must distinguish a retry of that step from a new one.

The budget belongs to the execution. Once charged, a step remains charged while waiting. A decision, steer, retry, native continuation, new turn or worker replacement cannot refund it or charge it twice. Parallel tools in the same step share its charge. See the [Pi](integrations/pi-durable.md#recovery-and-publication) and [DSH](integrations/dsh.md#native-boundaries) counting rules. `maxSteps` is not a portable limit on model requests, tool calls or cost.

A limit belongs to the trusted program or host, never a [session patch](runtime-mutability.md#which-settings-apply). If a native policy supports changing a limit, it changes the allowance, not the count. Raising 20 to 50 after 12 steps leaves 38. Lowering it to 10 leaves zero. Finish accounting for the current step, including any required decision. If an answer is complete, settle it normally. If more steps are needed but none remain, report `incomplete` with `reason: "max_steps"` without starting another step. Raising the limit later cannot revive a terminal message.

## Recovery contract

The host establishes authority to run against the intended resources. The harness owns incorporation, execution, control and settlement. Its continuation is the [evidence needed to advance the same work](harness-contract.md#responsibility-and-authority), not a prescribed serialization format. A binding can associate a public receipt with native work but must never drive a second copy of it.

On replacement, use the [instance recovery checks](architecture.md#opening-and-recovering-an-instance) and the last confirmed progress:

| Last confirmed fact | What the replacement must do |
| --- | --- |
| Input accepted but not taken | Preserve its identity, place and disposition. Do not ask the caller to resubmit. |
| Work started | Recover the inputs taken, [committed settings](runtime-mutability.md#which-settings-apply), any prepared request's selection, recorded results and consumed steps. Restart alone cannot change the remaining budget. |
| Waiting for input or approval | Restore all outstanding requests, their owners, and the messages still waiting on them. No live worker is required. A decision only resolves its matching request. |
| Decision accepted but not yet acted on | Preserve the decision. Continue only if the work remains eligible, without asking again or advancing twice. Check current authority before dispatch. |
| Cancellation committed but cleanup or settlement unfinished | Honor the stop before any further dispatch. Finish accounting for affected inputs without resuming them. |
| Interrupted tool call with possible dispatch but no confirmed result | Follow the [same-call recovery rules](architecture.md#external-actions). |
| Terminal outcome committed | Return each affected message's own recorded outcome. Never restart the execution, even if the original caller missed the response. |

The harness defines its **steps** and where it can confirm progress. FastAgent does not prescribe one step per model or tool call. Unconfirmed computation may run again and produce different output. Recovery must reuse confirmed results, not regenerate them from the transcript.

Checkpoint execution before dispatch. A native step or batch record suffices if recovery can identify the affected calls and tell that dispatch may have occurred. This applies to replay-safe calls too. Safe replay permits [re-entry under current authority](architecture.md#external-actions); it does not prove the previous attempt never ran. Refuse an execution mode that cannot preserve this evidence.

If a resource required for recovery is temporarily unavailable, preserve the last confirmed state and explain the blocker and next safe action. If safe continuation is impossible, record failure against the original input with the reason and any interrupted calls when storage permits. Losing track of an accepted input is not a valid interruption outcome. A blocked recovery is not a successful completion or an implicit cancellation. A [missing module in an agent's script](environment.md#agent-managed-dependencies) is a tool error, not by itself a recovery blocker.

## Completion and control

For the Agent API, project [message statuses](domain-model.md#observable-state). Apply the [shared-work settlement rule](durability.md#observable-outcomes) before publishing any terminal result. Reaching a limit can end work as `incomplete`; a follow-up is new work. A denied approval can still lead to a useful answer. Ending an execution says nothing about whether the application's longer objective is complete.

The [wait limit](agent-api.md#submit-wait-and-reconnect), a disconnected stream, and a client abort affect observation only. Order a [stop](session-model.md#admission-and-control) against incorporation, decisions, dispatch and settlement. Exclude work that settled first. Acknowledge only after the stop survives worker loss, even if cleanup is still running.

If cancellation wins, reject new decisions and prevent further dispatch for that work. An earlier approval remains recorded but cannot authorize a continuation after the stop. Preserve evidence of calls already dispatched. Late results cannot revive the work. A stop neither retracts those calls nor proves their code has exited.

## Acceptance cases

Apply the [capability rules](harness-contract.md#capability-requirements) through embedded and HTTP callers with a controllable harness. Compare message IDs, committed entries, outcomes, and an independent tool log. Do not infer execution boundaries from the number of model calls.

1. Lose the first acceptance response before the caller knows the session ID. Retry with the same key. Observe one session and one submission. Separately verify that refusal records no work.
2. Hold M1 in a tool, queue M2, then steer with M3. Incorporate M3 and replace the worker. M1 and M3 retain distinct receipts and share the answer. M2 runs afterward. Repeat with M1 reaching its limit before incorporation: M3 must be visibly canceled without reaching M2.
3. Stop once before an interrupt is resolved and once after the decision commits. Recover the same wait or continue from the recorded decision respectively. A duplicate decision cannot dispatch the tool twice.
4. Replace the worker after a confirmed step with one step left. Verify the result is reused and the remaining limit is unchanged. An incompatible harness must refuse recovery without consuming work.
5. Compare [recovery of an interrupted call](durability.md#claim-to-test-matrix) with a distinct, authorized call using identical arguments. Verify dispatch counts by call identity, not by argument equality.
6. Race cancellation with completion in both commit orders. Reopen the instance. Only the winning outcome remains, other sessions are unaffected, and a late response cannot revive canceled work.
7. Finish publication, then deliver the measurement job twice. Verify one publication and one logical measurement. Repeat in the original session to show that new work does not require a new session.
8. Use a fixture counting one logical model step with its tool batch. Set `maxSteps: 2` and script three tool rounds followed by an answer. Pause for approval on round two. Compare uninterrupted, approved and reopened-then-approved paths: two requests, two tool actions, no third request, same message ends `incomplete`. Where trusted host policy allows, repeat with the limit raised to four while waiting: two more steps remain, enough to finish. Under that policy, separately lower it below the count and verify no further step starts.
