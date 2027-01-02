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
| Publisher and ledger | Record the intended account, content, operation key, destination receipt, and subsequent observations. |
| Scheduler or event source | Deliver a follow-up request or incoming event to the host, including while no worker is running. |

These are application choices. The demo keeps its own ledger, compares file digests, and schedules a follow-up. Those choices do not require a runtime ledger, versioned filesystem, or scheduler. Another agent can use only messages and tools.

## Operating modes

| Mode | Data and effects | How to evaluate it |
| --- | --- | --- |
| Demo | Deterministic model, synthetic feed and metrics, controllable clock, local test publisher. No X account, SaaS credentials, or public writes. | Reproduce the same inputs and inject failures. Keep the test publisher and its receipt log outside the worker and workspace. |
| Live | Use authorized external sources to research topics and draft content. | Compare claims and citations with their sources. |
| Autonomous | Run the application's research, publishing, and measurement cycle without manual prompts. | Verify the resulting posts, receipts, and follow-ups against the account's operating rules. |

## One cycle across three workers

The session names below are demo labels, not API selectors. Timing and data are fixtures. The application decides the sequence. FastAgent does not require a planning loop or a particular scheduler.

### 1. Research and create

A scheduled delivery for account `project-a` uses an application key for `research-42`; admission assigns session A. A developer asks whether a new conversation can reuse a file after a restart. The agent checks the thread, project documentation, and recent changes. It saves source references and separates reported claims from results it reproduced.

In the isolated environment this deployment chooses, the agent writes and runs a Python analysis script, compares observations, generates a chart, and edits a short clip with FFmpeg. It drafts an original post grounded in the evidence. Relevant files include:

```text
research/42/sources.json
scripts/analyze.py
content/42/post.md
content/42/chart.png
content/42/demo.mp4
```

### 2. Publish after a handoff

The demo promises that all five files above are durable at the last step before publication. Record their digests outside worker 1. Kill it after that step is confirmed but before dispatch. Discard its temporary disk. The publisher log should be empty. In the optional approval variant, [save the review files](workspace.md#when-a-write-counts-as-saved) before exposing the request. The demo records the reviewed digests and compares them with the bytes it sends. If they differ, stop and request a new review. This is application policy.

Worker 2 reopens the instance. The harness continues the original research execution from confirmed progress. A second user prompt to publish would test file reuse, not recovery of that execution. Compare the files available to the publisher with the demo's saved digests. The demo publisher assigns post ID `post-42`. Record the receipt. A compose link or a successful request submission alone is not proof of publication.

### 3. Measure and adapt in a new session

Once publication is confirmed, the application records a follow-up due six hours later in its scheduler. Terminate worker 2. Advance the demo clock and have the scheduler deliver `measure-post-42-6h` to the host. The host starts worker 3 against the same instance and opens session B, `analysis-42`.

B reads the receipt and reuses `scripts/analyze.py`. It has no transcript from A. Give worker 3 the system shell and Python in the selected environment, but omit a module used on worker 1. The scripted agent observes the import error, [installs the module](environment.md#agent-managed-dependencies) from an authorized local fixture, and retries the analysis. Compare two synthetic observations with the same measurement window:

| Post | Impressions | Link clicks | Click-through rate |
| --- | ---: | ---: | ---: |
| `post-41` | 1,000 | 20 | 2% |
| `post-42` | 2,000 | 30 | 1.5% |

The program must distinguish more clicks from a lower click-through rate. The agent records a hypothesis and a follow-up experiment, not a causal conclusion. Missing metrics are unknown, not zero. The next research cycle must be able to retrieve the experiment without replaying either conversation.

An incoming mention can arrive before the follow-up. The application may queue it or process it independently, depending on the harness. If two tasks edit the same draft, the application can assign separate files or use a tool that rejects stale edits. FastAgent does not merge their changes. A delayed metrics delivery must not replay publication.

## What to verify

Use the demo for the [claim-to-test matrix](durability.md#claim-to-test-matrix). Compare independent evidence rather than generated prose:

- **Host, harness and caller:** verify the same instance and access to saved files. Check native inputs, committed entries, decisions and tool results, including delivery of the shell error and retry result to the harness. Compare the original receipt and outcome through both embedded and HTTP bindings. Check that B starts new work without resubmitting A. Repeat with a compatible release while waiting and after approval commits. Change the action without changing its tool name or schema: verify no incompatible dispatch and no loss of the original work.
- **Application:** compare file digests and inspect the external ledger, publisher receipts, scheduler deliveries, computed rates, and saved next experiment. Reconcile a missing follow-up from confirmed receipts if the host stops between publishing and scheduling. Deliver the same event twice and verify one logical follow-up.
- **Isolation:** repeat with a second account. Its instance cannot reuse the first account's files, decisions, or credentials.

## Cross-domain check: Shopify

Replace the feed with an inventory webhook, the post with a proposed catalog update, and the metrics follow-up with a stock check. A store can expose a stock lookup without exposing the Agent API. Shopify remains authoritative for stock and orders. The application owns reorder thresholds, merchant permissions, and event mapping.

For a lost refund response, the application matches the merchant and refund operation against the provider's records and decides whether to retry or ask for help. The [execution contract](architecture.md#external-actions) covers the tool call and its recorded result or interruption. The harness must not blindly replay a possibly dispatched refund. The host needs no knowledge of merchants, orders or refunds.
