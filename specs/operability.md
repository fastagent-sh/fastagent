---
title: Agent operability
status: proposed
---

# Agent operability

> **Proposed contract.** This defines what an operator must be able to establish. It adds no message status, inspection endpoint or management protocol.

**What happened to my request, what is stopping it, and what can I safely do next?** Start with the original instance and receipt. If the reply was lost, follow the [original request scope](session-model.md#retries-and-identity-reuse). The latest session or a new invocation cannot answer that question.

## Who needs to act?

| Person or application | Decision | Evidence needed |
| --- | --- | --- |
| Caller following a request | Keep observing, redirect or cancel? | Its message, confirmed progress and the scope of the proposed action. |
| Reviewer | Answer this request? | The outstanding interrupt, what it covers and which work depends on it. |
| Agent or application developer | How should the program handle the interruption? | The affected step and what the tool reported, if anything. |
| Host operator | Restore a resource, replace a worker or leave it alone? | The intended instance, current execution authority and the specific prerequisite that failed. |

These are responsibilities, not built-in roles. One person can have several. Permission to inspect work does not grant permission to answer, cancel, read another session or access credentials. Check the target and current authority again [when applying a control](agent-api.md#control-the-right-work).

## Read the evidence at the right scope

For the [X Growth Agent](reference-agent.md), publishing A needs review. A follow-up B is queued in the same session. Another session C is analyzing a previous post. A worker can be busy with C, become idle or disappear without changing what A needs. B has no decision of its own.

| Question | Evidence | What it cannot establish |
| --- | --- | --- |
| What work is confirmed? | [Message outcome](domain-model.md#observable-state), committed entries, tool results or interruptions, pending decisions and queue dependencies. | A `running` receipt does not prove progress. A completed reply does not prove a business outcome. |
| What is happening now? | Live model or tool activity for this session, when available. Host activity accounting covers the worker's scope. | An open stream, silence or activity elsewhere does not establish progress on this message. |
| Can this worker continue the work? | Host evidence of availability and [recovery checks](architecture.md#opening-and-recovering-an-instance) for the selected program, authority and resources. | A reachable service does not prove readiness for a particular action. A failed connection does not prove the worker stopped. |

Use the same facts as execution and settlement. Do not maintain a second status machine or require a telemetry backend. A host need not expose infrastructure details to a service client.

Distinguish **confirmed work**, **live observations** and **what is unknown**. If a current read fails, identify any earlier observation as last known, including its scope and available reference. Never present a cached wait as permission to act. If no trustworthy observation is available, report that limitation. Do not infer an empty queue, completion or a lost worker. Separate reads need not form an atomic snapshot; refresh conflicting observations before recommending action.

## Inspect work without activating it

**Can I see what happened if the program cannot start?** Given authorized access to the intended instance, readable retained state and a compatible reader, the host must be able to inspect confirmed work without loading the agent program. A missing model key, plugin or execution sandbox must not hide an otherwise readable receipt.

An authorized local reader can run once and exit. Remote access needs a reachable service, which the application or platform can provide independently of the worker. Neither requires an always-on agent.

- **Running instance.** Use the authorized owner's native reads or [Agent API reads](agent-api.md#submit-wait-and-reconnect). Work may advance independently. A read must not wake a suspended execution. A route that starts a worker on demand is not a non-activating inspection path.
- **Stopped instance or refused activation.** A trusted host can read a consistent [storage view](storage.md#reading-and-retaining-state) using the integration that understands the retained format. No definition, provider login or live registry is required. If direct access conflicts with a writer, use the owner, an identified snapshot or report contention. Never take over to inspect.
- **Unavailable evidence.** Authorize the read and [verify the target](instance-opening.md#production-identity-checks) before disclosure. Refuse an ambiguous or unauthorized target without revealing its contents. Missing storage, an unsupported format or an incomplete view cannot establish an empty history. A failed remote read does not authorize local fallback.

For an original receipt, report the last confirmed disposition, progress and any outstanding control or queue dependency within the caller's scope. Use the [same settlement rules](durability.md#observable-outcomes) as the worker. A native turn can end while the public message waits for approval. No local activity does not mean all work finished. Report a previous observation or snapshot as such. Distinguish derived repair records from committed outcomes. With partial evidence an operator may report verified facts and identify the gap, or refuse the read. Never return a partial diagnosis as a [complete pending set](agent-api.md#shared-typescript-interface).

Apply the same rules to [CLI reads](agent-api.md#cli), including session and interrupt listings. Do not call `loadAgent()` to inspect stopped work. Verify the [storage opener](storage.md#reading-and-retaining-state) as well as the harness: disabling scheduling does not prevent a schema migration. If no safe path exists, explain the limitation and the next safe action.

Inspection must not import author modules, construct tools, refresh provider grants, run setup or repair, consume decisions or dispatch work. Storage access and caller authentication still apply. Keep [package inspection](program-loading.md#source-and-package), execution readiness checks and content export separate from a status read.

## Reconnect without sending work

**Do I need the result of one request or the history of a session?** Keep the message receipt for the first and the last applied entry ID for the second. Neither requires the original connection.

| What the caller needs | How to recover it |
| --- | --- |
| One request | Read `messages.get(id)` or attach `messages.events(id)` across decisions. Both are non-activating. For a lost input receipt, [look up the key with its original selector](session-model.md#retries-and-identity-reuse). A queued input can be canceled without ever producing a user entry. |
| A session timeline | Resume [session events](agent-api.md#follow-a-session) from the last entry applied to this instance and session. Save the cursor with the applied update. If E2 arrived but only E1 was applied, reconnect from E1. Merge repeated entries by ID. |
| Current activity or a decision | Refresh the session snapshot and the affected message. Replace any partial reply with the current draft, or clear it if absent. Use the committed answer when available. A changed pending set need not add a history entry. |

For example, a reviewer can miss one of two approvals while disconnected. The history cursor may still be current even though only one question remains. Use the current pending set, not a count of notifications. After worker replacement, unconfirmed text can change; appending the new answer to the old draft can display a reply the agent never gave.

Keep observations independent. Ignore late updates from a connection the caller has replaced. A lost stream means the view may be stale, not that the work failed. Recheck the original target and access before reconnecting. If a cursor is refused, explain the gap and reload authorized retained history if available. Never silently skip to live data.

## Diagnose a failure

**Which operation failed, and what was already confirmed?** Identify the affected request or control, the last confirmed step and the evidence for the failure. Distinguish an observed cause from a hypothesis. An operator must be able to make this distinction without parsing provider prose or enabling tracing.

| Where progress stopped | What to establish | Who can act |
| --- | --- | --- |
| Startup or recovery | Which prerequisite or compatibility check failed? Was the instance [already created](instance-opening.md#interrupted-creation)? | The host repairs the binding or deployment before attempting activation on the same instance. |
| Submission | Was this attempt explicitly refused, accepted, or left unconfirmed? | The caller follows the [admission rules](execution-model.md#admission-and-steering). A refusal of a later attempt says nothing about a previous lost reply. |
| Observation | Which receipt or applied cursor is still valid? | The viewer [reconnects](#reconnect-without-sending-work). A failed lookup does not settle the message. |
| Execution | Did the harness retry a model request, record a tool error, reach a limit or settle the message as failed? | The harness owns attempts within the [remaining budget](execution-model.md#step-budget). A program may handle a tool error and still answer. A recognized retry retrieves a terminal outcome without restarting work. |
| Control | Did the intended decision, update or stop commit, and what was its scope? | The authorized caller checks that target. A lost acknowledgment does not establish that the control failed. |

**Did the write commit?** On a write error, `commit` describes only this attempt at the requested Agent API operation. Keep the original selector separate from any resolved session ID. For example, an automatic submission can return a session ID without changing its key-only lookup scope. Preserve the supplied or generated key and authorized receipt IDs.

| `commit` | What to do |
| --- | --- |
| `not_applied` | This attempt did not commit. Address the refusal and check that the original intent and target still hold. |
| `unknown` | The write may have committed. Check the original scope without sending work. A missing reply, a timeout or an unreadable response alone cannot justify a resend. |
| `applied` | The write committed, but a later step such as observation failed. Use the receipt or inspect the affected state. Do not repeat the write to recover the reply. |

Read failures, stored execution errors and delivery errors describe different events. Preserve known admission evidence when observation fails after a write. Neither an HTTP status nor a retry hint proves commitment. `Retry-After` describes timing only.

- Address the cause of a failed read, then read the original target again. If a receipt is known, prefer lookup over resending input.
- Never automatically resend an uncertain mutation. Inspect first. If the application chooses to retry a supported keyed operation within its [retry scope](session-model.md#retries-and-identity-reuse), preserve the original intent, target and key and check current access.
- Never repeat a session-wide cancellation to find out whether it worked. If A stopped and B arrived later, a second [cancel](session-model.md#admission-and-control) can stop B. Likewise, reapplying an old setting can overwrite a newer choice. A fresh control requires a fresh decision.

## Choose a safe next action

Identify the affected work, the last confirmed progress and any known obstacle to execution. Suggest only actions supported by that evidence and the caller's authority. If the cause is unknown, say what to check next. Respect [diagnostic privacy](architecture.md#shutdown-and-diagnostics) and do not reveal protected predecessor details to explain a queue.

- **Human decision pending.** A can wait normally without an active worker. Show the [current pending set](durability.md#observable-outcomes) to an authorized reviewer. Direct B's caller to follow B, not to resubmit it. A confirmed answer settles that decision only.
- **Cannot reach the service.** Reconnect to the intended instance. The host verifies the worker and write authority before takeover. Starting a replacement can advance work; it is not a way to inspect it.
- **Activation refused.** A missing required binding can prevent recovery while A still needs review. Report the failed prerequisite separately, retain the original receipts and [repair the binding before startup](execution-model.md#recovery-contract). A tool reporting an application error during execution is a different condition.
- **Tool interrupted.** Identify the call and whether a result was confirmed, even after cancellation. Distinguish a recorded tool error from a missing result. The [program decides](architecture.md#external-actions) what that means for its business task.

## Intervene in the intended work

**What else will this stop?** A is answering, S is a correction to A, and B is a separate follow-up in the same session. Even the *first* request to stop A can arrive after B starts. A recent read or a retry key cannot prevent that race.

| Intent | Scope |
| --- | --- |
| Stop watching | End this wait or subscription. The worker can continue. |
| Redirect A | [Steer A](execution-model.md#admission-and-steering) while it is active. Never deliver S to B if A ends first. |
| Deny a tool call | Resolve the specific approval. A can still answer, and B keeps its place. |
| Withdraw B before use | Remove only the still-queued input. If already incorporated, refuse to withdraw it. |
| Stop the answer to A | No general per-message stop. Only a narrower native operation that can prove its scope may stop shared work, including incorporated S, while leaving B eligible. |
| Stop all work in this session | [Cancel the session](session-model.md#admission-and-control), including B if still outstanding when the stop commits. |

The last three intents are distinct. Only the session-wide stop is required. If an integration offers narrower controls, use the original message ID and check its relationship to the work **when applying the control**. Require authority over the full affected scope. Refuse a stale or unsupported target without acting on its successor. Do not offer “Stop this reply” by reading A and then canceling its session.

A receipt identifies the affected work. Verify the [outcome](execution-model.md#completion-and-control) on the original messages. After a lost reply, inspect what is known; a later cancellation status alone need not identify which operator acted. [Old references after restore](storage.md#references-after-restore) must never control unrelated work.

## Replace a worker without canceling work

Closing a listener ends access through that service. It need not stop a worker used by the host. For worker shutdown, stop admission on that worker. The host may allow a bounded time for work to finish. Expiry can interrupt an attempt; it does not cancel accepted input. A human wait need not resolve for shutdown to finish.

**Default for exclusive resources: stop, then start.** Allow a short service interruption. Prepare the replacement first, withdraw readiness and stop admission on the old worker, then allow bounded shutdown. Establish that old writers can no longer commit conflicting work, including children and pending uploads. Only then activate the replacement against the intended resources and restore traffic once ready. Draining requests or losing readiness does not release [write ownership](storage.md#write-ownership).

**Rolling replacement** requires verified coordination. Starting a new worker before stopping the old one can deadlock a rollout if readiness requires a lock held until the old worker exits. Permit overlap only when the deployment can transfer admission and enforce write ownership at every affected destination. A replica count of one or a single-node volume mount does not establish either guarantee. Qualify uninterrupted availability separately from durability.

To keep work offline, the host must also prevent reactivation. Restarting with a [compatible program](runtime-mutability.md#which-program-runs) can advance eligible work before the first read. It cannot supply a missing decision, undo a stop or reset a limit. Neither a durable pause switch nor a public resume operation is required.

## What wakes the work?

A checkpoint can make work recoverable on the next authorized activation without ensuring that activation will happen. State what triggers execution after a decision, an idle stop or a worker lifetime limit. For example, a decision can be committed just before compute expires. A receipt lookup must never trigger execution.

Claim unattended continuation only with a verified way to wake a compatible worker and advance eligible work without another user request. Use native harness wake information and existing application or platform triggers. Do not add a second scheduler or resubmit the input.

## Check service health

A probe answers a question about **one serving path now**. Keep public probes cheap and free of work details. They must not activate an instance, repair storage, refresh credentials or run test prompts.

The default standalone HTTP service exposes two probes outside the Agent API. Embedded applications can use equivalent checks on their existing server.

- **Liveness** (`GET /health`): return 200 when the process can respond. The host decides whether to restart it.
- **Readiness** (`GET /ready`): return 200 only when accepting traffic for the advertised service. While the listener is up but admission is unavailable, return 503, including during drain. Use this check for traffic routing and deployment verification.
- **Work progress:** inspect the original message and confirmed steps separately. Waiting for a human is not a process failure, and neither probe proves that work advanced.
- **Availability to this caller:** can the caller reach the intended instance and perform the requested operation? A successful read proves neither write access nor capacity for another request.

For example, a reviewer can read A while B cannot start. A worker can be busy with C without advancing either. Check [activity and confirmed progress](#read-the-evidence-at-the-right-scope) on the original work. Only [recovery checks](architecture.md#opening-and-recovering-an-instance) can establish whether a replacement can continue it. A failed probe alone never grants write authority.

## Interpret usage and context

**Count a reported use once, where it occurred.** A model attempt, an accepted message and a [budgeted step](execution-model.md#step-budget) are different units. A failed attempt and a successful retry can each report usage within one step. Two messages sharing the answer do not double either report. Looking up a receipt, replaying an entry or reusing a confirmed result adds nothing.

| View | What it measures |
| --- | --- |
| Session usage | Reports from this session's own work, including reported retries and compaction calls. A [fork](session-model.md#fork-and-delete) starts at zero even when it inherits context. |
| Instance usage | Cumulative recorded usage across the instance. Session deletion does not refund it. A narrower retention window or incomplete coverage must be apparent to the reader. |
| Context usage | An estimate for a particular model context, not cumulative consumption or a guarantee that the next request fits. Invalidate stale estimates after compaction. Do not pair an old count with a new model window as a fresh measurement. |

Use native reports and aggregates; no separate usage ledger is required. Preserve confirmed figures across worker replacement, including usage published on retained entries. Count distinct reports on failed or canceled work when available. If a response is lost, identify the gap in coverage. Do not infer consumption from dispatch or repeat work to fill a gap.

Separate model and tool reports. `inputTokens` includes cached input: cache reads and writes are subsets. Add input and output only when both totals are known for the same scope. Keep [partial reports](agent-api.md#shared-typescript-interface) such as an input count without an output count or a tool cost without token counts. For 100 input (36 cached reads and 4 writes) and 10 output, report 110, not 70 or 150. Omit unknown or incomplete USD cost; preserve a known free price as zero. Mark coverage complete, partial or unknown according to the evidence. Do not imply a global transactional snapshot or a provider invoice. A catalog outage must not erase reported usage.

## Diagnose without depending on telemetry

An authorized operator should be able to follow a request across workers using its instance, session and message references. Use the relevant interrupt or call reference to narrow a failure. Keep attempts distinguishable when reporting retries. A trace can span several messages or cover only part of one. Trace context grants no authority and cannot identify a retry.

Reuse the application's logger and standard OpenTelemetry conventions where applicable. Follow [safe diagnostics](architecture.md#shutdown-and-diagnostics). Prefer operation, duration, outcome and error category when reporting a call. Keep instructions, inputs, outputs, tool payloads and arbitrary error text out of default logs and traces. Keep per-request identifiers out of metric labels. Restrict correlation data to the authorized audience.

Export is optional. Validate explicit configuration locally. Never require collector availability for readiness, admission, execution, settlement or recovery. Bound buffering and shutdown waits. Report known drops locally without relying on the failed exporter. Missing spans must not trigger retries of the work.

## Operational checks

Apply the [capability rules](harness-contract.md#capability-requirements) to each part of a case. Test supported behavior and required refusals separately. For example, check session cancellation without steering and recovery without an exporter. Compare embedded and authenticated HTTP observations with independent worker, model and tool records.

| Case | Exercise | Independent check |
| --- | --- | --- |
| O1 · Scope | Observe A waiting alone, then B queued, then C active and settled. Replace the worker and answer A. | A retains the same interrupt, B its own receipt and position. C changes worker activity without owning A's wait. Track active work again during delivery. |
| O2 · Availability | Disconnect access while the worker remains available. Separately kill a worker during a model request and after a decision commits but before dispatch. | The caller cannot deduce worker loss from either connection failure. Compare with host evidence. Recover the original accepted message without submitting it again. Where unattended recovery is claimed, verify progress without caller polling, new input or manual activation. |
| O3 · Blocked recovery | With A waiting and B queued, remove a required binding on replacement. Restore it, then activate. | Identify the failed check without exposing its value. No dispatch or decision consumption on refusal. Recover both receipts and the outstanding decision. |
| O4 · Cancellation after dispatch | Hold a tool reply and cancel. Vary internal writes without changing the visible result. Repeat with a replay-safe call and revoke access before replacement. | Verify the stopped IDs against the original receipts after replacement. Retain evidence of possible dispatch. Never infer rollback, redispatch the call or revive the message on a late reply. |
| O5 · Stopped instance | Stop with A waiting, B queued, C mid-request and D settled. Remove the program and execution credentials. Repeat with a broken import and compare CLI and host reads. | Find the same receipts, pending request and queue. Distinguish C from D without claiming a live worker. Compare the view with persisted records, excluding synthetic closures from committed outcomes. No author imports, provider refresh, repair or dispatch. Check for writer acquisition, renewal and handoff requests during the read, not just an unheld lease afterward. Verify later activation separately. |
| O6 · Missing evidence | Remove required wait records, use an unsupported version, then try missing, wrong and unauthorized targets. | No initialization, migration, unauthorized disclosure or false absence. Distinguish a verified instance with no visible sessions from a missing target. Check that a missing target gains no database, registration or lease row. |
| O7 · Concurrent read | Resolve A while reading its pending set. Repeat with a busy writer and with an older snapshot. | No contradictory result for one observation, forced handoff or stale authorization. Distinguish contention and historical evidence from current state. |
| O8 · Lost stream | Drop two viewers during a reply, replace the worker and produce a different answer. | Recover the original receipt and committed entries without new input. Show only the committed answer, without a stale draft prefix. Do not require replay of live fragments. |
| O9 · Cursor boundary | Compare history, live delivery and replay after each entry in a multi-tool approval round. Disconnect after receiving E2 but before applying it. Commit more work during replay. | Resuming from E1 includes E2 exactly once. Test absent, matching and newer SSE headers against the [cursor rules](agent-api.md#follow-a-session). Reject conflicting header and query positions. For valid resumes, same IDs, order, timestamps and data without gaps or overlap at handoff. |
| O10 · Missed controls | Disconnect before a partial decision and separately before canceling queued input. | Recover the remaining questions and stopped messages even if no entry was added. Do not answer again or rely on replaying `done`. |
| O11 · Independent viewers | Pause one viewer, detach another and keep a third current through a burst and sustained lag. Separately compare message-only and session access during a shared wait. | Bound buffers, signal gaps and verify the other viewer, tool log and outcome. On initial read and reconnect, disclose no unrelated data. Return a complete authorized wait or refuse that view. |
| O12 · Lost acknowledgment | Drop or delay input before delivery, lose a reply after commit, or interrupt observation after a known receipt. Replace the worker. Include a same-key input in another scope. | Check only the original scope. No work starts from the read. A miss before delivery leaves acceptance uncertain. Preserve known acceptance after an observation failure. Retry only with continuing intent inside the window; verify one admission and one fixture dispatch. |
| O13 · Lost control response | Lose a cancel response for A, admit B and reconnect. Inject a connection reset and a retryable server error after commit through each supported client and intermediary. Also lose a settings update response before a newer update. | Inspection preserves B and the newer settings. Count requests at the destination. No implicit repeat of either control. |
| O14 · Error scope | Contrast a tool error followed by an answer with a terminal model failure after internal retries. Look up each receipt and repeat the keyed input. | Retain the tool error and the actual message outcomes. No new attempts on a terminal retry, even for a transient cause. |
| O15 · Refusal or delay | Refuse input behind a human wait and separately at queue capacity. Interrupt observation of accepted work. | Identify the blocking condition within scope. No input on refusal, no loss of accepted work, and no automatic approval or change of queue policy. |
| O16 · Target changes | Delay the first control for A until B starts. Race withdrawal of B with incorporation. Repeat without authority over the affected work. | Narrow controls affect only their original targets or are refused. No escalation from withdrawal to stopping shared work. Contrast an explicit session stop that includes B. |
| O17 · Shared answer | With B queued, stop before and after S joins A. Kill immediately after acknowledgment. | Check the exact IDs and new model inputs after replacement. No revival or stray S. Only a session-wide stop includes B. |
| O18 · Competing decisions | Race approval with denial and separately with cancellation. Hold a dispatched tool past the stop. | One decision at most. Check its receipt, actual dispatch and final disposition separately. A late result cannot advance stopped work. |
| O19 · Worker handoff | Close only the listener, then compare draining, deadline expiry and abrupt loss with a request in flight, a follow-up and an independent wait. Attempt takeover during drain and after release. | Readiness withdrawal alone cannot enable conflicting writes. Verify admission, both receipts, attempts and the original question. Recover without resubmission or an implicit decision. |
| O20 · Service scope | Probe a listener with the advertised API disabled, then with and without caller access, while waiting, busy and shutting down. Launch a replacement with the wrong binding. On managed compute, compare a parked approval alone with background work after the request ends. | Verify live but not ready when admission is disabled. A successful launch followed by failed activation must not pass rollout verification. Distinguish caller access and work progress. Only actual background activity warrants a busy signal. No work or protected detail from probes. |
| O21 · Attempt usage | Compare independent reports for a failed attempt, retry, shared answer, canceled call and lost response. Replace the worker and replay receipts. | Count each confirmed report once. Show any coverage gap. No inferred charge for the missing response or extra step charge for a retry. |
| O22 · Usage scope | Fork, switch models, compact, reopen and delete the source. Mix positive, zero and missing prices within one model. Include an input-only report and a known tool cost without tokens. | Compare retained entries, session and instance reports. Preserve known figures without invented zeros, empty rows or unsupported totals. No duplicated history, stale context ratio, implicit refund or partial cost presented as complete. |
| O23 · Missing telemetry | Recover after worker loss without traces. Where supported, repeat with a pending decision and with export blocked, refused or interrupted. | Follow the same messages without an exporter. Check diagnostic fields with synthetic sensitive values on success and failure. For export, verify bounded buffering, local loss signals and unchanged work. Compare model calls, receipts and usage after reopening with and without the collector. |
