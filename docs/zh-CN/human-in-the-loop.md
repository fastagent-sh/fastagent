---
title: HITL（人类在环）治理
description: "以 $0 算力持久化休眠等待 HITL 审批与结构化输入，在唤醒前二次重检参数、策略版本与响应者权限，并通过 CLI、Agent API 或 AG-UI 1.0 无缝恢复。"
status: current
---

# HITL（人类在环）治理

[← 文档总览](README.md) · [English](../human-in-the-loop.md) · **简体中文** · [日本語](../ja/human-in-the-loop.md)

生产环境中的 Agent 正从只读分析走向真实业务写操作：发起退款、合并 PR、修改 CRM 记录或执行线上变更。FastAgent 将 HITL（人类在环）治理直接内建在共享服务层，使**每个运行时 Harness（`pi-durable` 与 `dsh`）执行完全一致的审批门禁与结构化输入暂停**。

当轮次等待人工确认时：
- 每个待处理中断在向调用方确认前已写入持久化存储（SQLite 或 PostgreSQL）。
- **`agent.busy()` 返回 `false`**，Scale-to-Zero 托管环境（Fly.io、Railway、Cloud Run、AWS AgentCore）会自动休眠至 **$0 算力**，即使数小时或数天后人工批复也能原位唤醒续跑。
- 唤醒执行前，FastAgent 会自动二次校验归一化参数哈希、审批策略版本、并行工具轮次中的同批审批项，以及可选的宿主权限回调（`verifyApproval`）。

## 1. 为写操作配置审批门禁（`requiresApproval`）

在 `defineTool` 上设置 `requiresApproval`，即可在 `execute()` 执行前进入持久化审批休眠：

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
  requiresApproval: ({ chargeId, amountCents }) => {
    if (amountCents <= 2_000) return false; // <= $20 自动放行
    return {
      summary: `Approve $${(amountCents / 100).toFixed(2)} refund for ${chargeId}`,
      includeArgs: true, // 在 PendingInterrupt.args 中附带已校验参数供审批界面展示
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

`requiresApproval` 支持：`true` / `false`、摘要字符串、`{ summary?, includeArgs?, policy?: { ruleId?, ruleVersion?, requiredRole? } }`，或参数校验后执行的同步/`async` 函数 `(parsedArgs) => ToolApprovalDecision`。

### 为 MCP 服务器工具加装门禁

无需编写包装代码，即可对整个 [MCP 服务器](mcp.md)或指定高危工具开启人工审批：

```ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-opus-5-5",
  mcpServers: {
    github: {
      type: "http",
      url: "https://mcp.github.example.com/mcp",
      headers: { Authorization: "Bearer ${GITHUB_MCP_TOKEN}" },
      requiresApproval: ["merge_pull_request", "delete_branch"], // 或设为 `true` 覆盖全部工具
    },
  },
});
```

## 2. 请求结构化人工输入（`api.requestInput`）

在 `defineTool` 内直接调用非可选方法 `await api.requestInput({ prompt, schema })`，向操作员请求结构化表单参数、验证码或部署目标：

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

`schema` 支持 JSON Schema（`as const` 类型推导）或任意 Standard JSON Schema v1（Zod v4、Valibot、ArkType、Effect Schema）。提交值未通过校验时，`messages.resolve` 会返回 `AgentError("invalid_request")`（`400`）并保持原中断挂起状态。

## 3. 与 `codemode` 组合：批量只读过滤 + 顶层 HITL 门禁

开启 [`codemode`](configuration.md#codemode-工具聚合) 后，FastAgent 强制执行读写分离：
- 非交互只读工具在沙箱化的 `codemode` 运行时内通过 `Promise.all` 单轮并发扇出并在本地裁剪大体积 JSON；
- 声明了 `requiresApproval` 或调用 `api.requestInput()` 的工具会自动从 `<codemode>` 声明中排除，若在脚本内强行调用会立即报错拒绝，引导模型将写操作作为顶层工具调用发起，完整走 `awaiting_approval`（`$0` 休眠）与 `verifyApproval` 二次重检。

## 4. 从代码、CLI 或 AG-UI 1.0 处理中断

轮次挂起时，`session.status` 与 `message.status` 变为 `"awaiting_approval"` 或 `"input_required"`，`message.interrupts` 列出了所有待处理的 `PendingInterrupt`。

### 代码调用（`openAgent` 或 `@fastagent-sh/client`）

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
        resolution: { action: "approve" }, // 或 { action: "deny", reason: "Duplicate request" }
        responder: "user:alice",
        idempotencyKey: `approve-${interrupt.id}`,
      },
      { wait: 120 },
    );
    console.log(resumed.status, resumed.answer?.text);
  }
}
```

对于 `"input"` 中断（`msg.status === "input_required"`），传入 `resolution: { action: "submit", input: { region: "eu-west-1", canaryPercent: 10 } }`。

### 非阻塞 CLI（`fastagent invoke` 与 `fastagent interrupt`）

无论本地直连、连接 `fastagent dev` 还是通过 `--remote` / `--url` 调用远端，命中中断时 `fastagent invoke` 都会立即以退出码 `2` 返回并在 `stderr` 打印可直接复制的恢复命令（`--json` 模式输出 `{ "type": "unfinished", ... }`）：

```bash
fastagent interrupt list --remote prod
fastagent interrupt approve int_01J... --session <sessionId> --remote prod
fastagent interrupt deny int_01J... --session <sessionId> --reason "Freeze window" --remote prod
fastagent interrupt submit int_01J... --session <sessionId> --data '{"region":"eu-west-1","canaryPercent":10}' --remote prod
```

### 前端标准协议（`AG-UI 1.0`）

[`@fastagent-sh/client/ag-ui`](protocols.md#2-ag-ui-10fastagent-shclientag-ui) 将 `PendingInterrupt` 直接映射为标准 AG-UI 1.0 的 `RUN_FINISHED`（`outcome: { type: "interrupt", interrupts }`），并通过 `AgUiRunInput.resume` 原生恢复。

## 5. 唤醒前权限与策略二次重检（`verifyApproval`）

从暂停到人工点击批准之间，操作员角色可能被回收或策略版本发生变更。每次批准恢复执行前，FastAgent 都会自动重检参数哈希、策略元数据（`ruleId` / `ruleVersion` / `requiredRole`）、同轮并行的其他已批准项，以及 [`openAgent()`](embedding.md#1-打开-agent) 上的 `verifyApproval` 回调：

```ts
const agent = await openAgent(definition, {
  root: "/var/lib/myapp/agent",
  secrets: { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY! },
  verifyApproval: async ({ responder, policy }) => {
    if (!responder) {
      return { ok: false, reason: "Approver identity is required", mode: "reject" };
    }
    const roles = await iam.getRoles(responder);
    if (policy?.requiredRole && !roles.has(policy.requiredRole)) {
      // "reject" 以 AgentError("unauthorized") (HTTP 401) 拒绝且不消耗原中断
      return { ok: false, reason: `${responder} lacks role ${policy.requiredRole}`, mode: "reject" };
    }
    if (await freezeWindow.isActive()) {
      // 默认 ("supersede") 将旧中断标记为 superseded 并生成新的待审批请求
      return { ok: false, reason: "Deploy freeze became active; re-approval required" };
    }
    return { ok: true };
  },
});
```

团队多人同时点击审批时，相同 `idempotencyKey` 幂等重放；不同 `idempotencyKey` 的后到请求收到 `AgentError("conflict")`（HTTP `409`），其 `details.outcome` 携带胜出的 `InterruptOutcome`（含 `resolvedBy` 与 `resolvedAt`），便于界面实时展示“已由 XX 批准”。

## 下一步

- 将 HITL 中断与恢复直接接入前端 UI：[前端与多智能体协议](protocols.md)
- 结合自有鉴权与 RBAC 实现 `verifyApproval`：[嵌入指南](embedding.md)
- 了解等待审批期间如何实现 `$0` 休眠：[部署指南](deploy.md) · [基准测试与成本模型](benchmarks.md)
