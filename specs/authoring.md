---
title: Agent authoring
status: proposed
---

# Agent authoring

> **Target behavior.** Today [`defineAgent()`](../packages/fastagent/src/harnesses/define.ts) returns configuration, [embedding](../docs/embedding.md) uses a built package, and [coding tools](../docs/tools.md#built-in-coding-tools) are on by default. Review exact SDK signatures and migration separately before release.

## Start in an application

Define an agent in an existing application, [load a directory](#choose-the-source-explicitly), or import an installed package. Choose the source explicitly. Use `defineAgent()` for shared authoring or keep a [native program](program-loading.md#what-the-author-supplies) with its own tools and registration. Neither requires a particular project layout.

```ts
import { defineAgent } from "@fastagent-sh/fastagent";

export const analyst = defineAgent({
  instructions: "Explain campaign results. Distinguish observations from estimates.",
});
```

Pass `analyst` directly to [`createAgent()` or `startAgent()`](instance-opening.md#four-operations). The host can supply the model and credentials. No project directory, program name, build step or instance configuration is required to define the agent.

`defineAgent()` takes values and returns a reusable definition synchronously. Instructions are text, never a path. Do not discover files or import additional tools from the module's neighbors, process working directory or instance workspace. Defining an agent does not call a factory, contact a server or start a worker.

## Add a tool

Keep business logic in ordinary functions. Describe the model-facing operation once:

```ts
import { defineAgent, defineTool } from "@fastagent-sh/fastagent";

const rate = defineTool({
  name: "click_rate",
  description: "Calculate the percentage of impressions that resulted in clicks.",
  parameters: {
    type: "object",
    properties: {
      clicks: { type: "integer", minimum: 0 },
      impressions: { type: "integer", minimum: 1 },
    },
    required: ["clicks", "impressions"],
  },
  execute({ clicks, impressions }) {
    return `${(100 * clicks) / impressions}%`;
  },
});

export default defineAgent({
  instructions: "Report click-through rates for the supplied campaigns.",
  tools: [rate],
});
```

Infer arguments from inline literal schemas without a cast. Enforce declared constraints before the business function runs. Reuse native validation where sufficient; refuse unsupported constraints. A bare function has no model-facing schema. Do not infer one from TypeScript source.

A Standard JSON Schema converter describes shapes. Infer transformed output only when a validator produces that value for `execute`. Without such a validator, pass checked input with its input type or reject the schema. Describing string input and numeric output does not convert `"4"` to `4`.

Use the same tool value after moving it to another module. A tool that needs configuration can export [`needs(declarations, factory)`](requirements.md#consumer-declarations); put that export directly in `tools`. Do not call the factory or repeat its inputs in the agent definition. A native tool that depends on a harness transaction or continuation belongs in its [native program](program-loading.md#what-the-author-supplies).

## Choose the source explicitly

| Source | How it contributes to the definition |
| --- | --- |
| TypeScript module | Import or export the definition directly. Use `tools` for built-in and authored tools and `skills` for inline skills with a name, description and Markdown content. Use normal imports to share values. |
| Agent directory | Load the selected directory. Use `SYSTEM.md` for instructions, `AGENTS.md` for project context, `skills/` for file-backed skills, `prompts/` for templates, `.mcp.json` for servers and `src/tools/` for tool modules. All are optional. |
| Native component | Select the integration explicitly. Preserve its native registration, hooks and state. Do not require the author to translate them to shared tools. |

`loadDefinition(directory)` asynchronously assembles a definition from the [selected directory](developer-experience.md#embed-from-source-or-deploy-a-package). It can execute trusted source modules. Like `defineAgent()`, it returns a reusable definition without creating or opening an instance. Neither route requires an `index.ts` wrapper. The optional `fastagent.config.ts` supplies directory configuration, not a second definition.

Do not merge an explicit module with a neighboring project by convention. Reject ambiguous entry selection. In a directory, an imported tool can be re-exported as a tool module. Reject duplicate tool, skill or MCP server names within the program, identifying both sources. Detect known conflicts before constructing consumers and check factory results and discovered server tools before exposing them. Deliberate deployment overrides are separate from program assembly.

A trusted application can import an ordinary npm package directly. For [static inspection or FastAgent package loading](program-loading.md#source-and-package), use `fastagent build` or the host's build tools to produce the entry, resources and matching inspection data.

## Decide what goes where

| Decision | Owner |
| --- | --- |
| Instructions, tools, skills, MCP server declarations, provider definitions and required native behavior | Program. Use `mcpServers` and `providers` for programmatic configuration. Declare [requirements](requirements.md#authoring-surface), never deployed values. |
| Model, thinking level and step limit | Program defaults. The deployment supplies or overrides defaults; [session settings](runtime-mutability.md#which-settings-apply) apply to that session. |
| Storage, workspace binding, sandbox provider, credentials and actual grants | Deployment. A target must satisfy program requirements. Selecting a tool does not grant access to a resource. |
| What to ask and which session to continue | Caller, through the [Agent API](agent-api.md#first-call). A request does not register tools or reconfigure the program. |

## Select tools

Use one `tools` list in `defineAgent()` or directory configuration. Mix built-in selectors, tool values and [`needs()` declarations](requirements.md#consumer-declarations). Strings select only built-ins: `"read"`, `"write"`, `"edit"` and `"bash"`. The corresponding imports are equivalent selectors, not functions that access the host directly.

```ts
import { defineAgent } from "@fastagent-sh/fastagent";
import { read } from "@fastagent-sh/fastagent/tools";
import rate from "./rate.ts";

export default defineAgent({
  instructions: "Read the campaign data and save a report.",
  tools: [read, "write", rate],
});
```

Here `./rate.ts` default-exports the [tool above](#add-a-tool). Pass the value, not its name. Reject unknown strings and duplicate effective names, including `[read, "read"]`. Derive [resource requirements](requirements.md#what-fastagent-can-derive) from the same selection for either spelling.

**Built-in file and shell tools are opt-in.** Omitting `tools` or passing `[]` selects none. Tools discovered in the selected directory, MCP tools and native registrations remain separate sources. The [CLI quickstart](developer-experience.md#first-five-minutes) declares its file tools in the generated project. Running the CLI does not add tools. Neither an instruction nor a workspace requirement enables a shell. Loading a skill must not require general filesystem access.

A session's tool selection restricts what the harness offers; it does not register implementations or replace [dispatch authorization](runtime-mutability.md#which-settings-apply).

## Acceptance cases

1. Define a text-only agent inside an application containing unrelated instructions, tools and MCP configuration. Place lookalikes in the workspace. Verify the actual model input, offered tools and required bindings. Verify no unrelated module loads and no built-in file or shell tool is offered.
2. Add a typed tool and an inline skill. Move the tool to an imported module, then reuse it in a directory and an installed package. Compare the result, skill access and declared inputs. Verify missing required configuration prevents work and two instances receive independent values.
3. Compile the public examples under strict TypeScript with exact optional properties. Check literal and supported library schemas, optional fields and invalid accesses. Compare a string-to-number validator with a converter alone. Check the actual argument type in `execute`. With 30 clicks, verify that 2,000 impressions yield 1.5% and zero impressions never reach the calculation. Inspect the tool result separately from the final reply.
4. Exercise duplicate names from static declarations and factories, conflicting server sources and ambiguous entries. Verify actionable refusals without model execution. Compare string and imported selectors in source and package builds, including requirements and duplicate detection.
5. Use the same host and caller with a compatible native definition. Apply [P8–P12](portability.md#portability-checks) without requiring native tools to be rewritten.
6. Compare a bare directory with a CLI-generated project. Verify that the checklist works with the declared file tools and no shell. Remove the selection, rebuild and check that neither the CLI nor the embedded host adds those tools.
