---
title: Agent operability
status: proposed
---

# Agent operability

> **Proposed contract.** This defines what an operator must be able to establish. It adds no message status, inspection endpoint or management protocol.

**What happened to my request, what is stopping it, and what can I safely do next?** Start with the original instance and receipt. If the reply was lost, follow the [admission and retry rules](agent-api.md#submit-wait-and-reconnect). The latest session or a new invocation cannot answer that question.

## Who needs to act?

| Person or application | Decision | Evidence needed |
| --- | --- | --- |
| Caller following a request | Keep observing, redirect or cancel? | Its message, confirmed progress and the scope of the proposed action. |
| Reviewer | Answer this request? | The outstanding interrupt, what it covers and which work depends on it. |
| Agent or application developer | Fix the program or reconcile a business action? | The affected step, tool result and any destination receipt for that operation. |
| Host operator | Restore a resource, replace a worker or leave it alone? | The intended instance, current execution authority and the specific prerequisite that failed. |

These are responsibilities, not built-in roles. One person can have several. Permission to inspect work does not grant permission to answer, cancel, read another session or access credentials. Check the target and current authority again [when applying a control](agent-api.md#control-the-right-work).

## Read the evidence at the right scope

For the [X Growth Agent](reference-agent.md), publishing A needs review. A follow-up B is queued in the same session. Another session C is analyzing a previous post. A worker can be busy with C, become idle or disappear without changing what A needs. B has no decision of its own.

| Question | Evidence | What it cannot establish |
| --- | --- | --- |
| What has the runtime confirmed? | [Message outcome](domain-model.md#observable-state), committed entries, pending decisions and queue dependencies for this work. | A `running` receipt does not prove a worker is present or making progress. |
| What is happening now? | Live model or tool activity for this session, when available. Host activity accounting covers the worker's scope. | An open stream, silence or activity elsewhere does not establish progress on this message. |
| Can this worker continue the work? | Host evidence of availability and [recovery checks](architecture.md#opening-and-recovering-an-instance) for the selected program, authority and resources. | A reachable service does not prove readiness for a particular action. A failed connection does not prove the worker stopped. |
| Did the outside action happen? | A confirmed tool outcome covering that effect or a matching [destination receipt](architecture.md#external-actions). | Approval, cancellation and a completed reply do not prove publication or its absence. |

Use the existing sources of truth. Derive the view from the same facts as execution and settlement. Do not maintain a second status machine or require a telemetry backend. A host need not expose infrastructure details to a service client.

Distinguish **confirmed work**, **live observations** and **what is unknown**. If a current read fails, identify any earlier observation as last known, including its scope and available reference. Never present a cached wait as permission to act. If no trustworthy observation is available, report that limitation. Do not infer an empty queue, completion or a lost worker. Separate reads need not form an atomic snapshot; refresh conflicting observations before recommending action.

## Choose a safe next action

Identify the affected work, the last confirmed progress, the known reason it cannot advance and who can act. Report independent obstacles together when known. If the cause is unknown, say what to check next. Respect [diagnostic privacy](architecture.md#shutdown-and-diagnostics) and do not reveal protected predecessor details to explain a queue.

- **Human decision pending.** A can wait normally without an active worker. Show the [current pending set](durability.md#observable-outcomes) to an authorized reviewer. Direct B's caller to follow B, not to resubmit it. A confirmed answer settles that decision only.
- **Cannot reach the service.** Reconnect to the intended instance. The host verifies the worker and write authority before takeover. Starting a replacement can advance work; it is not a way to inspect it.
- **Activation refused.** A missing required binding can prevent recovery while A still needs review. Report the failed prerequisite separately, retain the original receipts and [repair the binding before startup](execution-model.md#recovery-contract). A tool reporting an application error during execution is a different condition.
- **Action may have reached its destination.** Even if the message is terminal, check the original operation with the destination. For a refund, match the merchant and refund operation, not just the order. If the outcome remains unknown, do not recommend repeating the write without a safe retry contract and current authorization.

After an intervention, verify what changed on the original target. Distinguish a request sent, a decision or cancellation committed, and the eventual result. If the response is lost, reconcile before issuing a different command. [Old references after restore](storage.md#references-after-restore) must never control unrelated work.

## Operational checks

Use independent worker, model, tool and destination records alongside embedded and authenticated HTTP observations. Exercise only supported controls and verify refusal separately.

| Case | Exercise | Independent check |
| --- | --- | --- |
| O1 · Scope | Observe A waiting alone, then B queued, then C active and settled. Replace the worker and answer A. | A retains the same interrupt, B its own receipt and position. C changes worker activity without owning A's wait. Track active work again during delivery. |
| O2 · Availability | Disconnect access while the worker remains available. Separately kill a worker during a model request. | The caller cannot deduce worker loss from either connection failure. Compare with host evidence. Recover the original accepted message without submitting it again. |
| O3 · Blocked recovery | With A waiting and B queued, remove a required binding on replacement. Restore it, then activate. | Identify the failed check without exposing its value. No dispatch or decision consumption on refusal. Recover both receipts and the outstanding decision. |
| O4 · Uncertain effect | Hold a tool reply after dispatch. Cancel once with a destination write and once without one. | The same cancellation can coexist with opposite destination records. Keep the effect uncertain until there is evidence. Do not repeat the operation to discover its outcome. |
