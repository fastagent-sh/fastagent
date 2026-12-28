---
title: Agent durability contracts
status: proposed
---

# Agent durability contracts

> **Proposed behavior.** These are [product acceptance criteria](product.md#acceptance-criteria), not results for any released harness, backend, or deployment.

After a worker disappears, an authorized replacement must be able to identify the same agent, recover what FastAgent confirmed, and tell what can safely happen next. If a prerequisite is missing, stop the affected work and explain why. Never substitute a new agent, empty history, or blank workspace.

## Scope of a claim

Identify the instance, compatible definition and harness, retained data, execution location, and failures covered. A durable configuration must survive loss of the worker process **without shutdown hooks**, provided its durable resources survive. Claims about replacement on another host also require access to those resources independently of the original host. A client disconnect, a clean restart, a process crash, and loss of the worker's disk are separate tests.

- The deployment supplies durable resources and states retention, retry windows, and access limits. Expiring a retry key does not discard accepted work. Do not expire information needed by unfinished work without an explicit disposition.
- The runtime verifies [identity and authority](architecture.md#opening-and-recovering-an-instance) before exposing content or resuming. A matching ID alone cannot prove that a restored copy is current. A former owner cannot advance work after handoff.
- A commit makes a fact recoverable. An acknowledgment tells a caller about it. A crash can occur between the two. Recover from committed facts even when no caller saw the acknowledgment.

These contracts do not promise uninterrupted service, a recovery deadline, or survival of the loss of every durable copy. A refusal on missing storage is safe failure, not a successful recovery.

The [storage design](storage.md#what-must-survive) identifies which facts must survive together. Verify [backup restoration](storage.md#backup-move-and-restore) separately from process replacement.

## Durable Conversation

**Guarantee.** An authorized caller can reopen a session and read its retained committed entries in order, with stable IDs and the same content. A fresh session does not inherit the transcript. An explicit [fork](session-model.md#fork-and-delete) copies history, not authority to act.

**Prerequisites and ownership.** The deployment retains session data, including referenced content promised as readable. The harness preserves committed history and decides which entries enter the next model request. The host enforces access to that history.

**Commit and recovery.** Publish a durable entry only after it is recoverable. An accepted but queued message need not have an entry yet. A public entry keeps its identity, position, timestamp and data across live delivery, [cursor replay](agent-api.md#follow-a-session) and history reads. Resume strictly after the retained entry in that session. Reconnecting from an older cursor can repeat previously observed entries; consumers can deduplicate by ID within the session. Reading or replaying history must not dispatch tools.

**Failure and limits.** Reject an unknown, expired, or inapplicable cursor rather than skipping history. Report missing promised content rather than fabricating an empty result. Live text fragments, in-flight tool progress, the exact next model context, and application memory are outside this guarantee. Compaction cannot silently remove retained history or pending decisions.

## Durable Execution

**Guarantee.** Account for every accepted message from admission through its final outcome, including time spent queued or waiting without a worker. A replacement worker preserves the submission, [committed session settings](runtime-mutability.md#which-settings-apply) and [step usage](execution-model.md#step-budget), including across compatible program upgrades. An interrupt does not replenish the budget.

**Prerequisites and ownership.** The harness accepts input, distinguishes pending from incorporated work, and owns continuation, decisions, cancellation and settlement. The host establishes authority to run. The [tool recovery boundary](architecture.md#external-actions) covers calls the harness controls, not transactions inside a tool.

**Commit and recovery.** Apply the [commit boundaries](architecture.md#the-commit-boundary) before reporting progress. Resume from the [last confirmed fact](execution-model.md#recovery-contract). Reuse confirmed results. Unconfirmed computation may repeat and may produce different output. For a tool call, follow the [dispatch and recovery rules](execution-model.md#recovery-contract).

### Observable outcomes

The following observations describe the [Agent API](agent-api.md), not a required native storage format. All reads, waits, and streams must agree on committed outcomes for the same message. An internal loop ending is insufficient evidence of completion. A later observation must never reverse a terminal outcome.

| Observation | What the caller can rely on |
| --- | --- |
| Accepted | Recover the same message ID, session, input, and any supplied retry key. This does not imply the input has run. |
| `awaiting_approval` or `input_required` | Recover the pending requests, their owners, the continuation, and any outputs required to act on the requests. No dependent action proceeds without its required decision. |
| Decision accepted | Preserve the decision before advancing. A duplicate cannot advance work twice. Other requests may remain pending. Approval does not prove dispatch or success. |
| `completed` | Recover the outcome, any answer, and every output promised by completion. A tool-only success may have no text. No required decision is outstanding. |
| `incomplete`, `failed`, or `canceled` | Preserve the terminal disposition and previously confirmed work. Failure includes an error. A stop does not undo a dispatched call. |

**Shared work.** Each interrupt has one stable owner message and at most one accepted decision. Every message whose outcome still depends on the decision remains nonterminal. A waiting snapshot includes the full set blocking that message and each request's owning message ID. If the caller cannot see that set, refuse the observation rather than returning a partial set or hiding the wait. Resolve against the owner only. For each affected message, report `awaiting_approval` if its blocking set includes an approval, otherwise `input_required` for pending input. Recompute after each decision. Do not attach unrelated queued messages to the wait.

**Dispatch and settlement.** Check the decisions required by each operation. An independent approved action can proceed while another waits. A joint prerequisite must be explicit in application or harness policy; sharing a message or tool batch does not create one. Report all currently pending blockers, not hypothetical future requests. No message settles while its own blockers remain.

**Failure and limits.** Distinguish a refusal, an unconfirmed submission, an interrupted observation, and a failed message. If waiting fails after acceptance, preserve known recovery identifiers for the caller. If safe continuation is blocked, expose the last confirmed state, blocker, and remedy. Do not invent a terminal state while storage is unavailable. Recovery does not promise exactly-once external effects or preservation of process memory.

**Inspection.** Authorized operators must be able to distinguish a recovery blocker from a human wait or an unavailable worker. Show the last confirmed progress and any interrupted call without a confirmed result, including after cancellation or failure. Keep these [operational facts](operability.md#read-the-evidence-at-the-right-scope) separate from message status and available without live events or raw secrets.

## Durable Workspace

**Guarantee.** A replacement can access the files acknowledged as saved for the instance, including edits made where tools actually run. The guarantee applies until a subsequent covered change, authorized deletion, or declared retention limit. Sessions sharing the workspace can use those files without sharing conversation history.

**Prerequisites and ownership.** A deployment declares covered paths, execution location, save points, retention, and failure coverage. A tool-only agent need not request a workspace. The host verifies these bindings. The workspace provider confirms saves and restores the files. The harness must not advance past a required save without confirmation. Tools and applications own the meaning and consistency of edits. Enforce the configured instance and sandbox isolation on both save and restore.

**Commit and recovery.** At each [required save point](workspace.md#when-a-write-counts-as-saved), confirm that covered changes, including removals, can be recovered before publishing dependent progress. Reattach or restore them before dependent reads. A local tool returning success, a host-only upload, or a planned shutdown flush is insufficient evidence if the actual changes are still on disposable storage.

**Failure and limits.** On failed or uncertain save, do not advance the dependent commitment. On missing, stale, or unverifiable required output, block dependent work and identify what needs repair. Runtime synchronization must not overwrite newer confirmed work. No universal version history, atomic multi-file edits, or automatic merging of competing tool writes is required. See [workspace deployment choices](workspace.md#deployment-choices).

## Durable Environment

**Guarantee.** Re-establish the [execution capabilities](requirements.md#authoring-surface) the agent needs where its tools run. A replacement can provide a fresh environment.

**Prerequisites and ownership.** The deployment supplies compute, isolation, and credentials. FastAgent verifies the [actual binding](environment.md#where-to-check). Agents can [manage software dependencies](environment.md#agent-managed-dependencies) through authorized tools.

**Commit and recovery.** Check that the deployed tools and resources can support the saved work. Recheck affected resources and current authority on replacement or a relevant change before dependent dispatch. A recorded installation proves neither current availability nor permission to repeat it.

**Failure and limits.** If a required execution capability is missing or unverifiable, block dependent work and identify the requirement, location, and remedy without exposing secrets. Never weaken isolation. A script failing inside a working shell returns a tool error to the harness. Recovery does not promise the same machine, processes, caches, or installed packages.

## When contracts meet

For the [X Growth Agent](reference-agent.md#one-cycle-across-three-workers), the draft and video are required before publication. If a review depends on them, save them before publishing the interrupt. If the file save succeeds but the worker dies before recording progress, the files alone do not prove the step completed. Validate them against trusted evidence or stop. If publication succeeds but the receipt is lost, restoring an earlier draft does not make another publish safe.

These are ordering and recovery requirements, not a distributed transaction. A later failure to reopen an output must be reported as a recovery failure, not a rewrite of an earlier terminal outcome. Losing an acknowledged output under a covered failure violates the contract even when the loss is reported.

## Claim-to-test matrix

Use a deterministic model, a controlled tool, a log of tool-body entries outside the worker and a replacement process with no access to its memory. Pause on observable boundaries, not sleeps. Test the native path for each claimed configuration. For the Agent API, repeat the same cases through embedded and HTTP callers. Test both sides of the relevant commit, including loss of the reply and a second failure during recovery.

| Case | Inject or exercise | Independent pass condition |
| --- | --- | --- |
| C1 · History | Save one answer and a tool result, capture a cursor, append more, kill the worker, then reconnect and compact. | Compare retained entries and their order with the recorded sequence. No gap or new tool call. An invalid cursor fails explicitly. |
| C2 · Isolation | Start a fresh session and try the original IDs on an unauthorized instance. | No inherited entries, pending actions, or cross-instance disclosure. |
| E1 · Admission | Lose the first response, retry with the same key inside the window, then replace a worker with queued input. | One original submission, preserved queue order, no duplicate work. Conflicting reuse is refused. |
| E2 · Shared wait | Hold A in a tool, queue B, incorporate steer C where supported, then request two approvals. Replace the worker; resolve one twice. Repeat with structured input, a [compatible tool upgrade](runtime-mutability.md#acceptance-cases) and a [step limit reached during approval](execution-model.md#acceptance-cases) in separate trials. | No dependent message finishes early. Read, wait, and stream expose the same pending IDs and owners. One decision leaves the other pending. Check independent and jointly gated dispatch separately. B does not inherit them. No duplicate dispatch, lost decision or extra step after the limit. |
| E3 · Finality | Race cancellation with completion in both orders. Let a former worker finish late. | All later reads preserve the winning outcome. No stale commit or revival. Check the tool log separately for already dispatched actions. |
| E4 · Tool recovery | Kill inside a non-repeatable tool. Repeat after confirming a return value or error. Separately interrupt a replay-safe tool and revoke access before replacement. | Preserve possible dispatch in both interrupted cases. No re-entry without replay support or current authority. Reuse each confirmed result exactly. |
| W1 · Files | Save, edit, and delete [fixture files](workspace.md#acceptance-cases). Discard temporary disk after acknowledgment. Repeat with a reattached volume and a synchronized sandbox. | Verify contents and deletions where tools run. Delay an old sync until after a newer save; the newer files remain authoritative. |
| W2 · Partial save | Fail a required save or remove the saved video before restoration. | No false save or dependent success. No publish attempt. A missing confirmed file under a covered failure is a failed recovery. |
| ENV1 · Capabilities | Lose the required sandbox. Restore it first without a required executable, then without the script's module. Exercise [successful and failed repairs](environment.md#acceptance-cases). | Inspection identifies the unmet requirement and last confirmed progress without activation. No host fallback or dependent model call without the executable. With it, the harness receives the import error. Verify the computed result after repair or an explicit blocker without a fabricated measurement. |
| ENV2 · Authority | Check [consumer isolation](requirements.md#acceptance-cases) and revoke a required credential between workers. | Do not use a cached grant or disclose the secret. A newly authorized binding can proceed if the work remains recoverable. |
| A1 · Agent continuity | Run the [reference application](developer-experience.md#publish-and-measure-across-workers) and redeliver the measurement job within the retry window. | Verify one accepted measurement request and access to the saved script in a fresh session. The [application checks](reference-agent.md#what-to-verify) verify publication and computed rates separately. |
| A2 · Output and outcome | Kill after saving a file but before recording progress. Separately kill after committing completion but before returning it. | The file alone never proves completion. After the second crash the original terminal result and promised file are recoverable together without re-execution. |

Apply the [harness conformance cases](harness-contract.md#conformance-cases) at input, dispatch, control and settlement boundaries. Report the exact harness, backend, binding, resource configuration, failure injected, and observed outcome per case. Apply the [capability rules](harness-contract.md#capability-requirements) to separate positive cases from required refusals. Benchmark latency and overhead separately from correctness.
