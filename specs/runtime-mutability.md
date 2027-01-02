---
title: Runtime mutability
status: proposed
---

# Runtime mutability

> **Proposed contract.** These rules apply to source and packaged agents. They do not change the [released SDK](../docs/embedding.md) or [development server](../docs/quickstart.md).

**Load one coherent program per activation.** Compatible releases can change behavior without changing agent identity. Settings change only at safe boundaries.

## What can change and when

| Change | When it takes effect |
| --- | --- |
| Program instructions, templates, packaged skills, tools, MCP declarations and defaults | Together when the host activates the instance with a [new program version](domain-model.md#program-upgrades). |
| Sandbox and provider configuration, storage bindings and [instance environment values](requirements.md#deployment-and-delivery) | At instance activation. Resources can be acquired or reconnected [on demand](environment.md#where-to-check). |
| Session settings | Title immediately; execution changes when idle or at a [verified safe boundary](#which-settings-apply). |
| Execution progress, tool results, waits and decisions | As work advances, subject to the [commit boundaries](architecture.md#the-commit-boundary). |
| Steering, cancellation and interrupt decisions | At their respective [control boundaries](execution-model.md#completion-and-control), including while work is active or waiting. |
| Working files, generated programs and installed packages | As tools change them, subject to [workspace](workspace.md) and [environment](environment.md) guarantees. |

## Which program runs

Editing source or publishing a package does not change the loaded program. Lazy reads of program instructions and skills must agree with that program's tools. A host can activate one instance with a fresh module graph without restarting its process or changing other instances. A workspace file does not become a trusted instruction or a registered tool by virtue of its name.

A replacement uses a compatible deployed program for queued and unfinished work. Developers maintain compatibility with existing application data and pending operations. FastAgent preserves [confirmed progress](execution-model.md#recovery-contract) without pinning a package to each message or retaining old builds. If the harness cannot read a continuation, a required tool is missing or saved arguments no longer validate, stop before the affected action, preserve state and report the incompatibility. If compatibility is unknown, keep the affected continuation blocked, identify what to restore and leave independent work available where safe. A matching tool name, argument schema and signal type cannot establish compatibility.

For example, a bug fix to a refund tool can ship while a refund awaits approval. The updated tool can honor the same decision. If the change alters what the reviewer would authorize, the application must not apply that decision to the changed operation. It can decline the action or request a new decision through the harness. The application or integration establishes compatibility before resumption can dispatch. The runtime cannot infer business equivalence from a code diff.

### Software rollback

Rolling back selects earlier software against **current** instance state, files, decisions and authority. Apply the same compatibility checks as for an upgrade, including changes made since that release last ran. Preserve incompatible work and report what must be repaired. Never implicitly restore an older database, workspace, approval or grant. [State restore](storage.md#backup-move-and-restore) is a separate operation.

Stopping or removing compute does not authorize cancellation, instance retirement or data deletion. Require separate authority for each, including when a platform couples teardown to volume deletion.

## Which settings apply

A successful `sessions.update` commits one change. Omitted fields stay unchanged; `null` clears a title or returns to inheritance. Store explicit selections even when identical to current defaults. Recompute inherited values from host and program defaults. An invalid or unsafe patch changes nothing. Updates neither start work nor restart requests.

| Field | Boundary |
| --- | --- |
| Title | Any time. Does not change execution or identity. |
| Model (`provider/modelId`) and thinking level | Idle by default. Permit a live change only where the native integration proves ordering against preparation, retry and recovery. Otherwise report contention. |

Queuing an input does not freeze settings. An allowed change affects the next unprepared request. A request already in preparation keeps its complete model selection, endpoint, thinking level, instructions and offered tools across retries and worker loss. Recheck authorization separately. If these commitments cannot be preserved, explain the interruption or block the dependent work rather than substituting a model.

Instructions, tools and [step budgets](execution-model.md#step-budget) belong to the trusted program or host. Never expose them as session patches or replenish spent steps on replacement.

**Check the actual caller.** A direct model call must name a tool offered to that model request. A nested call must be allowed by the harness for the calling tool or program, even if the model cannot call the target directly. Neither visibility nor callability grants authorization.

Before accepting a new call for dispatch or approval, verify the tool is still enabled for that caller. If removed, return a tool error without dispatch. Changing selection does not cancel a dispatched call or erase a pending interrupt. Recheck [current authority](#what-stays-current) before dispatch, including after approval.

## What stays current

Settings are not grants. Check current authority and isolation before dependent actions, even after approval. The host or integration must bind the intended external account. If it cannot do so, block the affected action. A past decision or a cached token alone cannot establish current authority.

Apply changed static deployment inputs through [safe worker replacement](operability.md#replace-a-worker-without-canceling-work) by default. Recreate a container when necessary: editing an environment file and restarting the same container may leave old values in use. Verify the effective account and access at the consumer, not just the configuration file.

A provider can [refresh credentials independently of work recovery](storage.md#credentials-and-recovery) and an MCP client can reconnect without changing the program. The runtime need not offer in-place secret updates, manage external authorization lifecycles, or keep streams connected across worker replacement.

## Acceptance cases

Use a scripted model, controlled pauses and an independent tool log. Repeat for each [supported capability](harness-contract.md#capability-requirements), loading from source and from a built package.

1. **Coherent program.** Share a program between two instances. Edit instructions, a skill and tool code while one is busy. Both keep the original program. Activate only one with the new release; only that instance sees all three changes.
2. **Live settings.** Hold A in a tool and queue B. Change the title. Verify an unsafe combined patch fails atomically. Where live model changes are supported, race both orders against preparation, then retry across worker loss. Inspect the actual provider requests: one coherent selection per prepared request, new settings only on subsequent preparations.
3. **Upgrade while queued.** Admit B on version 1. Start a worker on version 2 without access to the old package. B runs under version 2 with its original ID, queue position and committed session overrides. No resubmission is needed.
4. **Approval across replacement.** Deploy a compatible tool change while approval is pending. Repeat after the decision commits but before dispatch. Recover the same interrupt or decision and verify one authorized action by the new implementation. Repeat with incompatible saved arguments: report the mismatch and record zero dispatches. Apply the same [dispatch checks](harness-contract.md#advancing-work) to nested calls, tool wake and safe replay. Inspect tool-body entries before any external effects. Repeat with identical names and schemas but changed action semantics; block before use and resume with a verified compatible release.
5. **Current authority.** Change a static grant. Compare a restart retaining the old environment with a replacement that actually receives the new credential for the same account. Verify subsequent access uses the new binding. Repeat with access revoked or the wrong account bound: no dependent action, no fallback to old credentials, and no lost progress.
6. **Tool selection.** Remove a tool while the model is generating a call to it. Verify an error and zero dispatches. Repeat after dispatch and after parking for approval. The former finishes normally; the latter retains its interrupt. Revoke access before approval and verify zero dispatches even if approved. For nested calls, offer only the program tool to the model. Verify an authorized program can call its bound lookup, a direct model call to that lookup fails, and disabling the binding prevents a new nested call.
7. **Rollback.** Commit a decision, fail an upgrade and resume with compatible older software using a rotated grant. Then commit state the old release cannot read. Refuse unsafe rollback, restore compatible software and check the same records, files and one authorized action. No grant or decision reverts.
