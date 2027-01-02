---
title: Configuration and trust boundaries
status: proposed
---

# Configuration and trust boundaries

> **Proposed design.** Automate configuration, not authorization.

A developer who selects a file editor should not have to list read and write access again. FastAgent can derive that the editor needs read and write access. The host must bind a workspace the deployment authorizes for that instance. If it provides a read-only mount, report the mismatch rather than making the mount writable or choosing another directory.

## Design principles

1. **Convention over configuration.** Provide a useful default for an omitted choice. Never treat an invalid choice, denied request or missing retained resource as an invitation to use a default.
2. **Declare intent once.** Derive prerequisites from the selected program and tools. Do not ask the author to repeat the same selection in a second permission list. A requirement describes what must be available; it grants nothing.
3. **Enforce authority at trust boundaries.** Check who directs the operation, on whose behalf, against which resource and under what current authority. An existing grant can cover repeated operations. Explicit control does not require a prompt for every use.

## Who directs the operation?

The same code can act on behalf of different callers. Trust in the implementation does not extend to every instruction it receives.

| Context | What FastAgent can rely on | What still needs enforcement |
| --- | --- | --- |
| **Trusted host application** | The developer selects the program, dependencies and resources. The application may construct its own clients and use native tools. | The host chooses which code to trust, isolates untrusted code and binds each instance to the intended account and resources. |
| **Agent-directed execution** | The harness can offer selected tools and run authorized actions, including generated programs. | Validate the actual call and arguments. Enforce resource scope and isolation where the tool runs, including nested calls, child processes and re-entry. |
| **External caller** | The application authenticates the caller and determines what they may do. | Enforce access to the intended instance, operation and affected work on every request. Knowing an ID or reading a receipt does not authorize approval, cancellation or access to a whole session. |

For example, the host may load its own `instructions.md`. An agent may edit `report.md` in its assigned workspace. A path in a user message cannot grant access to another instance's files. All three involve file access; the filename or tool name alone cannot decide permission.

Use existing platform controls for the permissions they enforce. Permission to invoke a service or reuse a pinned session need not include permission to review work. Isolation between virtual machines does not restrict a shell inside one from using the host application's execution role. Check effective access, including credentials available through metadata services. Enforce any required separation at the resource or execution boundary.

## When to check

- **At setup**, derive requirements from the effective tool selection and compare them with the deployment's bindings. Reject known conflicts. An unallocated resource is [unverified](environment.md#where-to-check), not ready.
- **Before use**, the harness checks whether the [actual caller](runtime-mutability.md#which-settings-apply) may invoke the tool with those arguments. The resource provider enforces access to the target. A tool offered to the model, an approval for an action and permission to use a resource are separate facts.
- **On recovery or a change of authority**, recheck affected bindings before dependent work. Reusing a confirmed result is not a new dispatch. Resuming a parked tool or retrying a call can be.

## What can be automatic?

| Decision | Safe convention | Boundary that must hold |
| --- | --- | --- |
| Load code | Discover tools in an [explicitly selected, trusted program directory](authoring.md#choose-the-source-explicitly). | Never promote a downloaded file, generated script or workspace configuration to trusted host code on restart. Static [package inspection](program-loading.md#source-and-package) must not execute the program. |
| Bind credentials | Reuse an application-supplied client or deliver [declared inputs](requirements.md#deployment-and-delivery) to authorized consumers. | A grant to one tool does not authorize passing its credential to a model, shell, child process or another instance. |
| Enable a shell | The standalone template records Bash in the [tool selection](authoring.md#select-tools). Use the system shell in the selected deployment by default. | Presence alone never enables it. Disclose the actual account authority and working location. Enforce any required [isolation](environment.md#where-to-check); never downgrade a missing remote or isolated binding to the host. |
| Access the network | Reuse deployment network controls and authorized service clients. | A shell or HTTP tool does not override destination restrictions. If required restrictions cannot be enforced, refuse the configuration. |
| Share files | Bind the intended [working files](workspace.md#binding-the-actual-files) wherever tools run. | Sharing a volume or using the same path does not authorize cross-instance access. Require an explicit shared binding with enforceable access rules. |
| Change existing data | Allow ordinary edits within an authorized scope. | Editing a report does not authorize resetting an instance, replacing its database or discarding unfinished work. Require a separately authorized operation for those changes. |
| Resume an action | Let the harness reuse confirmed results and continue eligible work. | A prior approval covers only the matching operation. Check [current authority](runtime-mutability.md#what-stays-current) before new dispatch. A missing result does not prove that an external action never ran. |
| Change storage | Select a backend for a new deployment. | Changing a URL does not move work. For an existing instance verify the [recovery set](storage.md#backup-move-and-restore), compatibility and writer transfer before activation. |
| Initialize state | Provision a [known new project](instance-opening.md#defaults-and-limits) once. | Missing state or a missing independent identity record cannot establish first use. Never turn failed startup into creation. |
| Replace a worker | Allow the host or platform to automate replacement. | Establish [write ownership](storage.md#write-ownership) before native repair or dispatch. Exclude former writers or reject their writes at the destination. Worker loss alone does not revoke access. |

## Two ways to apply the rule

### A coding agent edits a file

The standalone project selects `read`, `write`, `edit` and `bash`. The host binds its retained workspace. The agent may edit `release.md` within the grant without repeated approval. The default shell and native file tools can exercise the system account's permissions. A workspace is not a confinement boundary. Project only the necessary base environment and authorized values into child processes. Filtering variables cannot protect files or services available to that account.

For a restricted deployment, use an enforceable account, mount, network, container or sandbox policy. Do not claim that path filtering in one file tool also constrains a shell. An API-only agent gains no built-ins just because Bash is installed.

### A publisher uses an existing client

A trusted application reads its own configuration and constructs a client for account A. It gives a publishing tool that client rather than asking FastAgent to load the credential a second time. The tool binds the account from the client, not from model-generated arguments. The application decides whether publishing requires review and who can approve it.

If the worker changes after approval, the replacement must still target the approved operation and have current access to A. If it has only a client for B, block publication and retain the work. Do not substitute B, recover a token from the workspace or repeat an [uncertain external action](architecture.md#external-actions) to discover its outcome.

FastAgent cannot inspect arbitrary application code to infer every permission it uses. Filtering configuration is not isolation: code running in the host process may have the host's privileges. The application must constrain what a supplied client can do, and the deployment must enforce any promised isolation. This design requires no global permission registry or separate authorization language.

## Acceptance cases

Use synthetic credentials and two independently authorized instances. Observe real tool entries, child environments, resource writes and the external destination, not just the agent's reply.

1. Select an editor once. Run it twice on an authorized workspace, then repeat on a read-only mount. Verify the first two edits, no duplicate permission declaration and no alternate write on refusal.
2. Place a tool in the selected program and a lookalike in the workspace. Restart and inspect the package separately. Only the trusted tool registers on activation; inspection imports neither.
3. Bind the publisher's client for A but no shell credential. Check an unrelated tool and a nested child process. Neither receives the publisher's secret. Try another account through a direct and a nested call; neither may publish there.
4. Select a shell with restricted network access. Verify that a child process cannot reach a denied fixture destination. Remove the required isolation and verify refusal before executing a command on the host. As a control, use the existing system shell without additional isolation. Verify the explicit tool selection, actual working directory and scoped child variables. Where isolation from a host role is claimed, also test access to a protected fixture resource using ambient credentials.
5. Give a caller access to one receipt but no review authority. Include a caller admitted by the platform to the correct session. Refuse its decision without consuming the wait. Let an authorized reviewer approve, then revoke resource access before dispatch. Verify zero protected writes and no lost decision.
6. Test startup with a missing volume, then a valid but wrong instance. Separately delay a write from a former owner until after handoff. Check that startup never initializes replacement state and that the delayed write cannot supersede the successor's work.

On refusal, identify the unmet requirement and the next safe action within the caller's scope. Preserve confirmed work. Do not expose secret values or another instance's content in diagnostics.
