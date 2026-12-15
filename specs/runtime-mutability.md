---
title: Runtime mutability
status: proposed
---

# Runtime mutability

> **Proposed contract.** These rules apply to source and packaged agents. They do not change the [released SDK](../docs/embedding.md) or [development server](../docs/quickstart.md).

**Deploying a new version changes the agent's behavior, not its identity.** Keep the program stable for the lifetime of a worker. A replacement can continue the same work with an updated program.

## What can change and when

| Change | When it takes effect |
| --- | --- |
| Program instructions, prompt templates, packaged skills, tool implementations, MCP declarations, requirements and defaults | Together when a worker loads the [deployed definition](domain-model.md#program-upgrades). |
| Host configuration, including the sandbox, model providers and static secrets | At worker activation. A replacement binds current resources without resetting accepted work. |
| Session model, thinking level, instructions, tool selection and step limit | When a new execution starts. A title change is immediately visible and has no effect on execution. |
| Steering, cancellation and interrupt decisions | At their respective [control boundaries](execution-model.md#completion-and-control), including while work is active or waiting. |
| Working files, generated programs and installed packages | As tools change them, subject to [workspace](workspace.md) and [environment](environment.md) guarantees. |

## Which program runs

Editing source or publishing a package does not change a running worker. Even lazily loaded instructions and skills must agree with its loaded tools. A project file the agent edits in its workspace does not become a trusted program instruction or registered tool by virtue of its name.

A replacement uses the deployed program for queued and unfinished work. Developers maintain compatibility with existing application data and pending operations. FastAgent preserves [confirmed progress](execution-model.md#recovery-contract) without pinning a package to each message or retaining old builds. If the harness cannot read a continuation, a required tool is missing or saved arguments no longer validate, stop before the affected action, preserve state and report the incompatibility.

For example, a bug fix to a refund tool can ship while a refund awaits approval. The updated tool can honor the same decision. If the change alters what the reviewer would authorize, the application must not apply that decision to the changed operation. It can decline the action or request a new decision through the harness. FastAgent matches decisions to interrupts; it does not compare code or require policy versions.

## Which settings apply

When the harness first takes input for a new execution, resolve the effective settings from the deployed program, deployment defaults and committed session overrides. Order a concurrent update before or after that start. Use one complete set, never a mixture. An ordinary follow-up still in the queue takes the latest settings when it starts. An input joining an existing execution uses that execution's settings.

Preserve those settings and the remaining budget across model calls, retries, interrupts and worker replacement. Do not substitute a new default for an unavailable selection. A harness may still route among models or select tools within the original execution policy.

## What stays current

Settings are not grants. Check current authority and isolation before dependent actions, even after approval. The host or integration must bind the intended external account. If it cannot do so, block the affected action. A past decision or a cached token alone cannot establish current authority.

A provider can refresh credentials and an MCP client can reconnect without changing the program. The runtime need not offer in-place secret updates, manage external authorization lifecycles, or keep streams connected across worker replacement.

## Acceptance cases

Use a scripted model, controlled pauses and an independent tool log. Repeat with each harness, loading from source and from a built package.

1. **Coherent program.** Pause in a tool, edit instructions, a skill and tool code, then continue. The running worker still uses the original instructions, skill and tool. After replacement, all three change together.
2. **Queued input.** Hold A, queue B, change the session model, instructions and tool selection, and lower the step limit from five to one. A retains its original settings through a steer and replacement. B starts with all the changes. Race the update with B's start and check both commit orders.
3. **Upgrade while queued.** Admit B on version 1. Start a worker on version 2 without access to the old package. B runs under version 2 with its original ID, queue position and committed session overrides. No resubmission is needed.
4. **Approval across replacement.** Deploy a compatible tool change while approval is pending. Repeat after the decision commits but before dispatch. Recover the same interrupt or decision and verify one authorized action by the new implementation. Repeat with incompatible saved arguments: report the mismatch and record zero dispatches.
5. **Current authority.** Replace a worker with a new credential for the same account. Verify subsequent access uses the new binding. Repeat with access revoked or the wrong account bound: no dependent action, no fallback to old credentials, and no lost progress.
