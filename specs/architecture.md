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
| [Persistence and recovery](storage.md) | Distinguish live progress from committed work. Resume safely or explain what prevents recovery. |
| Resource binding | Verify required capabilities where tools run. Honor configured isolation and report unavailable resources. |
| Observation and control | Expose status, errors, and the scope and outcome of interventions, including while work is waiting. |

These are responsibilities, not five services or public resource types. One process with local resources can satisfy them. Embedded callers and HTTP clients use the same [Agent API](agent-api.md) for shared operations. The host owns local handles and service lifetime; a client disconnect does not cancel work.

## Where autonomy lives

The application decides what to do and when. The [harness](harness-contract.md) implements the model loop and selects tools. Its integration must account for [handoffs across separate commits](harness-contract.md#joining-two-commits). The deployment supplies compute, storage, software, credentials, and isolation. [Requirements](requirements.md) describe minimum capabilities and never grant access. The runtime coordinates what it accepts through its interfaces.

For example, the [X Growth Agent](reference-agent.md) measures a post six hours after publication. The application registers a job, reconciles uncertain registration, and maps each delivery to the authorized account and a stable request key. The scheduler delivers the event. A redelivery uses the same target and key. FastAgent's recovery responsibility starts at acceptance, not when the application planned the job.

An approval or input request suspends **existing work**. The harness owns the continuation. FastAgent [delivers the response](harness-contract.md#matching-a-response).

A harness can also let the model batch lookups and filter results in a program. [Code Mode](harness-contract.md#code-mode) belongs to that harness. The kernel binds resources and enforces the same execution boundaries as for individual tool calls. It does not need a second script runner or tool catalog.

## Opening and recovering an instance

Keep loaded definitions immutable. The [runtime mutability contract](runtime-mutability.md) distinguishes program upgrades, instance activation, live session settings and execution progress.

1. **Inspect without execution.** Verify access and the intended identity before exposing content. Check retained state and native history for compatibility using [read-only inspection](instance-opening.md#opening-contract). Never initialize missing state or invoke a repairing resume to inspect it.
2. **Authorize recovery.** Establish write ownership and recheck the state under that authority before any native repair. Identify committed stops, waits, decisions and results. A former owner's outstanding writes cannot supersede the handoff.
3. **Reconcile native recovery.** Opening for execution can itself write repair records. [Reconcile those records](harness-contract.md#reconciling-partial-commits) with the original evidence before releasing work. Failed initialization does not imply rollback. If opening can also dispatch actions, satisfy the next step's checks first.
4. **Resume eligible work.** Bind current configuration, restore required files and verify [execution capabilities](environment.md#where-to-check), isolation and access before dependent work. Apply outstanding controls before scheduling. If continuation is unsafe, report the blocker and next safe action.

[Inspection without activation](operability.md#inspect-work-without-activating-it) ends before authorizing recovery. It must work without execution dependencies when the retained state is readable.

## The commit boundary

The [durability contracts](durability.md) define what a replacement can rely on. The following publication rules apply regardless of storage layout or commit protocol.

| Before reporting | What must be recoverable |
| --- | --- |
| Submission accepted | Its target, identity, request key if supplied, and sufficient input to continue |
| Input taken for processing | Which inputs now share a continuation and which are still queued |
| Step confirmed | The result, progress including [consumed steps](execution-model.md#step-budget), and any outputs promised as durable at this step |
| Waiting for input or approval | All required interrupts, their owners, the dependent inputs, the continuation including budget usage, and any files promised for review |
| Decision accepted | The decision matched to its request, before the harness resumes |
| Work ended | The final disposition of each affected message and applicable answer or error. Confirm promised outputs before publishing success. |

A native answer, the end of a native run and [public settlement](durability.md#observable-outcomes) can occur at different times. Do not let later work consume an unconfirmed prerequisite or prevent an earlier commitment from being met. For example, before B overwrites a report still being saved for A, protect A's promised bytes or delay the conflicting write. Enforce this at the resource or scheduling boundary, not just by delaying the response. Independent work may proceed. This requires neither instance-wide serialization nor a snapshot of every file.

## Concurrency boundaries

| Question | Who decides? | What the runtime guarantees |
| --- | --- | --- |
| Who can commit progress for the same work? | The runtime coordinates with the harness and infrastructure. | Competing workers cannot commit contradictory outcomes for the same transition. Losing authority prevents further authoritative commits. |
| Which work may overlap? | The application and harness choose within the supported execution model. | Admission, queuing, refusal, and cancellation have explicit outcomes. A pending decision cannot block the operation needed to resolve or cancel it. |
| What if two tools edit the same file or business record? | The tool, application, and underlying resource define write semantics. | The runtime honors declared access and durability contracts. It does not infer conflicts, merge edits, or roll back business transactions. |

Exclusive ownership of a commit does not require serializing every execution. A harness may queue work or allow independent sessions to proceed. A lease protecting a database does not make a tool's read-modify-write operation atomic.

## Workspace durability

The runtime binds the instance's [working files](workspace.md#binding-the-actual-files) to the locations where tools run. Confirm [required saves](workspace.md#when-a-write-counts-as-saved) before publishing dependent progress, waits, or success. Reattaching a retained volume and synchronizing a disposable sandbox can both satisfy this rule.

A tool overwriting a file follows that tool's write semantics. A late runtime upload overwriting newer confirmed work violates the [handoff contract](workspace.md#handoff-and-failure). Delegating synchronization does not remove this responsibility.

## Optional approval interface

The harness applies application policy, requests approval when needed and controls suspension and continuation. FastAgent exposes [supported requests](harness-contract.md#interaction-capabilities), verifies caller access and delivers the matching response. The confirmed wait and any accepted decision must survive worker replacement. The harness can supply that evidence directly. [One driver advances the work](harness-contract.md#interrupts-without-a-second-execution-loop); the runtime does not start another execution to deliver a reply. The application owns the [meaning of the decision across upgrades](runtime-mutability.md#which-program-runs). The kernel does not require rule IDs, policy versions or a role model. Approval is not proof that an action succeeded.

## External actions

**FastAgent preserves execution facts. The agent, its tools and the application own business outcomes.** A single tool call can make several writes or none. A confirmed tool result can contain an error or a receipt. FastAgent preserves it without interpreting the transaction. Business keys, reconciliation, compensation and decisions about further work belong to the program.

- **Recover the same call.** Honor [committed stops and waits](harness-contract.md#reconciling-partial-commits). Reuse a confirmed result. For an interrupted call that may have started, a missing result does not prove non-dispatch. Re-enter only when the tool and harness support safe replay or continuation from a checkpoint, subject to [current dispatch checks](harness-contract.md#advancing-work). Otherwise report the interruption to the agent if the harness can continue safely, or stop the affected work. Never fabricate a result.
- **Start a new call.** The agent can choose another action under application policy. Apply the normal dispatch checks. Identical arguments neither identify a retry nor authorize execution. Recovery must not disguise redelivery as a new call.

This boundary does not relax the runtime's own [commit obligations](#the-commit-boundary), including delivery of accepted inputs and decisions, writer handoff and promised workspace saves.

## Failure boundaries

Use the [claim-to-test matrix](durability.md#claim-to-test-matrix) to inject failures on either side of a commit. A keyed retry within the [retry window](session-model.md#retries-and-identity-reuse) must return the original input's outcome or current state, not run it again. Refuse conflicting reuse or a retired target.

A refused call rejects with `AgentError`. A rejection alone does not prove refusal. Preserve the distinction between a write known not to have committed, a write with unknown outcome and a confirmed write followed by failed observation. Retain available authorized references for [diagnosis and recovery](operability.md#diagnose-a-failure). An unavailable store cannot establish absence.

Terminal failures of accepted messages report `failed` and an error. An established stream reports delivery failure with `stream_error`. Neither condition changes a prior commitment.

## Shutdown and diagnostics

On clean shutdown, stop admitting work and leave confirmed progress recoverable. On loss of authority, stop new dispatch for the affected work and prevent stale writes from taking effect. Recovery must not depend on a shutdown callback.

Correlate diagnostics with the affected work, show the last confirmed step, and identify the [next safe action](operability.md#choose-a-safe-next-action). Keep secrets, raw prompts, tool arguments, and file contents out of default diagnostics. [Telemetry](operability.md#diagnose-without-depending-on-telemetry) is not required to reconstruct committed work.
