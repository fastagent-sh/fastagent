---
title: Agent domain model
status: proposed
---

# Agent domain model

> **Proposed contract.** This vocabulary defines the [target product](product.md). It does not add resources or fields to the [released Agent API](../docs/agent-api.md).

## What is an agent?

An **agent program** defines behavior. An **agent** is an independently addressable, durable instance of that software. It can answer one request or pursue a longer objective as inputs arrive.

For example, you can write one X Growth Agent and use it to operate two accounts. The accounts share the program, but each has its own conversations, files, and unfinished work. Each of those independent agents is an **agent instance**.

Three terms distinguish the program, its work, and access to it:

- **Program:** what can I run?
- **Instance:** whose work am I continuing?
- **Handle:** how do I interact with that instance?

In the [portable TypeScript API](agent-api.md#shared-typescript-interface), `Agent` describes caller operations. A native program can instead expose its own interface to trusted application code. The handle is distinct from the lifetime it addresses.

An instance combines **identity**, **behavior** from a program, and **state** that carries work forward. It uses resources such as a workspace and an execution environment. Replacing a resource does not by itself create a new agent.

## From source to a definition

A directory, an imported TypeScript or ESM module and an installed npm package can define the same behavior. A [loader](program-loading.md#what-the-author-supplies) may assemble an immutable definition internally. Callers need no definition object. Instructions, tools, skills and transitive modules must come from one coherent release.

| Term | What it identifies |
| --- | --- |
| Program | Reusable behavior, defaults and requirements |
| Application | One or more programs, business dependencies and the entry point that composes them |
| Artifact | A build output such as an ESM package or container image |
| Deployment | A selected application release running with a target's configuration and bindings |
| Agent instance | One durable lifecycle, including its accepted work and confirmed results |
| Worker | A replaceable process that activates one or more agents |

These are distinctions, not additional public resources. One application release can serve many independent agents. A service, container, process or platform session is not by itself an agent identity.

## Instance and handle

An **instance** keeps its identity from creation until deletion, even when no worker is running. A **handle** is how a caller interacts with it. Opening another handle does not create another agent.

```text
One X Growth Agent program
├── FastAgent account → Agent A
│   ├── Conversations, work history, and files for FastAgent
│   └── Access from the host and its HTTP clients
└── Duang account → Agent B
    ├── Conversations, work history, and files for Duang
    └── Access from its own authorized callers
```

In the [embedding example](developer-experience.md#embed-from-source-or-deploy-a-package), the imported source is the shared program. The first `createAgent()` returns a local handle to A. Tomorrow, `loadAgent()` returns a new handle to **the same A**. Creating B at a different address starts independent work. Neither opening a new session in A nor connecting to A over HTTP creates B.

A **worker** is a replaceable process that can run one or more instances. A **service** exposes operations over a network. Neither owns the instance's identity. A local owner releases the resources acquired for its activation. A connected caller can detach without closing that owner. Losing a worker or replacing a service does not delete the instance.

## Instance identity

**Identity** answers “which agent?” **Location** answers “where can I find its state?” **Authority** answers “who may act for it?” A storage path, package name, conversation label, or service URL alone cannot answer all three.

Use a stable identity for one instance lifetime. FastAgent assigns it on local creation. A trusted application can instead establish that lifetime during provisioning. A reusable account or project name alone is insufficient: retiring an instance and creating another must yield distinct identities. An optional `name` selects an agent in a scope and can later point elsewhere. A remote base address used for continuation must stay bound to one lifecycle. Use `info().id` for remote discovery.

Moving compatible state can preserve identity. **Freshness** is a separate question: an older copy can carry the correct ID. Verify the [recovery set](storage.md#backup-move-and-restore) and current write authority independently.

The host authorizes access. One account can have separate test and production agents; several collaborators can share a single project agent. A deployment may locate state by a directory or a key in a shared database. These are implementation choices, not additional Agent API resources.

### Creation and reopening

[Creation and startup](instance-opening.md) both return a usable local handle by default. Creation establishes a new identity. Startup requires existing state and never creates a replacement. The host must [verify identity independently](instance-opening.md#production-identity-checks) before recovery.

### Program upgrades

Publishing a package does not deploy it. A host can [activate an instance with a compatible program](runtime-mutability.md#which-program-runs) in the same process or a replacement worker. The same instance keeps its identity, history, queue, confirmed progress and pending decisions. The application and integration must establish compatibility before affected work can resume, including an already approved tool not yet dispatched.

### Identity checks

- Open the same program for A and B. An instance-specific marker written in A must be absent in B, even with identical session IDs.
- Reach A through a second client, then close and reopen A. The remote client and the reopened handle must observe A's marker. A missing volume must not be mistaken for first use.
- Deploy an updated program to A only. A retains its identity and continues compatible work. B keeps running its existing program.

## Runtime state and application state

Each [retained fact](storage.md#what-must-survive) has one authority. The host verifies identity and resource bindings. The harness records accepted work and progress. A caller view can derive outcomes from these commitments. The application decides what to remember and what to do next. Sharing infrastructure does not imply sharing ownership or transaction semantics.

| Example | Authority | What FastAgent preserves |
| --- | --- | --- |
| An editorial goal or research method | Agent instructions or application | Accepted inputs and confirmed progress, not a copy of the original program |
| A campaign ledger stored as a workspace file | Application defines the schema and meaning | Committed file contents under the workspace contract |
| Analytics, long-term memory, or orders in an external database | Application or external service | Committed tool results and references, not the external database |
| A follow-up booked with a scheduler | Application and scheduler | The scheduling tool's recorded outcome and any later accepted invocation |
| A pending approval | Harness requests a decision under application policy | The interrupt, continuation, and recorded response |

The application decides whether to translate a business event into a message. Execution recovery starts when the harness accepts the submission. A future job is not a pending execution merely because the agent mentioned it. A goal, plan, memory, or schedule does not need a corresponding Agent API resource.

## What belongs to an instance?

An instance can exist before its first session. The following example uses the Agent API. Its session, message, entry and interrupt concepts describe what callers can observe; they do not prescribe kernel records or a native storage layout.

```text
Instance: project-a
├── Session A: research-42
│   ├── Committed conversation entries and tool results
│   └── Accepted messages, shared execution progress, and outcomes
├── Session B: analysis-42
│   └── Separate conversation entries and work
├── Workspace: saved research, scripts, drafts, and media
└── Recovery records: committed settings, progress, consumed steps, decisions and tool dispatch evidence
```

### Conversation and session

A [**session**](session-model.md) groups messages that share history and a scope for control within one instance. A **conversation** is the exchange recorded there. Callers can [select a session](session-model.md#choosing-a-session) by ID, address one external thread lifetime with `sessionKey`, or request a fresh history. The external label is a selector, not a second history resource. A fresh history does not imply a private workspace.

### Task, message, and execution

A **task** is a unit of work defined by the application. A **message** tracks one accepted input and its outcome. An **entry** records a committed fact in session history. A queued message can have an ID before it has an entry. An [**execution**](execution-model.md) is the work an instance advances and recovers together. A queued message may never start, a steering message can join ongoing work, and one execution can span multiple worker attempts. Neither tasks nor executions require a separate public resource.

| Identifier | Scope | What a retry or reconnect must preserve |
| --- | --- | --- |
| Instance ID | [Logical instance](#instance-identity) independent of its location | The same identity across restarts and compatible upgrades |
| Session ID | Instance | The specific history and inbox |
| Request idempotency key | Instance, authorized caller namespace, operation and original target | Within the [retry window](session-model.md#retries-and-identity-reuse), find the original submission or refuse if retired; reject conflicting reuse |
| Message ID | Instance | [Direct access](agent-api.md#submit-wait-and-reconnect) to one accepted input and its outcome, even when several inputs share an answer |
| Interrupt ID | Instance | One immutable question, linked to its owning message, independent of the tool call ID |

A request key protects admission, not writes inside a tool. The [application or tool](architecture.md#external-actions) can use its own business identifiers. No identifier grants access by itself.

## Observable state

Message status answers **what happened to this submission?** Session status answers **what is the session doing now?** Neither establishes [worker availability or live progress](operability.md#read-the-evidence-at-the-right-scope).

| Message status | Meaning | What the caller can do |
| --- | --- | --- |
| `queued` | Accepted but not yet incorporated | Observe, withdraw if supported, or cancel session work |
| `running` | Execution has started and has no terminal result or pending human decision | Observe, send instructions, or request cancellation |
| `requires_action` | One or more outstanding human decisions block this work | Inspect each interrupt kind and answer that question by ID |
| `completed` | The message finished successfully under its declared contracts | Read the result and any committed artifacts |
| `incomplete` | Work ended at a limit without a complete answer | Inspect partial output and decide whether to send new work |
| `failed` | The accepted submission could not finish | Inspect the error and last confirmed step |
| `canceled` | The submission was stopped or withdrawn | Check which work stopped and which calls may already have started |

The last four states are terminal for that message. Apply the [outcome contract](durability.md#observable-outcomes) when several messages share work or several interrupts are pending. A denial is a decision about a tool call, not necessarily a failed message. A client timeout, lost connection, or change of worker is not a cancellation. Recovery continues the accepted submission; it does not create a second user message.

An idle session can contain a failed message. A session waiting for approval can have no live worker. A `running` message alone is not proof that a worker is healthy. The Agent API binding MUST derive observed status from committed decisions and execution progress, not from an open socket.

## Files, software, and authority

- **Workspace:** the [working files of an instance](workspace.md#file-ownership-and-lifetime). A tool's working directory (`cwd`) is a path, not a separate resource. A [durable workspace](durability.md#durable-workspace) preserves acknowledged work across the failures it covers.
- **Environment:** the [capabilities available to a tool](environment.md#where-to-check). Re-establish required access on replacement. Installing software does not revise the definition or promise that the installation will survive.
- **Sandbox:** an isolation boundary for executing tools. It can contain a working copy of the workspace. Replacing it must not discard acknowledged durable changes. A sandbox is neither a session nor the source of durable identity.
- **Harness:** the model and tool loop. It can own its execution format and provide [authoritative recovery evidence](harness-contract.md#responsibility-and-authority).
- **Approval:** an optional [interrupt requested by the harness](architecture.md#optional-approval-interface). A response resolves that request only. The harness determines how the decision affects execution.

For the [X Growth Agent](reference-agent.md), the workspace holds `content/42/demo.mp4`, the environment supplies FFmpeg, and the harness applies the application's publishing policy.
