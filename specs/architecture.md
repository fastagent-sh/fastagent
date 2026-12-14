---
title: Runtime architecture
status: proposed
---

# Runtime architecture

> **Proposed architecture.** This defines obligations for the [target product](product.md), not guarantees of the [released implementation](../docs/architecture.md). The [domain model](domain-model.md) defines the terms used here.

The agent declares what it needs. FastAgent coordinates how those needs are met. The deployment supplies the resources.

## One runtime, two entry points

```text
Host ── createAgent or openAgent ──────┐
                                      ├── Agent API ── Runtime kernel
Client ── connectAgent ── HTTP/SSE ──┘                     │
                                      ┌────────────────────┼───────────────────┐
                                      ▼                    ▼                   ▼
                              Instance state        Execution harness    Resource bindings
                              and ownership         and tool dispatch    and verification
                                      │                    │                   │
                                      ▼                    ▼                   ▼
                              Durable records        Models and tools     Workspace, software,
                              and checkpoints                             isolation, credentials
```

These are responsibility boundaries, not services that an operator must deploy separately. A single process with local storage must be sufficient for a self-hosted agent. A replacement worker on another machine needs access to the same durable records and committed files.

| Boundary | Owns | Must not assume |
| --- | --- | --- |
| Host and transport | Authentication, authorized routing, client connection, deadlines, and delivery of events | A disconnect means the user canceled work |
| Runtime kernel | Admission, ownership, lifecycle, requirements, durable interrupts, recovery decisions, and observable outcomes | The current process will survive the next step |
| Harness | Model calls, context construction, tool dispatch, and application-specific approval checks | A returned tool result is already committed or safe to repeat |
| Storage binding | Durable records, conditional updates, and exclusive writer authority | Local time or a previously acquired lock is sufficient authority to publish |
| Workspace binding | Capture, restore, and integrity of files at the tool's execution location | The host's working directory mirrors a remote sandbox |
| Environment binding | Resolve capabilities and verify them where tools run | Packages contain installed software, credentials, or mutable instance data |

Both entry points MUST apply the same admission, cancellation, decision, and failure rules. The host owns local creation, activation, and closing handles. [Initialization without activation](instance-opening.md#initialize-without-activating) commits the identity without keeping a worker active. HTTP clients own their connections. Provisioning machines and managing a fleet are outside the Agent API.

## Where autonomy lives

The runtime MUST support both a single request and a long-lived application without prescribing a goal model, planning loop, memory store, or scheduler. The application chooses the work; the harness decides how to perform it within the host's authority. FastAgent coordinates accepted execution, persistence, recovery, and control.

### From an external event to accepted work

1. The application authenticates the event source, maps the event to an authorized instance and session, and decides whether it warrants work. It derives a stable request key from the logical event, not the delivery attempt.
2. The host submits an ordinary Agent API request. The runtime validates it and commits acceptance before acknowledging it. Redelivery of the same request uses the same target and key.
3. The application owns acknowledgment to the upstream source and recovery of undelivered events. Once accepted, the runtime owns execution recovery. The host can retry an unconfirmed submission without inventing a second operation.

### Waiting versus scheduling

An approval or input request suspends **existing work**. Its continuation belongs to the runtime. A performance review six hours after publication is **new work**. The application chooses the time and registers it with an external scheduler, directly or through an authorized tool. The scheduler arranges delivery; infrastructure starts a worker if needed. Storing a timestamp in a conversation is insufficient.

Registration is itself an external effect. The application must be able to reconcile a confirmed publication with a missing or uncertain registration. A scheduler outage does not reverse publication. The runtime does not promise future delivery, interpret cron rules, or decide which missed jobs to run.

## Opening and recovering an instance

1. **Resolve the address.** Authorize the caller and select the store. A [production startup](instance-opening.md#production-identity-checks) also requires an independently saved ID. A [default creation](instance-opening.md#creation-contract) activates only the ID it just committed. Recovery MUST NOT initialize missing state.
2. **Acquire write authority.** Before changing state, obtain an exclusive writer generation for this instance. A generation is a token that lets storage reject writes from former owners. A local implementation may use equivalent exclusion that covers outstanding writes.
3. **Verify identity before recovery.** Under the same ownership boundary, [verify the committed identity](instance-opening.md#opening-contract) and compare any expected ID before reading user data or performing recovery effects. Then check the definition revision, harness format, committed progress, workspace revision, and any pending decisions or unresolved effects. Reject incompatible recovery before invoking tools.
4. **Bind resources.** Restore the required workspace at the execution location. Apply the configured access and isolation boundaries with current credentials. Verify required commands and versions there. Refuse a missing mandatory capability before dependent work begins. Do not install arbitrary software or weaken isolation as a fallback.
5. **Reconcile and continue.** Resolve uncertain external outcomes before repeating dependent work. Keep approvals and input requests pending until valid decisions arrive. Resume eligible work from its last committed boundary.

After identity verification, inspection of committed status and diagnostics should remain possible for an authorized caller when execution dependencies are unavailable. Inspection alone MUST NOT run a model, invoke a tool, or consume an approval.

## The commit boundary

A **recovery record** identifies one consistent point from which another worker can continue. It relates accepted input, execution progress, committed entries, pending decisions, external operation references, and any required workspace revision. It is a logical contract, not a requirement to put file contents in the state database.

| Boundary | Required before reporting success |
| --- | --- |
| Accept a submission | Commit the target session, message identity, request key if supplied, and sufficient input to recover the work. |
| Confirm a step | Commit its result and the progress that consumes it together with references to required durable outputs. |
| Harness requests approval or input | Commit the continuation and the interrupt supplied by the harness before reporting the wait. |
| Resolve an interrupt | Verify caller access and match the response to the pending interrupt. Commit the decision before resuming the harness. |
| Complete a message | Commit the answer, outcome, and all promised durable artifacts before exposing `completed`. |

Live text and tool progress can arrive before a commit. A client must be able to tell a live update from a committed entry. On reconnect, replay committed entries after the supplied cursor, then supply current activity and live updates. An invalid cursor must not silently skip history.

### Publishing workspace changes

For a durable workspace, the runtime MUST capture files from the filesystem that tools modified. One valid protocol is:

1. Stage a new immutable revision and verify it can be restored. Keep the prior revision readable.
2. Publish the recovery record with a conditional update that checks **both** current writer authority and the expected prior revision. Failed checks cannot advance progress or announce completion.
3. Expose the committed revision to readers. Retain revisions referenced by pending work or approvals. Unpublished uploads are not recovery points.

The conditional update is the commit point. A provider can use a different mechanism with equivalent behavior. An in-place shared filesystem needs equivalent protection against late writes, not merely a guarded database pointer. If it cannot provide that protection, it cannot satisfy this durability requirement.

Different sessions may compute concurrently. Conflicting workspace changes must serialize or report a conflict. A stale snapshot MUST NOT overwrite a newer commit. If an upload finishes after ownership changes, the old worker must not be able to publish it, even if its initial check succeeded.

## Optional approval interface

The application defines the policy. The harness decides when to request approval, what to present, and how to act on approval or denial. Without a request from the harness, the runtime MUST NOT introduce an approval step.

FastAgent exposes pending interrupts and accepts responses through `agent.messages.resolve`. Once requested, the wait MUST survive worker replacement. The runtime returns the recorded decision to the harness without treating it as proof that an external action succeeded.

## External actions

Before dispatch, durably record the intended effect and its stable operation key. After dispatch, record the destination's receipt or an explicit failure. A worker can die between these two records. A writer lock cannot undo a remote request already in flight.

- If the destination confirms success, attach the receipt and continue without issuing another write.
- If the destination supports safe deduplication, retry the identical operation with the original key only while still authorized.
- Otherwise, expose the uncertain outcome and block automatic repetition. An operator must be able to identify the operation that needs reconciliation.

Cancellation does not reverse an action already dispatched.

## Failure boundaries

| Injected condition | Required observation |
| --- | --- |
| A scheduled event is delivered twice to the host | The host submits the same logical request key and target. The runtime exposes one accepted submission. |
| Disconnect after acceptance but before delivery of the response | An identical retry with the same key finds the original submission. A conflicting request cannot replace it. |
| Crash after a file upload but before publication | Reopen the previous committed revision. Do not report the staged files as saved. |
| Crash after publication but before notifying the caller | Recover the new revision and matching progress together. |
| Writer A starts an upload, B takes ownership and commits, A finishes late | B's revision remains authoritative. A cannot publish or continue dispatching work. |
| A file is corrupt or a required command exists only on the host | Stop before dependent work. Identify the failed requirement, location, and corrective action. Never substitute an empty workspace. |
| A worker is replaced while a harness-requested approval is pending | Restore the same interrupt. Reject unauthorized or conflicting responses. Replaying the same resolution with its original key must not resume work twice. |
| Publisher accepts the write but its response is lost | Reconcile by operation key or surface uncertainty. No blind retry. |
| An authorized client cancels while a tool is running | Identify affected session work and any outstanding effects. Other sessions remain intact. |

A refused call rejects with `AgentError`. Accepted work that cannot continue must have a visible reason and safe next action; terminal failures end with `failed` and an error. An established stream reports delivery failures with `stream_error`. A storage outage must not produce a fabricated durable failure or success record. Report the last confirmed state and the uncertainty until storage is available again.

## Shutdown and diagnostics

On clean shutdown, stop admission, drain or checkpoint in-flight work, and release ownership only after final writes are settled or fenced. On abrupt loss of ownership, stop new dispatch immediately and prevent outstanding writes from becoming authoritative. Recovery must work without a shutdown callback.

Correlate status, events, usage, and optional traces by instance, session, message, and operation. Show the last confirmed boundary, current blocker, and next safe action. Keep credentials, raw prompts, tool arguments, and file contents out of default diagnostics. Telemetry can help explain a failure; it must never be necessary to reconstruct committed work.
