---
title: Runtime mutability
status: proposed
---

# Runtime mutability

> **Proposed contract.** These rules apply to source and packaged agents. They do not change the [released SDK](../docs/embedding.md) or [development server](../docs/quickstart.md).

**A loaded definition is immutable. Session settings are live.** Deploying a new version changes the agent's behavior, not its identity.

## What can change and when

| Change | When it takes effect |
| --- | --- |
| Program instructions, templates, packaged skills, tools, MCP declarations and defaults | Together when the host activates the instance with a [new definition](domain-model.md#program-upgrades). |
| Sandbox and provider configuration, storage bindings and [instance environment values](requirements.md#deployment-and-delivery) | At instance activation. Resources can be acquired or reconnected [on demand](environment.md#where-to-check). |
| Session settings | At the [next applicable boundary](#which-settings-apply), even within the current execution. |
| Execution progress, tool results, waits and decisions | As work advances, subject to the [commit boundaries](architecture.md#the-commit-boundary). |
| Steering, cancellation and interrupt decisions | At their respective [control boundaries](execution-model.md#completion-and-control), including while work is active or waiting. |
| Working files, generated programs and installed packages | As tools change them, subject to [workspace](workspace.md) and [environment](environment.md) guarantees. |

## Which program runs

Editing source or publishing a package does not change a loaded definition. Lazy reads of program instructions and skills must agree with that definition's tools. A host can activate one instance with a new definition without restarting its process or changing other instances. A workspace file does not become a trusted instruction or a registered tool by virtue of its name.

A replacement uses the deployed program for queued and unfinished work. Developers maintain compatibility with existing application data and pending operations. FastAgent preserves [confirmed progress](execution-model.md#recovery-contract) without pinning a package to each message or retaining old builds. If the harness cannot read a continuation, a required tool is missing or saved arguments no longer validate, stop before the affected action, preserve state and report the incompatibility.

For example, a bug fix to a refund tool can ship while a refund awaits approval. The updated tool can honor the same decision. If the change alters what the reviewer would authorize, the application must not apply that decision to the changed operation. It can decline the action or request a new decision through the harness. FastAgent matches decisions to interrupts; it does not compare code or require policy versions.

## Which settings apply

A successful `sessions.update` commits one change to the session. Reads and recovery must reflect it. An update neither starts work nor restarts a request. Resolve session overrides over deployment and program defaults. Reject an invalid update without applying a subset.

| Setting | Effect of a committed update |
| --- | --- |
| Title | Visible immediately. Does not affect execution or identity. |
| Model, thinking level, session instructions and offered tools | Apply when preparing the next model request, including after a tool result or interrupt. A request already in preparation keeps its selection, including retries of that request. |
| `maxSteps` | Apply at the next [step budget check](execution-model.md#step-budget), preserving steps already consumed. |

Order an update racing with request preparation before or after that boundary. Each request sees a complete selection. Queuing input does not freeze settings. Reopening restores the latest committed settings without reconfiguring an already prepared request or silently substituting a different model for an unavailable selection.

**Check the actual caller.** A direct model call must name a tool offered to that model request. A nested call must be allowed by the harness for the calling tool or program, even if the model cannot call the target directly. Neither visibility nor callability grants authorization.

Before accepting a new call for dispatch or approval, verify the tool is still enabled for that caller. If removed, return a tool error without dispatch. Changing selection does not cancel a dispatched call or erase a pending interrupt. Recheck [current authority](#what-stays-current) before dispatch, including after approval.

## What stays current

Settings are not grants. Check current authority and isolation before dependent actions, even after approval. The host or integration must bind the intended external account. If it cannot do so, block the affected action. A past decision or a cached token alone cannot establish current authority.

A provider can [refresh credentials independently of work recovery](storage.md#credentials-and-recovery) and an MCP client can reconnect without changing the program. The runtime need not offer in-place secret updates, manage external authorization lifecycles, or keep streams connected across worker replacement.

## Acceptance cases

Use a scripted model, controlled pauses and an independent tool log. Repeat for each [supported capability](harness-contract.md#capability-requirements), loading from source and from a built package.

1. **Coherent program.** Share a definition between two instances. Edit instructions, a skill and tool code while one is busy. Both keep the original program. Activate only one with the new definition in the same process; only that instance sees all three changes.
2. **Live settings.** Hold A in a tool, queue B and update model, thinking level, instructions and tools together. Inspect actual requests: A's next call and B see the new selection. Race preparation with the update in both orders and retry the prepared request. No mixed selection or repeated work.
3. **Upgrade while queued.** Admit B on version 1. Start a worker on version 2 without access to the old package. B runs under version 2 with its original ID, queue position and committed session overrides. No resubmission is needed.
4. **Approval across replacement.** Deploy a compatible tool change while approval is pending. Repeat after the decision commits but before dispatch. Recover the same interrupt or decision and verify one authorized action by the new implementation. Repeat with incompatible saved arguments: report the mismatch and record zero dispatches. Apply the same [dispatch checks](harness-contract.md#advancing-work) to nested calls, tool wake and safe replay. Inspect tool-body entries before any external effects.
5. **Current authority.** Replace a worker with a new credential for the same account. Verify subsequent access uses the new binding. Repeat with access revoked or the wrong account bound: no dependent action, no fallback to old credentials, and no lost progress.
6. **Tool selection.** Remove a tool while the model is generating a call to it. Verify an error and zero dispatches. Repeat after dispatch and after parking for approval. The former finishes normally; the latter retains its interrupt. Revoke access before approval and verify zero dispatches even if approved. For nested calls, offer only the program tool to the model. Verify an authorized program can call its bound lookup, a direct model call to that lookup fails, and disabling the binding prevents a new nested call.
