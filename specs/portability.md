---
title: Agent portability
status: proposed
---

# Agent portability

> **Proposed contract.** For current build, installation and deployment checks, see [Packaging and CI](../docs/packaging-and-ci.md#moving-an-agent-between-hosts).

**Run the same program with its chosen harness on compatible infrastructure.** A developer can embed it or serve it over HTTP without a FastAgent account. The caller can keep using the same [Agent API](agent-api.md). Moving an existing instance also requires its work and the authority to continue it.

For example, build the [X Growth Agent](reference-agent.md) once. A backend can import the package for local testing and a container can serve it in production. With new storage these are independent agents. To finish a draft started by the backend, the service must take over the original instance, including its saved media and any pending review.

Qualify three claims independently:

- **Program portability:** the same business program can be delivered. A target may require its own entry point, dependencies, architecture or artifact.
- **Behavioral portability:** that target satisfies the selected execution, authorization, recovery and resource guarantees. Loading successfully is insufficient.
- **Instance portability:** the particular agent can safely continue its original work. Verify identity, coherent state, current authority, actual workspace, writer transfer and pending commitments. A healthy replacement alone proves none of these.

Deploy an application, not a copy of its development instance. Ship software, production dependencies and program assets. Keep instance IDs, mutable workspace, work databases and credentials out of reusable artifacts. Bind them at the destination. One application can run multiple programs and instances. Platform sessions, containers and workers need not correspond one-to-one to agents. Existing rollout and infrastructure tools can supply these bindings; no FastAgent control plane is required.

## Build and bind the application

Build standard ESM and ship the required assets and production dependencies. Generate an ordinary entry point or configuration for a target that needs it. Reuse the program build when only the process manager changes. The default path needs no provider preset registry or `build --target` option.

Default container builds use a controlled build context and multiple stages. Keep development state and deployment values out of uploaded inputs and image layers. Separate build tools from software needed by the agent: leave the compiler behind unless the running program needs it. Include required executables where tools actually run. Verify the installed dependencies on the target OS and architecture.

## Local and self-hosted production

Ship the same business program as a Node.js application or an OCI container image. A local Node.js process can run the production build directly, without a container engine or development server. The [generated project](developer-experience.md#first-five-minutes) defaults to one worker, SQLite, a retained workspace and the deployment's system shell on one host. Neither delivery form requires PostgreSQL, Redis or a cloud service. An API-only program need not allocate a workspace or enable a shell.

| Delivery | What the developer runs | What survives an upgrade |
| --- | --- | --- |
| Native Node.js | The built application under an existing service manager or embedded in the host application | Independently bound instance state and working files outside the release directory |
| OCI image | The application with target dependencies and required software, for example under `/app` | Retained resources mounted separately, for example at `/data`, not the container's writable layer |

For replaceable compute with external state, prefer [PostgreSQL](storage.md#default-local-database) and bind a [retained workspace](workspace.md#deployment-choices) only when required. Verify ownership at each [commit destination](storage.md#write-ownership). A database transaction cannot fence a separate file upload.

Docker Compose is the recommended single-server container path. Generate a standard, editable Dockerfile and Compose file. Bind a stable volume independently of the Compose project name, for example with an explicitly named external volume. A renamed project can select a different volume and an engine can create an empty one. Neither a successful mount nor its name proves [instance identity](instance-opening.md#production-identity-checks).

Use existing tools such as Docker, Kamal, Kubernetes or a system service manager to run and replace processes. FastAgent supplies the application entry point, binding checks and [handoff requirements](operability.md#replace-a-worker-without-canceling-work). This does not require a deployment provider interface, cluster scheduler or Kubernetes operator.

## Amazon Bedrock AgentCore

Ship the same business program with an AgentCore entry point and an artifact built for the selected compute type and architecture. Keep AWS dependencies, routing and credentials out of the portable program contract and `AgentConfig`. Qualify the actual platform version, storage and access path.

**Which agent?** A runtime endpoint selects a deployed version. A [runtime session](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-sessions.html) routes requests to compute that AWS can replace. A single runtime session can serve several FastAgent conversations. For example, a service can bind one agent at deployment or look up a shop's stable agent ID from its authorized installation. [Load that existing instance](instance-opening.md#production-identity-checks) even if the route changes. Never infer identity or permission from `runtimeSessionId` alone. Starting, changing or stopping a platform session must not implicitly create, replace, cancel or delete an agent or its work.

**What can be shared?** On [snapshot-based starts](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-v2-optimize.html), prepare the listener, code and safe shared resources before capture. Probes and warmup must not activate work. After restore, establish worker identity, refresh context-dependent credentials and connections, and bind the intended resources. Acquire write authority before recovery. Never inherit ownership from an image. Version promotion and rollback require the same [compatibility](runtime-mutability.md#which-program-runs) and [handoff](operability.md#replace-a-worker-without-canceling-work) checks as any other replacement.

**What survives?** Prefer external [PostgreSQL](storage.md#default-local-database) for execution state. For programs that retain files, bind a separately qualified [workspace](workspace.md#deployment-choices), for example Amazon EFS. An API-only agent needs no file mount. Temporary disk and [managed session storage](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-filesystem-configurations.html) with idle expiry or reset on version change cannot alone preserve promised files across those events. A mount does not establish database locking or [save semantics](workspace.md#when-a-write-counts-as-saved).

**How do callers connect?** Prefer the [Agent API](agent-api.md#http-binding) over authenticated HTTP and SSE through a suitable [session endpoint](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-session-endpoints.html) or the application's existing service. A session URL is a temporary route, not the durable agent address. Revalidate the authorized target when obtaining a new route. Where direct access is unsuitable, use a minimal `InvokeAgentRuntime` adapter to the same contract. Preserve request scope, binary responses, stream cursors and [commit evidence](agent-api.md#errors-and-commit-evidence). Distinguish platform failures from application replies. No second Agent API or mandatory gateway.

Use [AWS access controls](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-security-best-practices.html) where they enforce the required [trust boundaries](trust-boundaries.md#who-directs-the-operation). IAM, OAuth and session pinning can restrict ingress. Verify which caller identity reaches the application, even when the platform filters authentication headers. Scope workload identity, execution roles and network access to the intended resources.

**When can compute stop?** Use the platform's [HTTP contract](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-http-protocol-contract.html) (default `POST /invocations` and `GET /ping`). Let AWS track synchronous requests. Report `HealthyBusy` for actual background work, including pending commits that need this worker. A healthy worker with only a durable human wait reports `Healthy`. Neither signal proves [instance readiness or progress](operability.md#check-service-health). Verify [what wakes the work](operability.md#what-wakes-the-work) after compute expires.

## What changes when you move

| Change | What stays the same | What the destination must supply or verify |
| --- | --- | --- |
| Source to installed package | Program behavior, instructions, skills, templates, tool contracts, referenced assets and declared requirements | A compatible loader and production dependencies. Resolve packaged resources from the package, not the checkout or working directory. |
| Node.js to Bun, another OS or a container | Program behavior within the supported target set | Compatible engine, platform modules, executables and filesystem semantics. Install dependencies for the target. A host-specific image or native binary need not run elsewhere. |
| Embedded to HTTP | Admission, lookup, control and outcomes of shared operations | Authorized routing to the intended instance. The host controls activation and shutdown independently of the listener. Network failures can interrupt observation. |
| Worker or storage location | Identity, retained history, accepted work and confirmed results | [Verified recovery set and writer transfer](storage.md#backup-move-and-restore). A different backend needs a supported conversion, not just a new URL. |
| Local to remote execution | Required tool behavior, isolation and saved files | [Access and save points where the tools run](workspace.md#binding-the-actual-files). A replacement may need new mounts, software and credentials. |
| Another harness | The caller contract for operations supported by both | A compatible program and a separately verified target. Reusing a package does not convert native history or a pending operation. |

Changing the client connection alone does not move the worker. Changing the worker alone does not transfer files. Installing the same package twice does not establish a shared identity.

## Choosing a harness

The complete default distribution can install its chosen harness. Do not require additional engines or their types to use it. Keep the kernel independent of that choice. The remote client needs neither the local runtime nor a harness. Check installation, module loading and type resolution separately.

Treat the harness as an execution dependency. A host can install it alongside the agent; it need not be bundled in the agent tarball. Check the **effective** selection, including deployment overrides. Do not silently fall back to a different harness, model, isolation policy or tool set.

Use [shared or native authoring](program-loading.md#what-the-author-supplies). An agent can depend on native behavior. For example, a tool named in a prompt, a script using a particular interpreter, or an approval that must survive replacement may rule out another harness. The runtime need not infer these dependencies from prose or translate programs. The author tests the intended combinations. The integration verifies known requirements using the [capability rules](harness-contract.md#capability-requirements).

Evaluate three claims separately:

- **Same caller:** supported requests have the same observable meaning. A refusal, an interrupted observation and a failed message remain distinguishable.
- **Same program:** on fresh instances, the program can accomplish the same declared task with each selected harness. This is an additional claim for that program. Do not require identical prompts, model prose, event timing, token counts or [step units](execution-model.md#step-budget).
- **Same work:** an existing instance can continue only with compatible state and execution semantics. [Refuse an incompatible open](instance-opening.md#opening-contract) before initialization, repair or dispatch. An empty namespace is not a successful migration.

## Checking a deployment

A build checks the artifact. `fastagent deploy check` reports the target and the [requirements](requirements.md#validation-and-failure) it actually verified. Compare the artifact and entry point with the effective harness, dependencies, architecture and available deployment settings. Flag known conflicts in identity, storage or file retention. Check for known instance data or credentials that would ship with the software. Use [static inspection](program-loading.md#source-and-package) for package data and native tools for platform validation. Do not activate an instance or execute author code to fill a gap.

Report failures and unverified requirements separately, with the same scope and next steps in human and `--json` output. Return a nonzero exit code for known violations. A successful check covers only what ran. For example, valid Compose configuration does not establish that the volume exists. An artifact alone cannot establish resource access, activation, [readiness](operability.md#check-service-health) or recovery.

Before accepting dependent work, verify the selected integration and known prerequisites. For resources allocated on demand, follow the [execution-location checks](environment.md#where-to-check). Rebind [current credentials](storage.md#credentials-and-recovery) without copying the previous worker's grants. A missing prerequisite cannot turn recovery into first use.

Independent deployment requires no FastAgent control plane for packaging, activation, interaction or recovery. An application can still depend on a chosen model service, external tool or scheduler. Host availability, wake-up triggers and idle charges belong to that deployment.

## Portability checks

Start with a working control. Change one boundary at a time before combining changes. Record the package digest, runtime and harness versions, host, binding, storage, tool location and retained resources. Report positive results, expected refusals, failures and untested combinations separately. A pass applies only to the tested combination.

| Case | Exercise | Independent check |
| --- | --- | --- |
| P1 · Package | Run from source. Pack the build, install it with production dependencies in a separate app and run without the checkout. Include a required peer declared only in `peerDependencies`. | Check declared and resolved versions. Compile independent host and remote consumers without additional engines. Inspect the installed tree and the modules actually loaded. For images, check the build context and all shipped layers for fixture credentials and development data. Verify required runtime tools independently of build tools. Compare prompts, tool behavior, packaged assets and requirements. No dependency on source paths, development state or embedded credentials. |
| P2 · Host | Run the default program under Node.js and in a self-hosted image. Test other targets as claimed. Remove a required integration, then change only the deployment override. Recreate the container under another Compose project name. | No FastAgent service or development compiler required. Verify the actual volume and original identity. Refuse missing or substituted state without initializing it. Report missing requirements before dependent work. A build alone cannot certify a target. |
| P3 · Caller | Use the same caller locally and over authenticated HTTP. For each transport, interrupt a stream, reconnect and retrieve the original receipt. Exercise binary attachments and cursor replay. Where proxied, contrast a platform error with an application refusal of the same status. Try an unauthorized client. | Same authorized result without resubmission, no disclosure on refusal. Compare committed events, not live chunk boundaries. |
| P4 · Replacement | Stop a worker without cleanup after a confirmed wait. Reopen on another supported runtime, retry the original input and resolve once. On AgentCore repeat with the same and a new runtime session, inspecting before activation. | Same agent, message, question, committed entries and one fixture action. No instance creation or work from inspection. Also test queued work without requiring interrupt support. |
| P5 · Move | Quiesce the writer, move the complete state and workspace to another location, and verify a competing open is excluded during ownership. Repeat with missing or stale state. | Preserve identity and valid references. Apply [storage recovery checks](storage.md#recovery-checks), including refusal of unsafe restores. |
| P6 · Files | Write in the actual execution environment. Replace it and read from a new session. Include idle expiry and a compatible version update where claimed. Repeat with the database alone. | Verify bytes independently. If required files are absent, block dependent work. A completed answer describing a read error is not file recovery. |
| P7 · Harness | For a program claiming multiple harnesses, run it on separate fresh instances. For every integration, try a required unsupported feature and an incompatible native namespace on retained state. | Verify shared operations and the intended result where claimed. Refuse incompatible use without mutating state. The original harness can still continue the work. |
| P8 · Native program | Run the same native component directly and through its integration, from source and an installed package. | Compare actual hook effects, model inputs, tool results and required native state. Exercise an independently packed extension, a shared build and duplicate copies of the same native version. Verify original signal delivery after replacement or reject the incompatible composition before relying on it. |
| P9 · Loading | [Import a trusted program](program-loading.md#source-and-package) with no metadata. Separately inspect with an import trap, remove or corrupt required metadata and change a selected export's declarations. Withhold a required component or service on each path. | Direct use needs no generated data. Inspection never imports; the package loader refuses invalid metadata before import. A declared package mismatch blocks input delivery, repair and dispatch even after host import. Restore missing prerequisites and recover the original work. |
| P10 · Isolation | Activate one program twice with different account bindings. On snapshot hosts, warm once and restore twice. Stop one instance and replace its worker. | Check both consumers' actual inputs, native state and listener effects. No dispatch at warmup or inherited grants, worker identity or writer authority across restores. The other instance stays usable with its own bindings. |
| P11 · Replacement | Kill after a result, while awaiting approval and after committing the decision but before dispatch. Replace a transitive dependency. Separately keep names and schemas but change the authorized action. | A compatible release preserves the original input, progress, budget and decision. No duplicate action. Block an unverified continuation before dispatch. Restore compatible code and recover the same work without replaying confirmed effects. |
| P12 · Control | Restrict native tools, including scoped variants. Exercise cancellation and supported limits. | Compare public state with the actual model offer, dispatch log and retained outcome. A refused control must not be reported as applied. |

Use the [durability matrix](durability.md#claim-to-test-matrix) for the guarantees claimed on each target. A same-machine process change does not test loss of the host disk. A simulated remote filesystem does not certify a cloud provider.
