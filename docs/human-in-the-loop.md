---
title: Human-in-the-Loop (HITL) Governance
description: "Pause agent turns at $0 compute for HITL approvals and structured input, re-verify permissions with verifyApproval, and resume via CLI or AG-UI."
status: current
---

# Human-in-the-Loop (HITL) Governance

[← Docs](README.md) · **English** · [简体中文](zh-CN/human-in-the-loop.md) · [日本語](ja/human-in-the-loop.md)

Production agents move from read-only analysis to real-world actions: issuing refunds, merging pull requests, updating CRM records, or rotating infrastructure. FastAgent builds Human-in-the-Loop (HITL) governance directly into the shared serving layer so **every runtime harness (`pi-durable` and `dsh`) enforces identical approval and structured-input pauses**.

While a turn waits for a human decision:
- Every pending interrupt is persisted in durable storage (SQLite or PostgreSQL) before acknowledgment.
- **`agent.busy()` returns `false`**, so scale-to-zero hosts (Fly.io, Railway, Cloud Run, AWS AgentCore) suspend cleanly to **$0 compute** until a human responds hours or days later.
- On wake, FastAgent re-verifies normalized arguments, approval policy metadata, sibling approvals in parallel rounds, and optional host responder authority (`verifyApproval`) before executing a single line of tool code.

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

Inside `defineTool`, call `await api.requestInput({ prompt, schema })` (`requestInput` is non-optional on `ToolExecutionApi`) when a tool needs structured parameters, an OTP, or a target choice from a human operator:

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

## 3. Combine `codemode` fan-out reads with top-level HITL gates

When [`codemode`](tools.md#single-turn-tool-batching-codemode) is enabled, FastAgent enforces strict read/write separation:
- Non-interactive read/query tools run inside the sandboxed `codemode` runtime (`Promise.all` fan-out and local JSON filtering in one model turn).
- Tools with `requiresApproval` or `api.requestInput()` are automatically excluded from `<codemode>` inline declarations and fail closed if called inside a script, instructing the model to invoke mutating tools as top-level tool calls where `awaiting_approval` (`$0` idle) and `verifyApproval` apply.

## 4. Resolve interrupts from callers, CLI, or AG-UI 1.0

When a turn pauses, `session.status` and `message.status` become `"awaiting_approval"` or `"input_required"`, and `message.interrupts` (plus `session.interrupts` and live `interrupt_requested` events) lists every `PendingInterrupt`.

### Programmatic (`openAgent` or `@fastagent-sh/client`)

```ts
const msg = await agent.invoke(
  { conversation: "refund:ch_991", content: "Refund $75 on charge ch_991" },
  { wait: 60 },
);

if (msg.status === "awaiting_approval") {
  for (const interrupt of msg.interrupts ?? []) {
    const resumed = await agent.messages.resolve(
      {
        sessionId: msg.sessionId,
        interruptId: interrupt.id,
        resolution: { action: "approve" }, // or { action: "deny", reason: "Duplicate request" }
        responder: "user:alice",
        idempotencyKey: `approve-${interrupt.id}`,
      },
      { wait: 120 },
    );
    console.log(resumed.status, resumed.answer?.text);
  }
}
```

For `"input"` interrupts (`msg.status === "input_required"`), pass `resolution: { action: "submit", input: { region: "eu-west-1", canaryPercent: 10 } }`. In parallel multi-tool rounds where several tools pause together, resolving one interrupt while others remain pending returns the still-paused `Message` immediately; resolving the final pending interrupt resumes the turn and streams/waits to completion.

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

Between the moment an agent requests approval and the moment a human clicks "Approve", permissions or policies may change (an operator loses their role, or a policy rule version bumps). On every `approve` resolution, FastAgent automatically re-checks:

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
- Retrying with the **same** `idempotencyKey` replays the settled result cleanly.
- A second caller with a **different** `idempotencyKey` receives `AgentError("conflict")` (HTTP `409`) whose `details.outcome` carries the winning `InterruptOutcome` (`status`, `resolvedBy`, `resolvedAt`, `reason`), so team UIs can immediately render *"Already approved by user:alice"*.

## Next steps

- Wire HITL interrupt & resume directly into frontend UIs in [Frontend & Multi-Agent Protocols](protocols.md).
- Embed `verifyApproval` alongside your own auth and RBAC in [Embedding](embedding.md).
- See how scale-to-zero hosts sleep at `$0` during approval waits in [Deploy](deploy.md) and [Benchmarks & Cost Model](benchmarks.md).
