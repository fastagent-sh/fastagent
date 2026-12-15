---
title: Declarative requirements
status: proposed
---

# Declarative requirements

> **Proposed authoring contract.** The [released configuration](../packages/fastagent/src/harnesses/define.ts) does not accept this `requirements` field. The [released `needs()`](../docs/secrets.md) declares secrets, not workspace or command requirements.

**The agent declares what it needs. FastAgent coordinates how those needs are met. The deployment supplies the resources.** A requirement is a minimum capability, never permission to use it.

## Authoring surface

Use the optional `requirements` field of `defineAgent()` for program-wide needs. Keep a dependency used by only one tool on that tool. A caller invoking an agent does not choose its infrastructure or resubmit its requirements.

```ts
import type { Needs, SecretSpec, SecretValues } from "@fastagent-sh/fastagent";

type Requirements = {
  readonly workspace?: "readable" | "writable" | "durable";
  readonly commands?: Readonly<Record<string, "*" | `>=${string}`>>;
};

declare function needs<T, const S extends readonly SecretSpec[] = readonly []>(
  requirements: Requirements & { readonly secrets?: S },
  build: (values: SecretValues<S>) => T,
): Needs<T> & { readonly requirements: Requirements };
```

For example, an agent that writes and reuses analysis programs needs a durable workspace and Python. Editing video adds an FFmpeg dependency only when the rendering tool is part of the deployment.

```ts
const requirements = {
  workspace: "durable",
  commands: { python3: ">=3.12" },
} satisfies Requirements;

export default defineAgent({ requirements });
```

The candidate tool form extends `needs()` so the dependency names are available **before** constructing the tool. A secret-only declaration can use the existing list form. The factory receives only its declared secret values, typed by `SecretValues<S>`. It does not receive infrastructure handles or all agent secrets.

```ts
export default needs(
  { workspace: "writable", commands: { ffmpeg: ">=7" }, secrets: ["MEDIA_API_KEY"] },
  ({ MEDIA_API_KEY }) => makeRenderTool(MEDIA_API_KEY),
);
```

`makeRenderTool` is application code. Here the tool uses FFmpeg and an authenticated media service. A purely local renderer would omit `secrets`. Do not duplicate the names from tools, providers, or MCP configuration in a global secret list.

## Workspace requirements

The values are shorthand for nested **minimum capabilities** of the [working files](workspace.md), not storage modes or security profiles.

| Declaration | What the consumer needs | What it does not ask for |
| --- | --- | --- |
| Omitted | No additional workspace requirement from this declaration | Disabling tools or forbidding files |
| `"readable"` | Read authorized workspace files | Write access or persistence |
| `"writable"` | Read and change working files | Retention across replacement or destruction after use |
| `"durable"` | Read, change, and recover saved working files under the [durability contract](durability.md#durable-workspace) | Version history or an immutable copy of every edit |

A retained writable volume can satisfy `"writable"`. A read-only mount can satisfy `"readable"` but cannot satisfy `"writable"`, even if its files persist. Restricting access to read-only is deployment policy. Requiring deletion after use is a separate retention policy. Neither is a value of `workspace`.

## What FastAgent can derive

| Source | Minimum requirement |
| --- | --- |
| Enabled workspace `read` | Readable working files |
| Enabled `write` or `edit` | Writable working files. A write alone does not imply durability. |
| Enabled `bash` | A permitted shell at the selected execution location. No assumption about write access or installed programs. |
| Tool or provider declaration | Its explicit dependencies at its own location, with the source retained for diagnostics |
| MCP configuration | Its declared credential references and configured launch or connection requirements. Do not infer the remote server's filesystem. |

Use the actual selected tools, including defaults. Omitting `requirements` on an agent with coding tools does not remove their needs. An API-only agent can disable coding tools. FastAgent does not infer dependencies from tool names, prompts, model output, source code, or arbitrary shell commands.

## Combining declarations

1. Collect explicit requirements, selected tool metadata, and existing credential declarations without reading secret values or executing factories. Source and package loading must produce equivalent requirements for the same revision.
2. Preserve the consumer and [execution location](environment.md#where-to-check) of each requirement. An agent-level command targets the agent's code execution environment. A tool-level command targets that tool. Never combine host and sandbox evidence. Refuse an ambiguous required location rather than guessing.
3. All applicable constraints must hold. For the same workspace, use the strongest minimum. For the same executable in the same environment, use the highest numeric minimum; it also satisfies `"*"`. Check authorization separately for each consumer. No declaration can broaden another tool's permissions or secret scope.
4. Resolve credentials per consumer. An optional secret may be absent for that consumer. If another selected consumer requires it, absence still blocks that consumer. Never persist credential values as part of a definition or recovery record.

Only aggregate metadata from components selected for the deployment. If a factory needs credentials, its requirements must be known without running it. A tool-specific declaration cannot weaken an agent-level requirement. Hiding it for one conversation does not change the installed program. Never drop a selected tool simply because its requirements failed. An application that needs a fallback must configure that alternative explicitly.

## Validation and failure

- **Definition load or build:** reject unknown fields, invalid values, and malformed [command constraints](environment.md#command-checks). No live resources or credential values are required to check the declaration itself.
- **Activation:** validate the selected configuration against deployment policy and the actual resources. Missing required capabilities or credentials prevent readiness. Name each incompatible consumer and the unmet minimum, not just the last declaration. Preserve an already created instance under the [activation failure contract](instance-opening.md#interrupted-creation). Initialization alone and authorized inspection do not require a working tool environment.
- **Dispatch and recovery:** verify that the binding and authority are still valid. If a requirement no longer holds, stop dependent work before dispatch. Preserve confirmed progress and report the blocker. A newly enabled tool must pass its checks before becoming available.

The error must identify the declaring component, requirement, actual location, safe observation, and next action. Distinguish a missing resource from a denied or unverifiable one. A stronger physical resource is acceptable only within the caller's authorized scope. For example, if an isolated read-only tool and a writer share a volume, refuse the combination unless the deployment can enforce both access policies.

## Acceptance cases

1. Load the same source and package without credentials. Compare requirement names, constraints, and consumers. Reject invalid declarations without running a tool or provisioning resources.
2. Disable coding tools on an API-only agent with no file dependencies. Verify it needs no workspace. Enable `read`, then `edit`, against read-only storage. Only the latter configuration must fail for lack of write access.
3. Give a writer temporary storage, then require durability. Reject the second configuration. A durable volume must also work for a writer that only requests `"writable"`.
4. Supply a reader and writer on the same retained volume. Verify the reader cannot write under its read-only policy. Denying a required writer must not silently disable it or weaken isolation.
5. Require FFmpeg 6 and 7 at one location in both declaration orders. Version 6 fails; 7 passes. Move one consumer to a different location and verify both independently.
6. Bind two tools with disjoint secret lists. Check factory inputs, optional absence, missing required values, and rotation. No unrelated secret may reach another tool, sandbox, log, or saved declaration.
