---
title: Runtime architecture
status: proposed
---

# Runtime architecture

> **Proposed architecture.** This defines obligations for the [target product](product.md), not guarantees of the [released implementation](../docs/architecture.md). See the [domain model](domain-model.md) for terminology.

An agent can exist without a running process. FastAgent borrows identity and activation from virtual actors and recovery of accepted work from durable execution. Neither idea requires an actor framework, an instance-wide mailbox, or a continuously running worker.

## What the kernel owns

| Responsibility | Observable contract |
| --- | --- |
| Identity and lifecycle | Create independent agents. Reopen the intended instance or refuse. Releasing compute does not delete work. |
| [Execution coordination](execution-model.md) | Account for accepted input, route decisions to the right work, and reject conflicting or stale changes to runtime state. |
| Persistence and recovery | Distinguish live progress from committed work. Resume safely or explain what prevents recovery. |
| Resource binding | Verify required capabilities where tools run. Honor configured isolation and report unavailable resources. |
| Observation and control | Expose status, errors, and the scope and outcome of interventions, including while work is waiting. |

These are responsibilities, not five services or public resource types. One process with local resources can satisfy them. Embedded callers and HTTP clients use the same [Agent API](agent-api.md) for shared operations. The host owns local handles and service lifetime; a client disconnect does not cancel work.

## Where autonomy lives

The application decides what to do and when. The harness implements the model loop and selects tools. The deployment supplies compute, storage, software, credentials, and isolation. The runtime coordinates what it accepts through its interfaces.

For example, the [X Growth Agent](reference-agent.md) measures a post six hours after publication. The application registers a job, reconciles uncertain registration, and maps each delivery to the authorized account and a stable request key. The scheduler delivers the event. A redelivery uses the same target and key. FastAgent's recovery responsibility starts at acceptance, not when the application planned the job.

An approval or input request instead suspends **existing work**. The runtime preserves the continuation. It does not need a business scheduler to do so.

## Opening and recovering an instance

1. **Identify the work.** Follow the [opening contract](instance-opening.md#opening-contract). Verify access, identity, and compatibility before exposing user content or resuming work. Never initialize missing state during recovery.
2. **Establish authority.** Coordinate ownership before changing runtime state. Identity alone does not confer write authority. Changes from a former owner, including outstanding runtime writes, must not supersede a valid handoff.
3. **Prepare required resources.** Reattach or restore the workspace where tools run. Check the required software and current credentials there. Report unmet requirements before dependent work starts. Never silently weaken isolation.
4. **Continue from confirmed progress.** Preserve pending interrupts. Identify uncertain effects before repeating dependent work. If continuation is unsafe, report the blocker and next safe action.

Authorized inspection of committed status should remain possible when execution dependencies are unavailable. Inspection alone MUST NOT invoke a model, run a tool, or consume an approval.

## The commit boundary

A commitment is a promise about what another worker can recover. The storage layout and commit protocol are implementation choices.

| Before reporting | What must be recoverable |
| --- | --- |
| Submission accepted | Its target, identity, request key if supplied, and sufficient input to continue |
| Input taken for processing | Which inputs now share a continuation and which are still queued |
| Step confirmed | The result, progress that depends on it, and any outputs promised as durable at this step |
| Waiting for input or approval | The pending interrupt and its continuation |
| Decision accepted | The decision matched to its request, before the harness resumes |
| Work ended | The terminal outcome of each affected message, applicable answer or error, and any promised durable outputs |

A live update is not a commit. Reconnecting clients can recover committed entries after a valid cursor and inspect current activity. An invalid cursor must not silently skip history. Completing a message does not by itself promise a snapshot of every file or a transaction across external systems.

## Concurrency boundaries

| Question | Who decides? | What the runtime guarantees |
| --- | --- | --- |
| Who can commit progress for the same work? | The runtime coordinates with the harness and infrastructure. | Competing workers cannot commit contradictory outcomes for the same transition. Losing authority prevents further authoritative commits. |
| Which work may overlap? | The application and harness choose within the supported execution model. | Admission, queuing, refusal, and cancellation have explicit outcomes. A pending decision cannot block the operation needed to resolve or cancel it. |
| What if two tools edit the same file or business record? | The tool, application, and underlying resource define write semantics. | The runtime honors declared access and durability contracts. It does not infer conflicts, merge edits, or roll back business transactions. |

Exclusive ownership of a commit does not require serializing every execution. A harness may queue work or allow independent sessions to proceed. A lease protecting a database does not make a tool's read-modify-write operation atomic.

## Workspace durability

A deployment offering a durable workspace MUST specify which files survive, when changes count as saved, and which failures it covers. The runtime must verify that the chosen resources satisfy the agent's requirements. If saving or restoring required work fails, it MUST NOT acknowledge that work as durable or silently substitute an empty directory.

- **Persistent filesystem:** a worker may simply reattach the same volume. No runtime-managed file history is required.
- **Temporary sandbox:** synchronization must cover the files tools actually changed. A snapshot, checkpoint, or conditional update can protect a handoff. Copying only the host directory is insufficient if remote edits never reach it.

The distinction is **who caused the overwrite**. If two tools intentionally write the same path, the filesystem and tool contracts apply. An application can use Git worktrees or a conditional edit tool when it needs stronger guarantees. If a late runtime upload or restore overwrites newer acknowledged work, the runtime's recovery contract has failed. Delegating synchronization does not remove this obligation.

## Optional approval interface

The harness decides when to request approval and how to act on the outcome under application policy. FastAgent does not add approval steps. Once requested, the wait survives worker replacement. The runtime verifies caller access, matches the interrupt, records the decision, and delivers it to the harness. Approval is not proof that an action succeeded.

## External actions

The application or tool defines what an external operation means, how to recognize a retry, and how to obtain evidence of its outcome. For example, the publisher can associate an operation key with a provider receipt. A message idempotency key alone cannot prevent duplicate external writes.

The runtime and harness preserve known outcomes for the work they coordinate. If dispatch may have occurred but success is unknown, they MUST NOT blindly repeat the action. Continue only with evidence of the outcome or a safe retry supported by the tool and current authorization. Otherwise expose the uncertainty for reconciliation. Arbitrary side effects inside tool code are not automatically observable or reversible.

## Failure boundaries

| Injected condition | Required observation |
| --- | --- |
| Delivery repeats within the [retry window](session-model.md#retries-and-identity-reuse) after the acceptance response was lost | An identical request with the same key and target finds the original submission or is refused if retired. Conflicting reuse is refused. |
| A worker stops before a required save is confirmed | No false success. Resume from confirmed progress or explain why recovery is blocked. |
| A worker stops after confirming an output but before notifying the caller | The outcome and promised output are recoverable together. |
| A stale runtime sync finishes after a replacement saves newer work | The newer work remains authoritative. The old owner cannot commit further progress. |
| A required file is unavailable or a command exists only on the host | Stop before dependent work. Identify the requirement, execution location, and remedy. |
| A worker is replaced during a requested approval | Restore the same interrupt. Reject unauthorized or conflicting responses. An identical retry must not resume work twice. |
| An external write may have succeeded before a crash | Reconcile, retry safely, or report uncertainty. No blind repetition. |
| An authorized client cancels during a tool call | Identify affected work and outstanding effects. Other sessions are unaffected by that cancellation. |

A refused call rejects with `AgentError`. Terminal failures of accepted messages report `failed` and an error. An established stream reports delivery failure with `stream_error`. If storage is unavailable, report the last confirmed state and any uncertainty instead of inventing a durable outcome.

## Shutdown and diagnostics

On clean shutdown, stop admitting work and leave confirmed progress recoverable. On loss of authority, stop new dispatch for the affected work and prevent stale writes from taking effect. Recovery must not depend on a shutdown callback.

Correlate diagnostics with the affected work, show the last confirmed step, and identify the next safe action. Keep secrets, raw prompts, tool arguments, and file contents out of default diagnostics. Telemetry is not required to reconstruct committed work.
