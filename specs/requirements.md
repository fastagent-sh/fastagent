---
title: Declarative requirements
status: proposed
---

# Declarative requirements

> **Proposed authoring and deployment contract.** The [released SDK](../packages/fastagent/src/harnesses/local-agent.ts) uses `env` for the subprocess base environment and `secrets` for instance inputs. It uses [array-based `needs()`](../docs/secrets.md). Adopting the signatures below requires separate SDK review.

**Declare configuration where it is consumed. Supply values at deployment.** A requirement never grants access. The same package can run for different accounts without a rebuild. The syntax below is for shared authoring. A [native program](program-loading.md#what-the-author-supplies) can supply equivalent requirements through its integration. Verify the same consumer boundaries without rewriting each tool.

## Authoring surface

A coding agent that relies on saved files, Git and token-based GitHub CLI authentication can declare:

```ts
export default defineAgent({
  tools: ["bash"],
  environment: {
    workspace: "durable",
    executables: ["git", "gh"],
    env: {
      GH_TOKEN: { secret: true, description: "GitHub CLI token" },
      GH_REPO: { optional: true },
    },
  },
});
```

All three `environment` fields are optional. [Select built-in tools explicitly](authoring.md#select-tools). Omit `environment` when the enabled tools already describe everything the deployment must provide.

| Field | Required capability |
| --- | --- |
| `workspace?: "durable"` | Read, write and [recover saved files](workspace.md#when-a-write-counts-as-saved). Omission does not require discarding files. |
| `executables?: readonly string[]` | Resolve each executable name on the [actual shell's search path](environment.md#where-to-check). Names only, not command lines, install instructions or version constraints. |
| `env?: EnvDeclaration` | Deliver the declared variables to the agent's shell environment. **Any command or child process there may read them**, including agent-generated scripts. |

Neither `executables` nor `env` enables a shell. Reject these requirements if the program has no shell to receive them. `GH_TOKEN` configures `gh`; it does not by itself configure Git authentication or authorize a push. A deployment can provide Git credentials through a helper without exposing a private key to the shell.

## Consumer declarations

For a tool or provider, name each property after the factory option and use `env` to identify its deployment variable. Pass the factory directly:

```ts
export default needs(
  {
    apiKey: { env: "DUANG_API_KEY", secret: true },
    maxCostUsd: { env: "DUANG_MAX_COST_USD", default: "5" },
    integrationId: { env: "POSTIZ_INTEGRATION_ID", optional: true },
  },
  createPublisher,
);
```

`createPublisher` receives one options object: `{ apiKey: string; maxCostUsd: string; integrationId?: string }`. An inline factory can destructure those properties with the same inferred types. FastAgent omits missing optional properties. The publisher parses and validates the cost limit. It never needs to know the deployment variable names.

```ts
type EnvSpec = { readonly description?: string } & (
  | { readonly secret?: boolean; readonly optional?: boolean; readonly default?: never }
  | { readonly secret?: false; readonly optional?: never; readonly default: string }
);

type EnvDeclaration = Readonly<Record<string, EnvSpec>>;
type DependencySpec = EnvSpec & { readonly env: string };
```

`environment.env` maps variable names to `EnvSpec` directly. `needs()` maps local option names to `DependencySpec`. Both use the same rules:

- Validate the [variable name](../packages/fastagent/src/needs.ts) at the source: the shell declaration key or the factory declaration's `env` field. Inputs are required by default. Treat an unset or empty input as missing. Use a nonempty public default if declared, omit a missing optional input, otherwise refuse activation.
- Mark sensitive inputs with `secret: true`. Never put secrets in defaults or descriptions. FastAgent must not expose bound values in configuration reports, logs or errors. Consumers are responsible for keeping credentials out of their own outputs.
- Group declarations by deployment variable, never by local option name. List every consumer, require a value if any consumer requires it, and reject conflicting sensitivity or defaults (including a default on only one declaration). Sharing a variable does not merge access.

## What FastAgent can derive

Use the tools actually enabled, including defaults. Workspace `read` needs read access; `write` and `edit` need read and write access, not necessarily durability. `bash` needs a shell, not permission to install software or access the network. Include tool, provider and MCP input references without asking the agent author to repeat them.

## Deployment and delivery

The CLI takes declared inputs from the deployment environment. Local development can load `.env`; explicitly set host variables take precedence. Embedded applications supply the instance's `env` explicitly at activation, including when creation starts a worker. [Initialization alone](instance-opening.md#initialize-without-activating) requires no execution inputs. Never mutate or implicitly inherit the host's `process.env` to configure an embedded instance. Messages carry no deployment values.

Give each consumer only the values it declares and the deployment allows. A tool declaration does not supply a shell, model provider or MCP server. Adding a consumer requires deployment authorization even if the value is already bound. Never use the full input map as a child environment or allow a declaration to override host isolation controls. Filtering inputs does not isolate untrusted code running in the host process.

## Validation and failure

- **Load or build:** reject invalid declarations, unknown fields and conflicts before constructing consumers. For [statically inspectable packages](program-loading.md#source-and-package), derive metadata from the same declarations as the source. Include deployment variable names, descriptions, public defaults, required and secret flags, consumers and environment requirements. Exclude deployment values.
- **Inspect:** For a package with inspection data, `fastagent info` lists the [declared requirements](program-loading.md#source-and-package) without executing its JavaScript, reading credentials or allocating resources. Refuse static inspection if those data are unavailable. A valid package is not evidence that a deployment is ready.
- **Activate and recover:** check required inputs and [target capabilities](environment.md#where-to-check). Identify the consumer, missing or denied requirement, location and remedy without exposing values. Never store secrets in recovery records. Apply the [credential boundary](storage.md#credentials-and-recovery) to backups and restores. Do not silently disable tools or discard an [already created instance](instance-opening.md#interrupted-creation).

## Acceptance cases

1. Compare source and package requirements. Inspect the package without credentials with a sentinel that fails on JavaScript import. Verify no import, factory call or deployment value in metadata.
2. Use an API-only agent with no file dependencies or built-in file or shell tools. It needs no workspace. Enable `read`, then `edit`, against a read-only mount. Only the latter configuration requires write access.
3. Give a writer temporary storage, then require durability. Only the second configuration must fail. Repeat with a compatible retained volume; both succeed.
4. Share a volume between a restricted reader and an authorized writer. Enforce both policies or refuse the combination. Denying a required writer cannot silently remove it.
5. Bind distinct tool and shell secrets. Inspect factory inputs and a nested shell. Only the shell secret reaches the child. Neither appears in unrelated inputs, runtime diagnostics or recovery records. Deny a new shell binding on upgrade and verify no dispatch.
6. Check defaults, overrides, optional absence and empty required values. Reject secret defaults, conflicting declarations, invalid names, unknown fields and invalid workspace values before factory execution.
7. Run two instances of one package with different values in the same process. Reopen one with a replacement value. Check actual consumer inputs, the other instance and the unchanged host environment.
8. Map `DUANG_API_KEY` to `apiKey` in one factory and `token` in another. Verify one deployment input, two consumers and only the local property in each factory. Bind a different variable to `apiKey` in a third factory. Verify independent values and that supplying `apiKey` alone cannot satisfy `DUANG_API_KEY`.
