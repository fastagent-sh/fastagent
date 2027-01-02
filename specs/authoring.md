---
title: Agent authoring
status: proposed
---

# Agent authoring

> **Proposed authoring contract.** See [embedding](../docs/embedding.md) and [tools](../docs/tools.md) for the released SDK. The application chooses its structure. Conventions start inside an explicitly selected program.

## Start in an application

Use an existing TypeScript or ESM program, a trusted package export or an agent directory. The application may construct a native extension with an ordinary function. Capture the intended business client per instance, not in shared mutable module state.

```ts
import { loadAgent } from "@fastagent-sh/fastagent/pi";
import { support } from "@acme/agents/support";

const agent = await loadAgent(support(orders), { id: installation.agentId, models });
try {
  const result = await agent.invoke({ content: "Check order 42" });
  console.log(result.id, result.status);
} finally {
  await agent.close();
}
```

The subpath identifies the integration; the program is a native Pi Durable extension. Keep its tools, prompt sections, hooks and documents. No FastAgent definition, plugin registry or per-tool wrapper is required. The [lifecycle](instance-opening.md#four-operations) has the same meaning for local directories and native programs.

## Add a tool

In a selected directory discover `tools/**/*.tool.ts` or its JavaScript form `tools/**/*.tool.js`. Each entry default-exports one native tool. Its native name, not the path, determines its identity. Helpers, tests and shared libraries are ordinary imports. Reject duplicate names, two forms of one entry, missing exports and discovery outside the selected tree. Do not search a second tools directory.

For example, a Pi tool can re-export an existing native definition:

```ts
// tools/analytics/rate.tool.ts
export { rate as default } from "@acme/analytics";
```

Use the harness's own schema and execution contract. A schema shown to the model does not prove the type reaching the implementation. Check validation, coercion, transformation and business constraints at the actual call, including nested and resumed calls. A converter alone is not validation.

## Choose the source explicitly

```text
<agent-directory>/
  instructions.md
  fastagent.config.ts
  mcp.json
  skills/research/SKILL.md
  skills/research/references/
  tools/analytics/rate.tool.ts
  prompts/weekly-report.prompt.md
  prompts/review-pr.prompt.ts
```

Use only the files needed. A bare `instructions.md` is sufficient. Neither the directory's name nor its parent layout is prescribed. Place multiple programs anywhere in a monorepo and share code through explicit imports or npm exports. Do not search the working directory, module neighbors, ancestors, home, developer configuration or the agent's workspace for additional resources. A trusted application can explicitly select other sources.

| Concern | Convention |
| --- | --- |
| What the agent is | `instructions.md` is the sole production instruction convention. Developer files such as `AGENTS.md` are not implicit input. Disable native ambient discovery where necessary. |
| How it works | [Agent Skills](https://agentskills.io/specification) in `skills/<name>/SKILL.md`. Expose discovery information first, load instructions on use and ship referenced resources. A skill grants no new authority. |
| What it can execute | Native tools and explicitly connected MCP servers. |
| What a caller can request | Named templates in `prompts/*.prompt.md` or `prompts/*.prompt.ts`, with emitted JavaScript for code. The filename stem identifies the prompt. |

Reject duplicate names within a resource kind. A prompt and skill may share a name. Callers can compose content themselves or ask for a named prompt via [the same invocation](agent-api.md#first-call). Keep content literal, including leading slashes. Server composition validates arguments and resolves ordered, explicitly requested skills before admission. Preserve the accepted input across edits and removal; never re-render an equivalent retry. A skill activation promises delivery of instructions, not model compliance.

For MCP, prefer an existing client or a trusted program-local `mcp.json` with `mcpServers`. This is a configuration convention, not an MCP wire standard. Distinguish HTTP URL and headers from stdio command, arguments and projected environment. Reject ambiguous sources and tool collisions. Enforce explicit subsets even if a server adds tools. A stdio child must not receive unrelated application credentials.

## Decide what goes where

| Concern | Owner |
| --- | --- |
| Behavior, model preference, native budget and tool selection | Agent program |
| Business clients, policy, caller identity and account bindings | Application |
| Concrete model access, credentials, storage, execution location and isolation | Trusted host or deployment |
| Requests, session selection and decisions | Authorized [caller](agent-api.md#first-call) |

The ordinary `AgentConfig` surface has five optional fields. Use TypeScript `satisfies` for author feedback and validate runtime inputs as well.

```ts
import type { AgentConfig } from "@fastagent-sh/fastagent";

export default {
  model: "company/reasoning",
  thinkingLevel: "high",
  maxSteps: 20,
  builtinTools: ["read", "write", "edit", "bash"],
  environment: { workspace: "durable" },
} satisfies AgentConfig;
```

`model` is a `provider/modelId` preference. When supplied, `maxSteps` must be a positive safe integer in the integration's [documented unit](execution-model.md#step-budget). Omission adds no program limit; host and harness policies still apply. `environment` expresses needed behavior, not a vendor binding. Keep native registries, advanced harness options, storage, credentials, optional sandboxes and code mode in trusted composition.

## Select tools

Omitting `builtinTools` or supplying an empty list selects no built-ins. A [generated project](developer-experience.md#first-five-minutes) writes its choice into source. CLI, SDK, build and deployment must not add or drop tools based on the invocation path. An API-only program need not allocate a workspace.

Registration, visibility to the model, callability by another tool and authorization are distinct. Check the effective selection after native registration. Selecting Bash uses the deployment's system shell by default; directory selection does not confine it. Respect [required execution boundaries](environment.md#where-to-check).

## Acceptance cases

1. Define a text-only agent inside an application containing unrelated instructions, tools and MCP configuration. Place lookalikes in the workspace. Verify the actual model input, offered tools and required bindings. Verify no unrelated module loads and no built-in file or shell tool is offered.
2. Add a typed tool and a skill with a referenced file. Move the tool to an imported module, then reuse it in a directory and an installed package. Compare the result, skill access and declared inputs. Verify missing required configuration blocks dependent work and two instances receive independent values.
3. Compile the public examples under strict TypeScript with exact optional properties. Check literal and supported library schemas, optional fields and invalid accesses. Compare a string-to-number validator with a converter alone. Check the actual argument type in `execute`. With 30 clicks, verify that 2,000 impressions yield 1.5% and zero impressions never reach the calculation. Inspect the tool result separately from the final reply.
4. Exercise duplicate names from static declarations and factories, conflicting server sources and ambiguous entries. Verify actionable refusals without model execution. Compare discovered and explicitly imported native tools in source and package builds, including requirements and duplicate detection.
5. Use the same host and caller with a compatible native program. Apply [P8–P12](portability.md#portability-checks) without requiring native tools to be rewritten.
6. Compare a bare directory with a generated project. Verify the latter offers exactly the four declared built-ins. Remove the selection, rebuild and verify neither CLI nor embedded loading adds them. Test named prompts and explicit skills against actual model input, including a fresh session with no accidental activation.
7. Accept an omitted `maxSteps` and a limit of one. Reject zero, negative, fractional, non-finite and unsafe integer values before execution. Check the effective [step budget](execution-model.md#step-budget) under host limits.
