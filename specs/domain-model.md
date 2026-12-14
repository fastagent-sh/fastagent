---
title: Agent domain model
status: proposed
---

# Agent domain model

> **Proposed contract.** This vocabulary defines the [target product](product.md). It does not add resources or fields to the [released Agent API](../docs/agent-api.md).

## What is an agent?

An **agent** is a program that uses a model to decide how to respond to input and which actions to take within the capabilities it is given. It may answer one request or pursue an ongoing objective. FastAgent does not prescribe a planning loop, tool set, or memory system.

For example, you can write one X Growth Agent and use it to operate two accounts. The accounts share the program, but each has its own conversations, files, and unfinished work. Each of those independent agents is an **agent instance**.

Three terms distinguish the program, its work, and access to it:

- **Definition:** what can I run?
- **Instance:** whose work am I continuing?
- **Handle:** how do I interact with that instance?

In TypeScript, `Agent` describes the operations available through a handle. The term *agent* alone does not imply a separate resource or identifier.

## From source to a definition

```text
Agent directory ── load from source ───────────► Definition
       │                                            ▲
       └── build ──► Agent package ── import ────────┘
```

| Term | Role | What changes it |
| --- | --- | --- |
| Agent directory | Editable source: instructions, configuration, skills, tools, and static resources | Editing the project |
| Agent definition | An assembled, reusable value describing behavior, capabilities, requirements, and defaults | Loading a new revision |
| Agent package | A versioned artifact that distributes a definition and its resources | Building another artifact |

In the [proposed API](instance-opening.md#four-operations), `defineAgent()` produces a reusable definition. A configuration file is one input. A source entry point and a package entry point can export the assembled definition directly. Loading, building, and importing MUST NOT create an instance or select a customer's state.

A **definition revision** is an immutable snapshot of the assembled program. Reloading edited source produces a new snapshot without changing one already in use. The same declared inputs loaded from source and from a package must describe equivalent behavior and requirements. A revision can declare secret names; credentials, mutable files, and per-instance data do not belong in it.

## Instance and handle

An **instance** keeps its identity from creation until deletion, even when no worker is running. A **handle** is how a caller interacts with it. Opening another handle does not create another agent.

```text
One X Growth Agent definition
├── FastAgent account → Agent A
│   ├── Conversations, work history, and files for FastAgent
│   └── Access from the host and its HTTP clients
└── Duang account → Agent B
    ├── Conversations, work history, and files for Duang
    └── Access from its own authorized callers
```

In the [embedding example](developer-experience.md#embed-from-source-or-deploy-a-package), `growthAgent` is the shared program. The first `createAgent()` returns a local handle to A. Tomorrow, `openAgent()` returns a new handle to **the same A**. Creating B at a different address starts independent work. Neither opening a new session in A nor connecting to A over HTTP creates B.

A **worker** is a replaceable process that runs an instance. A **service** exposes the Agent API over a network. Neither owns the instance's identity. Closing a local handle releases runtime resources; losing a worker, disconnecting a client, or replacing a service does not delete the instance.

## Instance identity

An instance address consists of a **state namespace** and a **stable instance key** within it. The same key in different namespaces addresses different instances. This is a logical address, not a proposed pair of API fields.

| Example | Namespace | Key |
| --- | --- | --- |
| Local SQLite | The persistent state under a dedicated `root` | Implicit: one instance per root. Changing `name` alone does not separate instances. |
| Shared PostgreSQL | The shared FastAgent state store | The host-assigned instance `name`. Different accounts can share a pool without sharing a key. |

FastAgent generates an **instance ID** once at creation and exposes it as `agent.id` on local handles. An address can be reused after retirement; an ID cannot. In production, the host pairs the address with an independently saved `expectedId` to [detect a wrong but valid store](instance-opening.md#production-identity-checks).

The host MUST authorize the mapping from a caller to an instance. Knowing a key does not grant access. A package name, code revision, display name, conversation label, process ID, or service URL alone cannot establish identity. A path on two unrelated disks does not establish shared identity either.

For example, a service operating 10,000 accounts can load one growth agent definition and map each account to a different instance key. An account with separate production and test agents needs two identities. Conversely, several authorized collaborators can share one project's instance. The runtime does not impose one instance per user.

### Creation and reopening

[Creating and opening an agent](instance-opening.md) both return a usable local handle by default. Creation establishes a new identity. Opening requires existing state and never creates a replacement. A provisioning job can request initialization alone and receive only the generated ID.

### Definition revisions and upgrades

**A revision identifies the program. An address locates state. An instance ID identifies whose work continues.** Each instance selects one definition revision for new work at a time. Publishing a new package MUST NOT switch existing instances to it. A host can update one instance to a compatible revision without changing its identity or updating other instances. Package version strings alone cannot prove compatibility.

Unfinished work retains the revision and recovery format it requires. If a replacement cannot honor that binding, it MUST refuse recovery, identify the required revision, and preserve the existing state. It must not silently reinterpret an outstanding decision under new code. This does not require multiple revisions to run concurrently.

### Identity checks

- Open the same definition for A and B. An instance-specific marker written in A must be absent in B, even with identical conversation names.
- Reach A through a second client, then close and reopen A. The remote client and the reopened handle must observe A's marker. A missing volume must not be mistaken for first use.
- Offer a new revision to A while B stays on the old one. A's identity must remain stable, B's binding must not change, and incompatible unfinished work must remain recoverable under the original revision.

## Runtime state and application state

The runtime owns the records needed to identify an instance, resume accepted work, and explain its outcome. The application decides what to remember, how to retrieve it, and what to do next.

| Example | Authority | What FastAgent preserves |
| --- | --- | --- |
| An editorial goal or research method | Agent instructions or application | The association between unfinished work and its definition revision |
| A campaign ledger stored as a workspace file | Application defines the schema and meaning | Committed file contents under the workspace contract |
| Analytics, long-term memory, or orders in an external database | Application or external service | Committed tool results and references, not the external database |
| A follow-up booked with a scheduler | Application and scheduler | The scheduling tool's recorded outcome and any later accepted invocation |
| A pending approval | Harness requests a decision under application policy | The interrupt, continuation, and recorded response |

The application decides whether to translate a business event into a message. Execution recovery starts when the runtime accepts the submission. A future job is not a pending execution merely because the agent mentioned it. A goal, plan, memory, or schedule does not need a corresponding Agent API resource.

## What belongs to an instance?

```text
Instance: project-a
├── Session A: research-42
│   ├── Committed conversation entries and tool results
│   └── Accepted message → execution → saved progress
├── Session B: analysis-42
│   └── Separate conversation entries and work
├── Workspace: research, scripts, drafts, and media at a committed revision
└── Recovery records: progress, requirements, decisions, and effect receipts
```

### Conversation and session

A **session** is the unit of conversation history, message admission, and cancellation. A **conversation** is the dialogue within it. The `conversation` argument is a caller-chosen name mapped to a session within one instance. A session ID addresses one specific session. An unknown explicit ID MUST NOT fall back to the latest session or create a replacement.

A new session starts with its own history. It can read common files but cannot inherit another session's messages, pending approvals, or decisions. Explicit forks can copy a selected history prefix; they MUST NOT copy authority to execute a pending action. Deleting a session does not delete shared files. Session access controls alone cannot isolate mutually untrusted users.

### Task, message, and execution

A **task** is a unit of work defined by the application. It may span several submissions, come from an external event, or form part of a longer objective. A **message** is an accepted submission with an observable status. An **execution** is the runtime's work to process accepted input, possibly across several worker attempts. Neither task nor execution implies a separate public resource. A tool call is one step within an execution.

| Identifier | Scope | What a retry or reconnect must preserve |
| --- | --- | --- |
| Instance ID | [Runtime-generated identity](#instance-identity) independent of the address | The same owner across restarts and compatible upgrades |
| Session ID | Instance | The specific history and inbox |
| Request idempotency key | Instance and invocation target, including initial session creation | The same submission for the same request; reject conflicting reuse |
| Message ID | Session | The accepted submission and its observable result |
| Interrupt ID | Session and owning message | One request for input or a decision about a specific action |
| Effect key | External destination and logical operation | Correlation across attempts, independent of the worker or HTTP connection |
| Workspace revision | Instance | The exact committed file set, not a mutable path |

An idempotency key for a message does not deduplicate writes in an external system. An effect key is useful only if the destination can recognize or reconcile the operation. No identifier grants access by itself.

## Observable state

Message status answers **what happened to this submission?** Session status answers **what is the session doing now?** Worker availability is a third, independent fact.

| Message status | Meaning | What the caller can do |
| --- | --- | --- |
| `queued` | Accepted but not yet executing | Observe or cancel session work |
| `running` | Execution has started and has no terminal result or pending human decision | Observe, send instructions, or request cancellation |
| `awaiting_approval` | The harness requested approval | Inspect the request and approve or deny the matching interrupt |
| `input_required` | Execution needs structured input | Submit input matching the request |
| `completed` | The message finished successfully under its declared contracts | Read the result and any committed artifacts |
| `incomplete` | Execution reached a limit without a complete answer | Inspect partial output and decide whether to send new work |
| `failed` | The accepted submission could not finish | Inspect the error and any uncertain effects before retrying |
| `canceled` | The submission was stopped or withdrawn | Check for effects already performed |

The last four states are terminal for that message. Resolving one interrupt can leave others pending. A denial is a decision about a tool call, not necessarily a failed message. A client timeout, lost connection, or expired writer lease is not a cancellation. Recovery continues the accepted submission; it does not create a second user message.

An idle session can contain a failed message. A session waiting for approval can have no live worker. A `running` message alone is not proof that a worker is healthy. The runtime MUST derive observed status from committed decisions and execution progress, not from an open socket.

## Files, software, and authority

- **Workspace:** the instance's working files. Sessions share committed revisions. A durable workspace has a recoverable revision even when no worker is active. A path names a location, not immutable content.
- **Environment:** the capabilities available to a tool, including command versions. Recreate and verify these capabilities on replacement. Do not rely on a previous process, an interactive installation, or cached credentials.
- **Sandbox:** an isolation boundary for executing tools. It can contain a working copy of the workspace. Replacing it must not discard acknowledged durable changes. A sandbox is neither a session nor the source of durable identity.
- **Harness:** the model and tool loop. It can own its execution format but must honor the runtime's [recovery boundaries](architecture.md#the-commit-boundary).
- **Approval:** an optional [interrupt requested by the harness](architecture.md#optional-approval-interface). A response resolves that request only. The harness determines how the decision affects execution.

For the [X Growth Agent](reference-agent.md), the workspace holds `content/42/demo.mp4`, the environment supplies FFmpeg, and the harness applies the application's publishing policy.
