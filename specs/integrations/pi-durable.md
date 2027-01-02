---
title: Pi Durable integration
status: proposed
---

# Pi Durable integration

> **Proposed qualification.** Pi Durable is the first reference candidate. Pi owns execution. Verify the actual registry, storage, configuration and public binding before claiming [durable or Agent API behavior](../harness-contract.md#capability-requirements).

## Native programs

Install [native extensions](../program-loading.md#what-the-author-supplies) in the registry used by the instance before work can resume. Preserve prompt sections, hooks, document access and tool tasks. Installing another extension with the same name can replace the first; check the effective registrations rather than counting successful installs. A hook required for dispatch must still apply after replacement.

The default distribution selects Pi without requiring a harness flag. Native applications pass their extension directly to the lifecycle operations in `@fastagent-sh/fastagent/pi`. Use the application's models and scoped clients. Verify shared module identity for signal tokens in the installed artifact, including a separately built extension. Equal package versions alone cannot establish this. Test the original pending tool after replacing the process.

Use native coding tools and an execution environment bound to the intended workspace. A Node system shell needs no extra sandbox unless required. Selectively project child variables rather than copying application credentials. Validate writer handoff even when a command outlives the worker. Releasing a harness is not proof that a borrowed connection or child process has stopped.

Use the effective registry to determine the tools available to each native request. Verify [caller-specific permissions](../runtime-mutability.md#which-settings-apply) separately. A tool that uses `api.commit` depends on native execution even if its arguments match another tool schema.

## Storage access

Validate the [instance binding](../storage.md#default-local-database) before opening a native store that may run migrations. Give Pi exclusive use of its SQLite writer while it owns the connection. Use Pi documents and native commits for work associations. A separate SQL call on that connection is not part of Pi's commit protocol. Coordinate snapshots with the owner at a transaction boundary. An incarnation prefix and a counter restored from the same snapshot cannot alone prevent [reference reuse](../storage.md#references-after-restore).

For [non-activating inspection](../operability.md#inspect-work-without-activating-it), holding scheduling is insufficient. Pi's `Harness.open(..., { readOnly: true }, ...)` suppresses task recovery, but the storage opener can still run migrations. Verify both boundaries. Read an existing identity without minting one. Combine native submissions with any required wait and queue records before reporting public status.

## Admission and placement

For the Agent API, map a Pi conversation to a public session and a submission to an input receipt. In one `conversation.commit`, check the target and any existing request. Only for new work, call `conversation.admit` and associate the submission with the receipt. Pi documents can hold additional information such as original input metadata. Treat the ID inside the callback as provisional. A failed commit must not populate a public success cache.

- Compare keyed retries with the original [admission](../execution-model.md#admission-and-steering) before applying new settings, checking capacity or starting work. A request ID match alone does not prove equivalent content.
- For a [keyed first invocation](../storage.md#first-invocation-without-a-session-id), a Pi session-scoped document family can link the request to its conversation and submission across conversations in one instance. `submissionByRequest` alone needs a conversation ID. Pi requires `admit` before table writes in its commit. If conversation creation commits first, keep that conversation private until admission commits its visibility and receipt. Ownerless status alone cannot establish visibility.
- Derive queue membership from submissions and incorporation from placement and run inputs. Verify that the native inbox preserves order across a wait and advances eligible work after failure or abort without another caller. A successful wake request alone does not prove progress. Never substitute busy rejection for requested queuing.
- A busy conversation is not a particular run. Even `whenIdle: "reject"` with `whenBusy: "steer"` can admit input during a final response that Pi places in the next run. Offer targeted steering only if the integration can bind **placement** to the intended work. Otherwise refuse it before admission. A post-placement check is too late.

Keep execution links and outstanding decisions out of a fork's inherited authority. Preserve only the [history and settings the fork should inherit](../session-model.md#fork-and-delete).

## Waiting inside the original run

For an approval before dispatch, use a `ToolTask` gate that can sleep on a signal. A tool needing structured input can park at a supported tool boundary. Neither case requires a synthetic user prompt. A tool that has already acted must preserve its own progress before waiting; waking is not permission to repeat its earlier actions.

1. Associate the public interrupt with the native task, the specific question, the operation and the messages it blocks. Reuse that association on repeated gate evaluation. Confirm the wait and required review files before publication. Do not infer approval from a sleeping task alone.
2. Authenticate the responder. Match the owner and question, validate the response and preserve one decision. Use a native signal in the decision commit when possible; otherwise [reconcile the handoff](../harness-contract.md#joining-two-commits). An early or duplicate signal does not establish that the question was pending, the caller authorized or the payload equivalent. A task may ask several questions. A closed task alone does not prove which decision won.
3. Check the decisions [required by this action](../durability.md#observable-outcomes). Independent parallel calls may proceed separately; a sequential call may ask only after the first finishes. No later argument rewrite may silently change an approved operation. A missing gate cannot implicitly approve a pending request.

A tool that parks twice can carry progress in its checkpoint and use a distinct signal key for each question. Match the task and key to the **current question** before signaling. Pi can accept a signal for a key the task is not waiting on. A task ID alone cannot identify the question.

A Pi decision document and `tx.signal` can commit together. A `duplicate` delivery does not distinguish an identical reply from a conflicting one. Terminal tasks need not retain signal values. Preserve enough evidence for [response matching](../harness-contract.md#matching-a-response) through the retry window, including after task completion.

A wake at a sleeping `beforeTool` gate re-enters the call checks. A tool waking from its own park can instead enter `execute` with saved arguments and a checkpoint. Replay after a committed intent can also call `execute` directly when both replay policies allow it. Neither path can rely on a fresh `beforeTool` call.

Enforce the [dispatch checks](../harness-contract.md#advancing-work) at the last point controlling each path, including nested calls. Before re-entry, validate the saved arguments against the current tool and check current authority even when replay is safe. If validation fails, block before the tool body. If the integration cannot enforce a required check, decline that execution mode.

## Code Mode

Use Pi's native `createCodemodeExtension` with an approved sandbox and tool set. Enable only the intended capabilities, including any model helpers. Distinguish tools offered to the model from those callable by scripts when [checking the caller](../runtime-mutability.md#which-settings-apply). Pi can journal results for replay, reattach nested calls by key and commit the script result with its conversation-scoped `store()` changes. Use the native as-of document for [historical forks](../storage.md#program-state). Do not mirror it in a separate session store.

Check replay compatibility separately from the ability to read saved values. A changed Code Mode version can prevent an unfinished script from continuing while a committed result remains usable. Surface the interruption and retain earlier dispatch evidence and confirmed results. Never restart the whole script to work around a refused replay. Switching from an existing scratchpad to a new native document requires [verified conversion](../storage.md#backup-move-and-restore) or explicit refusal.

## Recovery and publication

Open for inspection without scheduling work. Before `resume()` or any operation that can enable scheduling, verify ownership, resources, required extensions and unresolved controls. Reopening can reevaluate sleeping gates. Checking the registry after work starts is insufficient.

Derive the public wait from the confirmed question and its task and run associations. On reopen a stored sleeping gate can already appear pending for reevaluation. A placed submission alone would look running. Keep the human wait visible until its disposition is known. Do not count a parked task or its queued followers as active compute just because their submissions are unsettled.

Reuse confirmed tool results. Even without [live settings](../runtime-mutability.md#which-settings-apply), verify the selection actually sent on retries across replacement. A retry that uses updated settings for an already prepared request does not satisfy that rule.

Count `maxSteps` in Pi tool rounds (`maxTurns`). Pi charges one round when the batch enters the run, before its calls execute. Parallel calls share that charge. A text-only final answer adds no tool round. Check the [remaining allowance](../execution-model.md#step-budget) before another round of generation, including after a trusted policy change or run replacement. A parked call resumes within its charged round. A native continuation can start a fresh run counter. Carry forward the remaining execution budget or refuse the continuation; never grant a fresh allowance.

A submission can settle before `afterRun` work finishes. Do not use native `done` alone to release [dependent work](../architecture.md#the-commit-boundary) or confirm required saves. Unrelated background tasks need not delay settlement.

For a session stop, verify the recorded stop and every affected submission before acknowledgment. Conversation abort's withdrawn inputs alone need not include the active submission. For [narrower controls](../operability.md#intervene-in-the-intended-work), native submission withdrawal can withdraw queued input; `already_placed` cannot authorize aborting the run. Aborting a task alone can leave a steer in the inbox for the next run. Any supplementary control writes must share the [handoff protection](../storage.md#write-ownership) of the native work. Project committed entries and submission outcomes through the same settlement rules for reads and watches. Watch deltas are transient. Use native paging and compaction; a compacted context must not replace public history. Do not drive scheduling through a wait helper on a read-only path. Check compaction actually applied, not just that a task ended.

## Integration checks

Apply [H1–H12](../harness-contract.md#conformance-cases) by [capability](../harness-contract.md#capability-requirements). In particular:

- Throw after provisional admission. Then commit, lose the response and retry after replacement. Only the committed case retains both receipt and submission.
- Hold the final model response and attempt a targeted steer. Verify refusal or correct incorporation or cancellation, with no entry in the next run.
- With `maxSteps: 1`, run two tools in one batch and require another generation to answer. Verify both results, no second generation and `incomplete` with `max_steps`, including across a native continuation. With two rounds allowed, verify the final answer. Park on the last allowed tool round. Replace the worker, repeat with a missing gate, and race duplicate decisions with cancellation. Verify the task, action log, remaining budget and every dependent message.
- Repeat with a tool parked inside `execute` and with a replay-safe call interrupted after intent. Change the schema or revoke access before restart. Verify zero new tool-body entries, not merely an eventual error.
- Fail or abort a run with a pending queue. Admit another input after the stop commits but before the old run exits. Replace the worker. Verify the exact stopped IDs and that eligible successors progress without another caller.
