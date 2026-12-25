---
title: Human-in-the-Loop (HITL) Governance
description: "Pause for approvals and structured input, recheck permissions with verifyApproval, and resume via CLI or AG-UI."
status: current
---

# Human-in-the-Loop (HITL) Governance

[← Docs](README.md) · **English** · [简体中文](zh-CN/human-in-the-loop.md) · [日本語](ja/human-in-the-loop.md)

Use `requiresApproval` to ask before a tool starts. Use `api.requestInput()` to collect structured input inside a tool. Both `pi-durable` and `dsh` expose these requests through the Agent API.

While a turn waits for a human decision:
- Every pending interrupt is persisted in durable storage (SQLite or PostgreSQL) before acknowledgment.
- A pending decision alone does not keep `agent.busy()` true. The host determines when to suspend compute and how to wake the agent.
- For approvals, FastAgent rechecks the operation and policy before dispatch. A tool requesting input has already started.

## 1. Gate mutating tools (`requiresApproval`)

Set `requiresApproval` on `defineTool` to pause before `execute()` runs:

```ts
// src/tools/issue-refund.ts
import { defineTool } from "@fastagent-sh/fastagent";

export default defineTool({
  name: "issue_refund",
  description: "Refund a customer charge.",
  parameters: {
    type: "object",
    properties: {
      chargeId: { type: "string" },
      amountCents: { type: "integer", minimum: 1 },
    },
    required: ["chargeId", "amountCents"],
    additionalProperties: false,
  } as const,
  // Conditional or policy-tagged approval:
  requiresApproval: ({ chargeId, amountCents }) => {
    if (amountCents <= 2_000) return false; // auto-approve <= $20
    return {
      summary: `Approve $${(amountCents / 100).toFixed(2)} refund for ${chargeId}`,
      includeArgs: true, // expose validated args on PendingInterrupt.args for review UIs
      policy: {
        ruleId: "high-value-refund",
        ruleVersion: "2026-q4",
        requiredRole: "billing-lead",
      },
    };
  },
  async execute({ chargeId, amountCents }) {
    return `Refunded ${amountCents} cents on ${chargeId}`;
  },
});
```

`requiresApproval` accepts:
- `true` or `false`
- A summary `string`
- `{ summary?, includeArgs?, policy?: { ruleId?, ruleVersion?, requiredRole? } }`
- A synchronous or `async` function `(parsedArgs) => ToolApprovalDecision` evaluated after schema validation.

### Gate MCP server tools

Gate an entire [MCP server](mcp.md) or specific mutating tools without writing wrapper code:

```ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-opus-5-5",
  mcpServers: {
    github: {
      type: "http",
      url: "https://mcp.github.example.com/mcp",
      headers: { Authorization: "Bearer ${GITHUB_MCP_TOKEN}" },
      requiresApproval: ["merge_pull_request", "delete_branch"], // or `true` for all tools
    },
  },
});
```

## 2. Request structured human input (`api.requestInput`)

Inside `defineTool`, use `await api.requestInput({ prompt, schema })` to request a target or other structured parameters.

> [!IMPORTANT]
> On resolution, the current runtime calls `execute` again from the beginning, even without a restart. Ask before making changes that must not repeat. Combine related fields in one request: successive calls in one tool invocation can ask the second question again instead of returning its answer. Do not collect secrets through a persisted input request.

```ts
// src/tools/select-region.ts
import { defineTool } from "@fastagent-sh/fastagent";

export default defineTool({
  name: "deploy_release",
  description: "Deploy a verified build after asking the operator for a target region.",
  parameters: {
    type: "object",
    properties: { version: { type: "string" } },
    required: ["version"],
  } as const,
  async execute({ version }, api) {
    const choice = await api.requestInput({
      prompt: `Select deployment region for ${version}`,
      schema: {
        type: "object",
        properties: {
          region: { type: "string", enum: ["us-east-1", "eu-west-1", "ap-northeast-1"] },
          canaryPercent: { type: "integer", minimum: 1, maximum: 100 },
        },
        required: ["region", "canaryPercent"],
        additionalProperties: false,
      } as const,
    });
    return `Deployed ${version} to ${choice.region} (${choice.canaryPercent}% canary)`;
  },
});
```

`schema` accepts any JSON Schema (`as const` inferred) or Standard JSON Schema v1 (Zod v4, Valibot, ArkType, Effect Schema). Submitted input is validated against `schema` before `messages.resolve` accepts it—invalid input rejects with `AgentError("invalid_request")` (`400`) while keeping the interrupt paused.

A single directly invoked tool can ask several questions in order. Each has its own interrupt ID, even when schemas match. On each response the tool runs again from the beginning. Keep prompts, schemas and question order stable, and put side effects **after** all questions. The runtime checks each saved answer against its original position, prompt and schema before returning it. A changed question or another pause in a parallel tool round produces a tool error. No JavaScript stack is restored.

## 3. Combine `codemode` fan-out reads with top-level HITL gates

Use [`codemode`](tools.md#single-turn-tool-batching-codemode) to batch non-interactive lookups. The runtime does not infer whether an arbitrary tool changes external state. Gate sensitive actions explicitly and enforce authorization in the tool or destination.

Tools declaring `requiresApproval` are excluded from the script's callable declarations. A tool that asks for input dynamically can still appear there. A script cannot collect a response through `api.requestInput()`. Invoke interactive tools directly instead.

## 4. Resolve interrupts from callers, CLI, or AG-UI 1.0

A message with both approval and input requests has status `awaiting_approval`. Inspect each item's `kind` in the current `message.interrupts` snapshot. A live `interrupt_requested` event describes one request, not the whole set.

### Programmatic (`openAgent` or `@fastagent-sh/client`)

Call this handler only after an authorized reviewer approves the specific request. Use a key saved for that decision and derive the reviewer ID from the authenticated host session.

```ts
import type { Agent, PendingInterrupt } from "@fastagent-sh/client";

export async function approveReviewed(
  agent: Agent,
  request: Extract<PendingInterrupt, { kind: "approval" }>,
  reviewerId: string,
  decisionKey: string,
) {
  return agent.messages.resolve(
    {
      sessionId: request.sessionId,
      interruptId: request.id,
      resolution: { action: "approve" },
      responder: reviewerId,
      idempotencyKey: decisionKey,
    },
    { wait: 120 },
  );
}
```

For `kind: "input"`, collect the requested fields and pass `resolution: { action: "submit", input: { region: "eu-west-1", canaryPercent: 10 } }`. Check the returned message after each decision. It can still have pending requests or change to `input_required` after the last approval.

### Non-blocking CLI (`fastagent invoke` & `fastagent interrupt`)

`fastagent invoke` never hangs waiting on a terminal—locally, via a running `fastagent dev` server, or against `--remote` / `--url`. When a turn hits an interrupt, `invoke` exits `2` immediately and prints the exact resume command to `stderr` (or `{ "type": "unfinished", ... }` with `--json`):

```bash
# 1. Inspect pending interrupts locally or on a saved remote
fastagent interrupt list --remote prod
fastagent interrupt list --remote prod --json

# 2. Approve, deny, or submit structured JSON input
fastagent interrupt approve int_01J... --session <sessionId> --remote prod
fastagent interrupt deny int_01J... --session <sessionId> --reason "Freeze window" --remote prod
fastagent interrupt submit int_01J... --session <sessionId> --data '{"region":"eu-west-1","canaryPercent":10}' --remote prod
```

### Frontend UIs (`AG-UI 1.0`)

[`@fastagent-sh/client/ag-ui`](protocols.md#2-ag-ui-10-fastagent-shclientag-ui) maps `PendingInterrupt` items directly onto normative AG-UI 1.0 `RUN_FINISHED` (`outcome: { type: "interrupt", interrupts }`) and resumes via `AgUiRunInput.resume` with zero custom glue.

## 5. Enforce responder authority & wake re-verification (`verifyApproval`)

Between the moment an agent requests approval and the moment a human clicks "Approve", permissions or policies may change (an operator loses their role, or a policy rule version bumps). Before dispatching an approved operation, FastAgent checks:

1. **Normalized argument hash & summary** against the current tool schema and `requiresApproval` policy.
2. **Policy metadata** (`ruleId`, `ruleVersion`, `requiredRole`).
3. **All previously approved sibling interrupts** in the same parallel tool round (preventing TOCTOU drift when one approver's role is revoked before the last sibling is approved).
4. **Your host's `verifyApproval` callback** on [`openAgent()`](embedding.md#1-open-the-agent):

```ts
const agent = await openAgent(definition, {
  root: "/var/lib/myapp/agent",
  secrets: { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY! },
  verifyApproval: async ({ responder, policy, interrupt, normalizedArgs }) => {
    if (!responder) {
      return { ok: false, reason: "Approver identity is required", mode: "reject" };
    }
    const roles = await iam.getRoles(responder);
    if (policy?.requiredRole && !roles.has(policy.requiredRole)) {
      // "reject" fails messages.resolve with AgentError("unauthorized") (HTTP 401) without consuming the interrupt
      return { ok: false, reason: `${responder} lacks role ${policy.requiredRole}`, mode: "reject" };
    }
    if (await freezeWindow.isActive()) {
      // Default ("supersede") retires the stale interrupt (`status: "superseded"`) and creates a fresh approval request
      return { ok: false, reason: "Deploy freeze became active; re-approval required" };
    }
    return { ok: true };
  },
});
```

### Concurrent team approvals (idempotent first-write-wins)

If two operators click "Approve" (or "Approve" vs "Deny") on the same interrupt simultaneously:
- Use the **same** `idempotencyKey` only to retry the **same response**. For the same interrupt, changing the decision, denial reason, submitted input or responder under that key returns `conflict` (HTTP `409`). An equivalent retry returns the owning message without running the tool again. The responder label does not authenticate the caller.
- A second caller with a **different** `idempotencyKey` receives `AgentError("conflict")` (HTTP `409`) whose `details.outcome` carries the winning `InterruptOutcome` (`status`, `resolvedBy`, `resolvedAt`, `reason`), so team UIs can immediately render *"Already approved by user:alice"*.

## Next steps

- Wire HITL interrupt & resume directly into frontend UIs in [Frontend & Multi-Agent Protocols](protocols.md).
- Embed `verifyApproval` alongside your own auth and RBAC in [Embedding](embedding.md).
- See deployment and idle-cost considerations in [Deploy](deploy.md) and [Benchmarks & Cost Model](benchmarks.md).
