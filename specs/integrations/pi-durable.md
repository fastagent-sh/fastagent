---
title: Pi Durable integration
status: proposed
---

# Pi Durable integration

> **Proposed design.** Pi Durable runs the loop and owns the native continuation. FastAgent uses Pi commits for facts that can be recorded together. This does not change the [released adapter](../../packages/fastagent/src/harnesses/pi-durable/agent.ts).

## Admission and placement

Use a Pi conversation for the session's native work. In one `conversation.commit`, check the target and any existing request, call `conversation.admit` and associate the submission with the public receipt. Pi documents can hold additional information such as original input metadata. Treat the ID inside the callback as provisional. A failed commit must not populate a public success cache.

- Compare keyed retries with the original [admission](../execution-model.md#admission-and-steering) before applying new settings, checking capacity or starting work. A request ID match alone does not prove equivalent content.
- Derive queue membership from submissions and incorporation from placement and run inputs. Keep follow-ups in the native inbox when it preserves ordering across a wait. Release eligible work after an unanswered run without admitting it twice. Cover failure and abort separately.
- A busy conversation is not a particular run. Even `whenIdle: "reject"` with `whenBusy: "steer"` can admit input during a final response that Pi places in the next run. Offer targeted steering only if the integration can bind **placement** to the intended work. Otherwise refuse it before admission. A post-placement check is too late.

Keep execution links and outstanding decisions out of a fork's inherited authority. Preserve only the [history and settings the fork should inherit](../session-model.md#fork-and-delete).

## Waiting inside the original run

For an approval before dispatch, use a `ToolTask` gate that can sleep on a signal. A tool needing structured input can park at a supported tool boundary. Neither case requires a synthetic user prompt. A tool that has already acted must preserve its own progress before waiting; waking is not permission to repeat its earlier actions.

1. Associate the public interrupt with the native task, the specific question, the operation and the messages it blocks. Reuse that association on repeated gate evaluation. Confirm the wait and required review files before publication. Do not infer approval from a sleeping task alone.
2. Authenticate the responder. Match the owner and question, validate the response and preserve one decision. Use a native signal in the decision commit when possible; otherwise [reconcile the handoff](../harness-contract.md#joining-two-commits). An early or duplicate signal does not establish caller authorization. A closed task alone does not prove which decision won.
3. On wake, enforce outstanding sibling decisions, current access and the approved operation before dispatch. No later argument rewrite may silently change it. If the gate is missing or cannot honor the recorded wait, block the action. Installing a compatible program must not implicitly approve it.

Use this path only where the gate actually controls dispatch, including nested calls. If a tool or extension cannot honor the wait, refuse that path rather than terminate with a placeholder and report success.

## Recovery and publication

Open for inspection without scheduling work. Before `resume()` or any operation that can enable scheduling, verify ownership, resources, required extensions and unresolved controls. Reopening can reevaluate sleeping gates. Checking the registry after work starts is insufficient.

Use Pi's prepared requests, tool intents, results and replay rules. Reconcile a possibly dispatched action using [external evidence](../architecture.md#external-actions) before an unsafe retry. Pi's `maxTurns` limits tool rounds in one run. Preserve the [consumed budget](../execution-model.md#step-budget) if an integration spans native runs. Apply [live settings](../runtime-mutability.md#which-settings-apply) only at supported boundaries.

Use conversation abort and verify the affected submissions and recorded stop before acknowledging cancellation. Project committed entries and submission outcomes through the same settlement rules for reads and watches. Watch deltas are transient. Use native paging and compaction; a compacted context must not replace public history.

## Integration checks

Run [H1–H12](../harness-contract.md#conformance-cases). In particular:

- Throw after provisional admission. Then commit, lose the response and retry after replacement. Only the committed case retains both receipt and submission.
- Hold the final model response and attempt a targeted steer. Verify refusal or correct incorporation or cancellation, with no entry in the next run.
- Park on the last allowed tool round. Replace the worker, repeat with a missing gate, and race duplicate decisions with cancellation. Verify the task, action log, remaining budget and every dependent message.
- Fail or abort a run with a pending queue. Verify eligible follow-ups progress without another caller and canceled inputs stay canceled.
