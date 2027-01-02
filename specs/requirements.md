---
title: Declarative requirements
status: proposed
---

# Declarative requirements

> **Proposed contract.** For current configuration see [secrets](../docs/secrets.md). A requirement describes a prerequisite. It cannot grant authority.

## Authoring surface

An application can construct its own clients, read its trusted environment and import ordinary dependencies. Use [native composition](program-loading.md#what-the-author-supplies) when it already supplies a resource. Do not require every program to describe every dependency in a second manifest.

Use `environment: { workspace: "durable" }` in [program configuration](authoring.md#decide-what-goes-where) to require retained working files across worker replacement. This does not enable tools, impose confinement, grant network access or pin a sandbox vendor. The distribution supplies retained storage by default for its generated local project. An API-only program may have no filesystem needs.

A program that must run Git can declare that prerequisite through its integration. Check Git where commands run; a copy on the worker does not satisfy a remote requirement. A command discovered during a task can instead fail locally and let the agent adapt. Do not infer all future software needs from prose.

## Consumer declarations

A tool may close over a trusted client. A host that automates binding may also use an optional helper such as `needs()` to associate deployment variable names with local consumer inputs. This is not a required tool factory protocol. Preserve equivalent native declarations without translating them to a common SDK.

- Validate input names, presence, optionality and permitted non-secret defaults before delivering inputs to the affected consumer. Empty required values are missing. Secrets must have no public default or value in a description.
- Group references by deployment variable, not local option name. Preserve all consumers and their independent grants. Reject conflicting declarations. Allow two factories to name the same deployment variable differently.
- Shell, model, MCP and business tool bindings are separate. Pass necessary base variables and specifically authorized values to subprocesses. Do not automatically forward application or model credentials, including through a nested tool. Projecting variables does not confine the process.
- Resolve the effective model in order: explicit session selection, explicit SDK or CLI selection, `FASTAGENT_MODEL` in the CLI environment, program default, then an unambiguous authorized recommendation. Use only the caller's allowed scope. A configured credential alone grants no permission to use that account.
- Without an explicit choice, use a single authorized provider's applicable native recommendation or sole eligible model. If ambiguous, missing or invalid, request selection. Never choose by catalog order, hardcode a commercial default or switch account, endpoint or cost boundary on failure. An unrelated provider outage must not block a valid explicit selection. Checking credentials does not prove a future request will succeed.

## What FastAgent can derive

Use the tools actually enabled, including defaults. Workspace `read` needs read access; `write` and `edit` need read and write access, not necessarily durability. `bash` needs a shell, not permission to install software or access the network. Include tool, provider and MCP input references without asking the agent author to repeat them.

## Deployment and delivery

Local CLI configuration can load a project `.env`; explicitly set host values take precedence. Embedded applications can bind existing registries, clients or selected inputs without mutating global process state. Do not scan an ambient environment on behalf of embedded instances. Messages are not a deployment channel.

Scope grants by operation, even when using one image:

| Operation | What to provide |
| --- | --- |
| Build | Source and build inputs. Use a build-only secret mount for private dependencies when needed. Do not require production database, model or tool access. |
| [Provision without activation](instance-opening.md#initialize-without-activating) | Access to establish state, required files and the identity binding. No model, business tool or serving credentials. A separate service or job can omit them. Skipping service dependencies alone does not remove inherited inputs. |
| Run | Bind the intended account and authorized inputs at activation. Deliver them to consumers as needed and check [current authority](runtime-mutability.md#what-stays-current) before use. |

Give each consumer only the values it declares and the deployment allows. A tool declaration does not supply a shell, model provider or MCP server. Adding a consumer requires deployment authorization even if the value is already bound. Never use the full input map as a child environment or allow a declaration to override host isolation controls. Filtering inputs does not isolate untrusted code running in the host process.

## Validation and failure

- **Load or build:** reject invalid declarations, unknown fields and conflicts before constructing consumers. For [statically inspectable packages](program-loading.md#source-and-package), derive metadata from the same declarations as the source. Include deployment variable names, descriptions, public defaults, required and secret flags, consumers and environment requirements. Exclude deployment values.
- **Inspect:** For a package with inspection data, `fastagent info` lists the [declared requirements](program-loading.md#source-and-package) without executing its JavaScript, reading credentials or allocating resources. Refuse static inspection if those data are unavailable. A valid package is not evidence that a deployment is ready.
- **Activate and recover:** check required inputs and [target capabilities](environment.md#where-to-check). Identify the consumer, missing or denied requirement, location and remedy without exposing values. Never store secrets in recovery records. Apply the [credential boundary](storage.md#credentials-and-recovery) to backups and restores. Do not silently disable tools or discard an [already created instance](instance-opening.md#interrupted-creation). Check before making the corresponding promise. Defer acquisition where possible. Block only dependent work if isolation is reliable; refuse activation when an essential binding cannot be established.

## Acceptance cases

1. Compare source and package requirements. Inspect the package without credentials with a sentinel that fails on JavaScript import. Verify no import, factory call or deployment value in metadata.
2. Use an API-only agent with no file dependencies or built-in file or shell tools. It needs no workspace. Enable `read`, then `edit`, against a read-only mount. Only the latter configuration requires write access.
3. Give a writer temporary storage, then require durability. Only the second configuration must fail. Repeat with a compatible retained volume; both succeed.
4. Share a volume between a restricted reader and an authorized writer. Enforce both policies or refuse the combination. Denying a required writer cannot silently remove it.
5. Bind distinct tool and shell secrets. Inspect factory inputs and a nested shell. Only the shell secret reaches the child. Neither appears in unrelated inputs, runtime diagnostics or recovery records. Deny a new shell binding on upgrade and verify no dispatch.
6. Check defaults, overrides, optional absence and empty required values. Reject secret defaults, conflicting declarations, invalid names, unknown fields and invalid workspace values before factory execution.
7. Run two instances of one package with different values in the same process. Reopen one with a replacement value. Check actual consumer inputs, the other instance and the unchanged host environment.
8. Map `DUANG_API_KEY` to `apiKey` in one factory and `token` in another. Verify one deployment input, two consumers and only the local property in each factory. Bind a different variable to `apiKey` in a third factory. Verify independent values and that supplying `apiKey` alone cannot satisfy `DUANG_API_KEY`.
9. With a controlled registry test no provider, one eligible model, one valid recommendation among several, invalid recommendations, multiple eligible accounts and an unavailable explicit choice. Verify precedence at the actual provider, no unauthorized fallback and no live calls during setup, build or offline testing.
10. Use distinct fixture grants for a private dependency, provisioning and publication. Inspect actual environment variables and mounted secrets at each stage. Build and provision without runtime grants. Verify the worker receives no build secret and that only the authorized publisher receives the publication input.
