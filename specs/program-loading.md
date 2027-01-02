---
title: Agent definitions and program loading
status: proposed
---

# Agent definitions and program loading

> **Proposed contract.** The [released package format](../docs/packaging-and-ci.md) does not provide the native program entries or static inspection described here. This proposal does not select SDK signatures or a metadata layout.

**Define the [program](domain-model.md#from-source-to-a-definition) once. Bind it separately for each instance.** A reusable source or package can serve two accounts without sharing their credentials, sessions or mutable plugin state. Any assembled definition is an internal representation, not a mandatory public input.

## What the author supplies

- **Shared authoring.** [Define an agent in TypeScript or load an agent directory](authoring.md#choose-the-source-explicitly). Use Markdown, skills, prompt templates, MCP servers and TypeScript tools.
- **Native authoring.** Keep an existing [Pi Durable extension](integrations/pi-durable.md#native-programs) or [DSH plugin](integrations/dsh.md#native-programs). Supply the native code and identify its required harness and deployment inputs. A supported integration can load the program without requiring a FastAgent wrapper around each tool, hook or service.

These choices can coexist. For example, the X Growth Agent can ship a shared research skill and a Pi extension that records measurements in a conversation document. The skill can be used elsewhere. The combined program requires compatible Pi behavior even if another harness accepts the same tool schema.

The entry must let a replacement construct the program again. An application that opens storage and starts its own loop on import must separate that startup from its reusable code. Loading a program neither adopts an active worker nor [imports its history](storage.md#backup-move-and-restore).

## Source and package

An ordinary npm package can distribute the program. The package or host identifies the entry and the integration that understands it. Do not infer native semantics from a tool's shape or an installed dependency. An existing library can stay unchanged when the consuming agent package supplies this information.

Use ordinary ESM exports, matching type declarations where needed and complete resources located relative to their owning module (for example with `import.meta.url`). Emit JavaScript for npm consumers. Check the actual tarball: TypeScript compilation alone does not copy Markdown, skill assets or referenced data. Allow an application's own build; require neither a private package format nor a compiler plugin.

**Public package boundaries.** `create-fastagent` is the lightweight standalone initializer. `@fastagent-sh/fastagent` supplies the local SDK, CLI and default Pi Durable combination with local SQLite. Keep the kernel internally independent; no additional public core or Pi package is required. `@fastagent-sh/fastagent/pi` selects native Pi semantics for `createAgent` and `loadAgent`. Keep native-only declarations off general entry points. `@fastagent-sh/client` is sufficient for remote access. Additional harnesses, cloud SDKs and specialized environments are opt-in.

Declare dependencies directly imported by the program. Resolve shared native dependencies deliberately; an optional peer can still leak through a root declaration. Test installation, module evaluation, initialization and resource acquisition separately. A dynamic import delays loading, not installation.

| Operation | What it establishes | What it must not do |
| --- | --- | --- |
| Load trusted source or build | Load the program, resolve program resources relative to their owner and validate declarations. This can run author code. | Require deployment credentials, construct instance resources or start work. |
| Inspect a built package | Read data describing the supported entry, harness constraints, required native components and [declared inputs](requirements.md#validation-and-failure). | Import program code, run factories, open instance state or claim target readiness. |
| Load for execution | Resolve the actual program on the target and check compatibility with the selected integration. | Silently drop a required component or substitute another entry to make it load. |

Choose the loading contract **before** evaluating the entry:

- **Trusted application import.** A host can construct a value or import trusted source or an ordinary npm package directly. No FastAgent build or generated metadata is required. The module has already run. Its return value alone cannot prove package origin, version or static inspection.
- **Static inspection or a loader promising declaration preflight.** Generate inspection data from the same declarations as the program. Validate it without importing the entry. Refuse missing, invalid or unsupported metadata. Never run code to complete an inspection or switch to trusted import after a failed check.

In both cases verify the actual program, integration and [deployment overrides](portability.md#choosing-a-harness) before delivering instance inputs, repairing state or advancing work. If the deployment relies on a package declaration, match the loaded program to that declaration for the selected installation and conditional export, even when the host imported it. Reject missing or conflicting evidence. A matching package name and version elsewhere is insufficient.

Matching declarations do not establish code integrity or make an import safe. The host decides which code to trust and where to isolate it. Installation, build and import can execute arbitrary code; static inspection does not sandbox them.

## Activation and replacement

Follow the [instance opening sequence](architecture.md#opening-and-recovering-an-instance). Loading code grants no authority to repair state or release work.

1. Bind [authorized inputs](requirements.md#deployment-and-delivery) to the consumers for this instance. Reuse immutable code; keep mutable registrations, clients and listeners within their intended lifetime. A module cache is not an instance scope.
2. Use the harness's native registration and lifecycle. Verify required components are active in the scope that needs them. Reject unintended replacements or conflicts with shared tools and required controls. A registration receipt alone cannot prove readiness. When exchanging identity-sensitive native values such as Pi signal tokens, use the same module instance. Matching version strings do not establish shared module state. Default to externalizing shared Pi dependencies with verified resolution, or prove a joint build shares them. Verify a packed extension across worker replacement, not just on import.
3. Before admitting or resuming dependent work, verify the [required capabilities](harness-contract.md#capability-requirements) and apply outstanding controls. If native startup can dispatch work, enforce these checks before that startup or refuse the combination. Check on-demand resources [where they run](environment.md#where-to-check).

On failed activation, release resources acquired for that attempt, preserve committed work and identify the failed prerequisite. Do not undo a [committed creation](instance-opening.md#interrupted-creation). Stopping one worker must not dispose another instance's resources. Recovery cannot rely on cleanup running after a crash.

A replacement can load a [compatible new release](runtime-mutability.md#which-program-runs). Resolve its code, transitive modules and packaged resources as one coherent program. If the host cannot do so in place, use a fresh loading environment or refuse activation. A missing dependency required by the deployed program blocks activation; an incompatible individual continuation follows the [opening contract](instance-opening.md#opening-contract).

Verify these boundaries with [P1, P2 and P8–P12](portability.md#portability-checks) and the [requirements checks](requirements.md#acceptance-cases).
