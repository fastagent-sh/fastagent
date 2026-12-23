---
title: Agent definitions and program loading
status: proposed
---

# Agent definitions and program loading

> **Proposed contract.** The [released package format](../docs/packaging-and-ci.md) does not provide the native program entries or static inspection described here. This proposal does not select SDK signatures or a metadata layout.

**Define the program once. Bind it separately for each instance.** A [definition](domain-model.md#from-source-to-a-definition) describes what to run. The same definition can serve two accounts without sharing their credentials, sessions or mutable plugin state.

## What the author supplies

- **Shared authoring.** [Define an agent in TypeScript or load an agent directory](authoring.md#choose-the-source-explicitly). Use Markdown, skills, prompt templates, MCP servers and TypeScript tools.
- **Native authoring.** Keep an existing [Pi Durable extension](integrations/pi-durable.md#native-programs) or [DSH plugin](integrations/dsh.md#native-programs). Supply the native code and identify its required harness and deployment inputs. A supported integration can assemble the definition without requiring a FastAgent wrapper around each tool, hook or service.

These choices can coexist. For example, the X Growth Agent can ship a shared research skill and a Pi extension that records measurements in a conversation document. The skill can be used elsewhere. The combined program requires compatible Pi behavior even if another harness accepts the same tool schema.

The entry must let a replacement construct the program again. An application that opens storage and starts its own loop on import must separate that startup from its reusable code. Loading a program neither adopts an active worker nor [imports its history](storage.md#backup-move-and-restore).

## Source and package

An ordinary npm package can distribute the program. The package or host identifies the entry and the integration that understands it. Do not infer native semantics from a tool's shape or an installed dependency. An existing library can stay unchanged when the consuming agent package supplies this information.

| Operation | What it establishes | What it must not do |
| --- | --- | --- |
| Load trusted source or build | Assemble a definition, resolve program resources relative to their owner and validate declarations. This can run author code. | Require deployment credentials, construct instance resources or start work. |
| Inspect a built package | Read data describing the supported entry, harness constraints, required native components and [declared inputs](requirements.md#validation-and-failure). | Import program code, run factories, open instance state or claim target readiness. |
| Load for execution | Resolve the actual program on the target and check compatibility with the selected integration. | Silently drop a required component or substitute another entry to make it load. |

A local source definition needs no build artifact. To ship an agent package, generate inspection data from the same declarations at build time. Do not ask authors to repeat requirements already supplied by a tool or plugin. If the metadata is missing, invalid or unsupported, refuse inspection and packaged activation. Never fall back to importing code to complete an inspection.

When FastAgent loads a package, validate the static metadata before importing its entry. An embedded host can instead import the definition directly. In that case the module has already run; accepting the definition is not static inspection.

For both paths, check the deployed package, including conditional exports and [deployment overrides](portability.md#choosing-a-harness). Verify that the loaded definition matches the metadata for that target **before** delivering instance inputs, repairing state or advancing work. Refuse missing or conflicting evidence. A check of another installation with the same name and version is insufficient. No separate CLI invocation is required.

Matching declarations do not establish code integrity or make an import safe. The host decides which code to trust and where to isolate it. Installation, build and import can execute arbitrary code; static inspection does not sandbox them.

## Activation and replacement

Follow the [instance opening sequence](architecture.md#opening-and-recovering-an-instance). Loading code grants no authority to repair state or release work.

1. Bind [authorized inputs](requirements.md#deployment-and-delivery) to the consumers for this instance. Reuse immutable code; keep mutable registrations, clients and listeners within their intended lifetime. A module cache is not an instance scope.
2. Use the harness's native registration and lifecycle. Verify required components are active in the scope that needs them. Reject unintended replacements or conflicts with shared tools and required controls. A registration receipt alone cannot prove readiness.
3. Before admitting or resuming dependent work, verify the [required capabilities](harness-contract.md#capability-requirements) and apply outstanding controls. If native startup can dispatch work, enforce these checks before that startup or refuse the combination. Check on-demand resources [where they run](environment.md#where-to-check).

On failed activation, release resources acquired for that attempt, preserve committed work and identify the failed prerequisite. Do not undo a [committed creation](instance-opening.md#interrupted-creation). Stopping one worker must not dispose another instance's resources. Recovery cannot rely on cleanup running after a crash.

A replacement can load a [compatible new release](runtime-mutability.md#which-program-runs). Resolve its code, transitive modules and packaged resources as one coherent program. If the host cannot do so in place, use a fresh loading environment or refuse activation. A missing dependency required by the deployed definition blocks activation; an incompatible individual continuation follows the [opening contract](instance-opening.md#opening-contract).

Verify these boundaries with [P1, P2 and P8–P12](portability.md#portability-checks) and the [requirements checks](requirements.md#acceptance-cases).
