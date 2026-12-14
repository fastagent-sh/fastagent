---
title: Agent domain model
status: proposed
---

# Agent domain model

> **Proposed contract.** This vocabulary defines the [target product](product.md). It does not add resources or fields to the [released Agent API](../docs/agent-api.md).

## From source to running software

```text
Agent directory ── load ──────────────────┐
       │                                  │
     build                                ▼
       └──► Agent package ── import ──► Definition
                                          │
                                open with identity
                                          │
                                          ▼
                                     Instance ◄── embedded caller
                                          ▲
                                          └────── service ◄── HTTP caller
```

| Term | Meaning | Lifetime |
| --- | --- | --- |
| Agent directory | Source files, instructions, skills, tools, configuration, and static resources | Edited by the author |
| Definition | The assembled description of behavior, capabilities, requirements, and defaults | One revision of the source or package |
| Package | A versioned distribution of the definition and its resources | Independent of any deployment or user data |
| Instance | The logical agent that owns work and its recovery history | From explicit creation to deletion, including periods with no worker |
| Service | An authenticated network interface to the Agent API | Can restart or change address without changing the instance |
| Worker | A replaceable process that runs an instance on behalf of a host | Can serve many isolated instances; does not own their identities |

A definition can create many instances. Opening an existing one requires its storage namespace and stable identity. A package name, process ID, service URL, or user-supplied conversation name alone MUST NOT select a tenant's state. Closing a handle, shutting down a service, or losing a worker does not delete an instance.

An instance records the definition revision and recovery format needed by unfinished work. Opening with an incompatible revision MUST leave the prior state intact and explain how to reopen it. Changing the default model or deploying another package version does not authorize changing the meaning of a pending approval.

## Runtime state and application state

The runtime owns the records needed to identify an instance, resume accepted work, and explain its outcome. The application decides what to remember, how to retrieve it, and what to do next.

| Example | Authority | What FastAgent preserves |
| --- | --- | --- |
| An editorial goal or research method | Agent instructions or application | The association between unfinished work and its definition revision |
| A campaign ledger stored as a workspace file | Application defines the schema and meaning | Committed file contents under the workspace contract |
| Analytics, long-term memory, or orders in an external database | Application or external service | Committed tool results and references, not the external database |
| A follow-up booked with a scheduler | Application and scheduler | The scheduling tool's recorded outcome and any later accepted invocation |
| A pending approval | Runtime, subject to current host authorization | The continuation, review target, and decision history |

The application decides whether to translate a business event into a message. Execution recovery starts when the runtime accepts the submission. A future job is not a pending execution merely because the agent mentioned it. A goal, plan, memory, or schedule does not need a corresponding Agent API resource.

## What belongs to an instance?

```text
Instance: project-a
├── Session A: research-42
│   ├── Committed conversation entries and tool results
│   └── Accepted message → execution → pending approval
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
| Instance identity | Storage namespace and authorized host mapping | The owner of state and files |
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
| `awaiting_approval` | A proposed action requires an authorized decision | Inspect the target and approve or deny the matching interrupt |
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
- **Approval:** an authorized decision bound to the proposed operation, normalized arguments, destination, policy, and reviewed content. An approval cannot be reused as a permission for future actions.

For the [X Growth Agent](reference-agent.md), `content/42/demo.mp4` belongs to the workspace, FFmpeg belongs to the environment, and the right to publish belongs to the authorized operation. Recovering any one of them does not imply the others are available.
