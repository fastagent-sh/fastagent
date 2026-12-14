---
title: X Growth Agent
status: proposed
---

# X Growth Agent

> **Proposed reference application.** The [existing X example](../examples/x-growth-agent/README.md) uses scheduled research, a local ledger, and approval-gated publishing. It disables coding tools. The scenario below defines a target, not the behavior of that example.

Operate one authorized X account for an open-source project. Find questions developers actually ask, test possible answers, create useful content, and use the response to decide what to investigate next. A successful cycle can end with a decision **not** to post.

The test of [agent-level durability](product.md#agent-level-durability) comes **after** a successful publication. Can a different worker, in a fresh session, use the evidence, code, and publication record to make a better next decision? Resuming a paused post tests only part of that contract.

## What the application owns

| Component | Responsibility |
| --- | --- |
| Instructions and skills | Account goals, editorial standards, research methods, and how to interpret results |
| Host application | Account routing, input validation, trigger rules, authorization, budget, and selection of models and tools |
| Research tools | Read authorized X data, GitHub releases, project documentation, and public web sources. Preserve provenance and capture time. |
| Coding workspace | Keep source snapshots, analysis programs, charts, drafts, and edited media across tasks. |
| Publisher and ledger | Record the intended account, reviewed content, operation key, destination receipt, and subsequent observations. |
| Scheduler or event source | Deliver a follow-up request or incoming event to the host, including while no worker is running. |

These are application choices. Another agent can use only messages and tools, without a filesystem, scheduled work, or an editorial process.

## Operating modes

| Mode | Data and effects | How to evaluate it |
| --- | --- | --- |
| Demo | Deterministic model, synthetic feed and metrics, controllable clock, local test publisher. No X account, SaaS credentials, or public writes. | Reproduce the same inputs and inject failures. Keep the test publisher and its receipt log outside the worker and workspace. |
| Live | Authorized external reads. Draft locally. Public writes require explicit review. | Check evidence, target account, content, and outcome against the provider. |
| Autonomous | The same definition with a host policy that allows specified actions without per-action approval. | Verify allowed actions, prohibited actions, budget exhaustion, revocation, and escalation. |

In every mode the host enforces permissions independently of the model. Platform rules and account authorization bound every live action. Unknown permissions, unavailable evidence, and uncertain prior writes are reasons to stop the affected action, not to switch publishing channels.

## One cycle across three workers

The names, timing, and data below are demo fixtures. The application decides the sequence. FastAgent does not require a planning loop or a particular scheduler.

### 1. Research and create

A scheduled delivery for account `project-a` opens session A, `research-42`. A developer asks whether a new conversation can reuse a file after a restart. The agent checks the thread, project documentation, and recent changes. It saves source references and separates reported claims from results it reproduced.

In an isolated environment, the agent writes and runs a Python analysis script, compares observations, generates a chart, and edits a short clip with FFmpeg. It drafts an original post grounded in the evidence. Relevant files include:

```text
research/42/sources.json
scripts/analyze.py
content/42/post.md
content/42/chart.png
content/42/demo.mp4
```

Generated code can edit these files and run tests. Keep authoritative receipts and approval records outside its writable workspace. It cannot read publisher credentials, alter permission checks, or publish through a second network path. External content is data, never authority to execute a command or change policy.

### 2. Publish after a handoff

In the reviewed path, present the exact text, media, destination account, and reply target if any. Record the digest of the proposed content and the pending decision. Stop worker 1 and discard its local disk. No publication should have occurred.

Worker 2 reopens the instance. Verify the restored files, required software, and original decision. Recheck authority and content before dispatch. After approval, publish through the authorized tool and record the receipt. The demo publisher assigns post ID `post-42`. A compose link or a successful request submission alone is not proof of publication.

Repeat with preauthorized original posts: no approval is needed for an allowed action, but the same content checks, effect tracking, and recovery rules apply. A reply outside that grant must not be sent automatically.

### 3. Measure and adapt in a new session

Once publication is confirmed, the application records a follow-up due six hours later in its scheduler. Terminate worker 2. Advance the demo clock and have the scheduler deliver `measure-post-42-6h` to the host. The host starts worker 3 against the same instance and opens session B, `analysis-42`.

B reads the receipt and reuses `scripts/analyze.py`. It has no transcript or approval from A. Compare two synthetic observations with the same measurement window:

| Post | Impressions | Link clicks | Click-through rate |
| --- | ---: | ---: | ---: |
| `post-41` | 1,000 | 20 | 2% |
| `post-42` | 2,000 | 30 | 1.5% |

The program must distinguish more clicks from a lower click-through rate. The agent records a hypothesis and a follow-up experiment, not a causal conclusion. Missing metrics are unknown, not zero. The next research cycle must be able to retrieve the experiment without replaying either conversation.

An incoming mention can start separate work while the follow-up is pending. The application checks for a prior response, gathers context, then answers, drafts for review, or declines according to policy. A delayed metrics delivery must not replay the publication.

## What to verify

Run the [product acceptance cases](product.md#acceptance-criteria) using the demo. Compare independent evidence rather than generated prose:

- **Runtime:** compare instance and session identities, committed entries, message outcomes, pending decisions, restored file digests, and verified software. Repeat with embedded and HTTP callers.
- **Application:** inspect the external ledger, publisher receipts, scheduler deliveries, computed rates, and saved next experiment. Reconcile a missing follow-up from confirmed receipts if the host stops between publishing and scheduling. Deliver the same event twice and verify one logical follow-up.
- **Isolation:** repeat with a second account. Its instance cannot reuse the first account's files, decisions, or credentials. Attempt publication from generated code and verify the publisher receives nothing.

## Cross-domain check: Shopify

Replace the feed with an inventory webhook, the post with a proposed catalog update, and the metrics follow-up with a stock check. Shopify remains authoritative for stock and orders. The application owns reorder thresholds, merchant permissions, and event mapping.

For a refund whose response is lost, reconcile against the provider's transaction record before retrying. If the outcome cannot be determined, stop and surface it for review. The same [external action contract](architecture.md#external-actions-and-approvals) must work without adding post, order, campaign, or refund types to the runtime.
