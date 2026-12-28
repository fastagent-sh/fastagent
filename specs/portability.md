---
title: Agent portability
status: proposed
---

# Agent portability

> **Proposed contract.** For current build, installation and deployment checks, see [Packaging and CI](../docs/packaging-and-ci.md#moving-an-agent-between-hosts).

**Run the same program with its chosen harness on compatible infrastructure.** A developer can embed it or serve it over HTTP without a FastAgent account. The caller can keep using the same [Agent API](agent-api.md). Moving an existing instance also requires its work and the authority to continue it.

For example, build the [X Growth Agent](reference-agent.md) once. A backend can import the package for local testing and a container can serve it in production. With new storage these are independent agents. To finish a draft started by the backend, the service must take over the original instance, including its saved media and any pending review.

## What changes when you move

| Change | What stays the same | What the destination must supply or verify |
| --- | --- | --- |
| Source to installed package | Definition, instructions, skills, templates, tool contracts, referenced assets and declared requirements | A compatible loader and production dependencies. Resolve packaged resources from the package, not the checkout or working directory. |
| Node.js to Bun, another OS or a container | Program behavior within the supported target set | Compatible engine, platform modules, executables and filesystem semantics. Install dependencies for the target. A host-specific image or native binary need not run elsewhere. |
| Embedded to HTTP | Admission, lookup, control and outcomes of shared operations | Authorized routing to the intended instance. The host controls activation and shutdown independently of the listener. Network failures can interrupt observation. |
| Worker or storage location | Identity, retained history, accepted work and confirmed results | [Verified recovery set and writer transfer](storage.md#backup-move-and-restore). A different backend needs a supported conversion, not just a new URL. |
| Local to remote execution | Required tool behavior, isolation and saved files | [Access and save points where the tools run](workspace.md#binding-the-actual-files). A replacement may need new mounts, software and credentials. |
| Another harness | The caller contract for operations supported by both | A compatible program and a separately verified target. Reusing a package does not convert native history or a pending operation. |

Changing the client connection alone does not move the worker. Changing the worker alone does not transfer files. Installing the same package twice does not establish a shared identity.

## Choosing a harness

A native host needs only its selected harness. The common host entry point must not require unused engines or their types. A remote client needs neither the runtime nor a harness. Verify installation, module loading and type resolution separately: a lazy import alone does not remove a mandatory dependency.

Treat the harness as an execution dependency. A host can install it alongside the agent; it need not be bundled in the agent tarball. Check the **effective** selection, including deployment overrides. Do not silently fall back to a different harness, model, isolation policy or tool set.

Use [shared or native authoring](program-loading.md#what-the-author-supplies). An agent can depend on native behavior. For example, a tool named in a prompt, a script using a particular interpreter, or an approval that must survive replacement may rule out another harness. The runtime need not infer these dependencies from prose or translate programs. The author tests the intended combinations. The integration verifies known requirements using the [capability rules](harness-contract.md#capability-requirements).

Evaluate three claims separately:

- **Same caller:** supported requests have the same observable meaning. A refusal, an interrupted observation and a failed message remain distinguishable.
- **Same program:** on fresh instances, the program can accomplish the same declared task with each selected harness. This is an additional claim for that program. Do not require identical prompts, model prose, event timing, token counts or [step units](execution-model.md#step-budget).
- **Same work:** an existing instance can continue only with compatible state and execution semantics. [Refuse an incompatible open](instance-opening.md#opening-contract) before initialization, repair or dispatch. An empty namespace is not a successful migration.

## Checking a deployment

A build checks the artifact. A deployment check must say which target and [requirements](requirements.md#validation-and-failure) it actually checked. If only the package is available, report unverified host capabilities rather than claiming readiness. An agent that loads without its source tree can still lack a required provider at activation.

Before accepting dependent work, verify the selected integration and known prerequisites. For resources allocated on demand, follow the [execution-location checks](environment.md#where-to-check). Rebind [current credentials](storage.md#credentials-and-recovery) without copying the previous worker's grants. A missing prerequisite cannot turn recovery into first use.

Independent deployment requires no FastAgent control plane for packaging, activation, interaction or recovery. An application can still depend on a chosen model service, external tool or scheduler. Host availability, wake-up triggers and idle charges belong to that deployment.

## Portability checks

Start with a working control. Change one boundary at a time before combining changes. Record the package digest, runtime and harness versions, host, binding, storage, tool location and retained resources. Report positive results, expected refusals, failures and untested combinations separately. A pass applies only to the tested combination.

| Case | Exercise | Independent check |
| --- | --- | --- |
| P1 · Package | Run from source. Pack the build, install it with production dependencies in a separate app and run without the checkout. Include a required peer declared only in `peerDependencies`. | Check declared and resolved versions. Compile independent host and remote consumers without unused engines. Inspect the installed tree and the modules actually loaded. Compare commands, tool behavior, packaged assets and requirements. No dependency on source paths, development state or embedded credentials. |
| P2 · Host | Run the same artifact on each claimed runtime and in a self-hosted container. Remove a required integration, then change only the deployment override. | The configured target works without a FastAgent service. A missing integration is identified before work; a build-only check cannot certify the target. |
| P3 · Caller | Use the same caller locally and over authenticated HTTP. Disconnect, reconnect and retrieve the original receipt. Try an unauthorized client. | Same authorized result without resubmission, no disclosure on refusal. Compare committed events, not live chunk boundaries. |
| P4 · Replacement | Stop a worker without cleanup after a confirmed wait. Reopen on another supported runtime, retry the original input and resolve once. | Same message, question, committed entries and one fixture action. Also test queued work without requiring interrupt support. |
| P5 · Move | Quiesce the writer, move the complete state and workspace to another location, and verify a competing open is excluded during ownership. Repeat with missing or stale state. | Preserve identity and valid references. Apply [storage recovery checks](storage.md#recovery-checks), including refusal of unsafe restores. |
| P6 · Files | Write in the actual execution environment. Replace it and read from a new session. Repeat with the database alone. | Verify bytes independently. If required files are absent, block dependent work. A completed answer describing a read error is not file recovery. |
| P7 · Harness | For a program claiming multiple harnesses, run it on separate fresh instances. For every integration, try a required unsupported feature and an incompatible native namespace on retained state. | Verify shared operations and the intended result where claimed. Refuse incompatible use without mutating state. The original harness can still continue the work. |
| P8 · Native program | Run the same native component directly and through its integration, from source and an installed package. | Compare actual hook effects, model inputs, tool results and required native state. Installing a tool alone is insufficient. |
| P9 · Loading | [Import a trusted program](program-loading.md#source-and-package) with no metadata. Separately inspect with an import trap, remove or corrupt required metadata and change a selected export's declarations. Withhold a required component or service on each path. | Direct use needs no generated data. Inspection never imports; the package loader refuses invalid metadata before import. A declared package mismatch blocks input delivery, repair and dispatch even after host import. Restore missing prerequisites and recover the original work. |
| P10 · Isolation | Activate one definition twice with different account bindings. Stop one instance and replace its worker. | Check both consumers' actual inputs, native state and listener effects. The other instance stays usable with its own bindings. |
| P11 · Replacement | Kill after a native result is confirmed and separately during a supported wait. Replace a transitive dependency in a compatible release. | Preserve confirmed results and pending decisions without replaying the action. New work uses the complete new release. |
| P12 · Control | Restrict native tools, including scoped variants. Exercise cancellation and supported limits. | Compare public state with the actual model offer, dispatch log and retained outcome. A refused control must not be reported as applied. |

Use the [durability matrix](durability.md#claim-to-test-matrix) for the guarantees claimed on each target. A same-machine process change does not test loss of the host disk. A simulated remote filesystem does not certify a cloud provider.
