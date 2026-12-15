---
title: Declarative requirements
status: proposed
---

# Declarative requirements

> **Proposed authoring contract.** The [released configuration](../packages/fastagent/src/harnesses/define.ts) does not accept this `requirements` field.

**Declare what FastAgent must guarantee.** A requirement is a minimum capability, never permission to use it. The deployment supplies the resources and sets access policy.

## Authoring surface

The [X Growth Agent](reference-agent.md) needs its saved scripts and media after a worker disappears. The author declares that once:

```ts
export default defineAgent({
  requirements: { workspace: "durable" },
});
```

The only proposed field is `workspace?: "durable"`. It requires a workspace where the agent can read, write, and [recover saved work](workspace.md#when-a-write-counts-as-saved). A read-only mount or temporary directory alone cannot satisfy it. Individual tools still have their own access limits.

Omit `requirements` when the selected tools already describe everything the runtime must provide. Omission neither disables tools nor requires files to be discarded. Callers do not resubmit requirements with messages.

## What FastAgent can derive

Use the tools actually enabled, including defaults. Do not ask authors to repeat their requirements.

| Source | Required capability |
| --- | --- |
| Workspace `read` | Read authorized files. |
| Workspace `write` or `edit` | Read and change working files. A write alone does not imply durability. |
| `bash` | Run a shell at the selected location. This does not grant installation, network, or write access. |
| [`needs()`](../docs/secrets.md), provider or MCP configuration | Supply required credentials only to the declaring consumer. Optional credentials may be absent. |

A tool can check its own software prerequisites. FastAgent does not infer packages from prompts, scripts, or shell commands. Agents can [manage dependencies while working](environment.md#agent-managed-dependencies).

## Validation and failure

- **Load or build:** validate declarations without provisioning resources, reading secret values, or running credential-dependent factories. Reject unknown fields and unsupported values. Source and package must agree for the same program.
- **Activate:** validate required configuration, static inputs and resource bindings. Refuse known missing or denied requirements. Identify the consumer, location, unmet requirement and corrective action. Do not silently disable a selected tool. Preserve the [created instance](instance-opening.md#interrupted-creation) and allow authorized status inspection.
- **Dispatch and recovery:** acquire any deferred resources and verify capabilities [where tools run](environment.md#where-to-check) before dependent work. Enforce current authority separately for each consumer. A writer cannot grant a reader write access. Never store credential values in a definition or recovery record.

## Acceptance cases

1. Compare source and package requirements without credentials. Reject an unknown field and an invalid workspace value before constructing tools.
2. Disable coding tools on an API-only agent with no file dependencies. It needs no workspace. Enable `read`, then `edit`, against a read-only mount. Only the latter configuration requires write access.
3. Give a writer temporary storage, then require durability. Only the second configuration must fail. Repeat with a compatible retained volume; both succeed.
4. Share a volume between a restricted reader and an authorized writer. Enforce both policies or refuse the combination. Denying a required writer cannot silently remove it.
5. Bind two factories with different secret lists. Check scoped inputs, optional absence, and missing required values. No unrelated secret reaches another tool, sandbox, log, or saved declaration.
