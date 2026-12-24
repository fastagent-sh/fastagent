---
title: FastAgent product specification
status: proposed
---

# FastAgent product specification

> **Proposed target.** These specifications describe the product we want to build. For supported behavior and runnable examples, see the [released documentation](../docs/README.md).

**FastAgent is the open-source runtime for durable agents.** Our goal is to make AI agents as easy to build, ship, and run as ordinary software.

A **durable agent** keeps its identity and work across tasks, sessions, restarts, and deployments. One [definition](domain-model.md#what-is-an-agent) can power many independent instances. An agent can answer individual requests or pursue an ongoing objective as new inputs arrive. It does not need a continuously running process.

**You define what your agent does. FastAgent manages how it runs.** The [X Growth Agent](reference-agent.md) illustrates one autonomous application. A request-driven assistant uses the same runtime without adopting its operating model.

Read the [developer experience](developer-experience.md) for the end-to-end example, the [domain model](domain-model.md) for identity and ownership, and the [runtime architecture](architecture.md) for enforcement. **MUST** and **MUST NOT** describe required target behavior. Examples illustrate that behavior without fixing a public API.

## Who builds with FastAgent?

| Developer | Job | What success looks like |
| --- | --- | --- |
| Application developer | Add an agent to an existing backend | Import a local definition, reuse application authentication, and keep each customer's work separate. |
| Service developer | Run an agent for callers in different languages | Ship a versioned package, serve it over HTTP, and let clients reconnect without resubmitting work. |
| Operator | Keep agents working across restarts and deployments | Identify a blocker, replace the worker and check what execution resumed. |

## Product principles

### Durable by design

FastAgent provides [agent-level durability](#agent-level-durability) across tasks, sessions, and deployments. Developers can tell which work was committed and which resources they must supply again.

### Runs on your stack

Developers can run an agent from source, then distribute it as a standard npm package. An application can embed the agent or connect to a self-hosted HTTP service. Both paths MUST expose the same Agent API behavior for shared operations. No FastAgent account or managed service is required.

[Portability](portability.md) means running the program with its chosen harness on compatible hosts. Supporting another harness is a separate claim. Choosing another deployment target does not transfer state. Reopening an instance requires its identity, compatible state, and access to its resources. A [compatible program upgrade](runtime-mutability.md#which-program-runs) can continue pending work without the original package. The harness must still be able to read the saved state.

### Under your control

[Operability](operability.md) means developers can observe progress, diagnose a failure and intervene while work is running. The runtime MUST distinguish work waiting for a person from a failed operation or an unavailable worker. It must report the scope and result of an intervention. Closing a client connection does not cancel work. Canceling work does not undo an external write.

## Architecture principles

These principles set the boundary of the [runtime kernel](architecture.md#what-the-kernel-owns).

1. **Agent-level durability.** The same instance can build on completed work as well as resume unfinished work.
2. **Independent lifecycle.** An instance can exist without an active worker, process, or sandbox.
3. **Mechanism over policy.** FastAgent provides execution and control mechanisms. Applications and harnesses decide how to use them.
4. **Minimal responsibility.** Coordinate only what requires runtime authority. Tools and applications own the meaning and consistency of their business operations.
5. **Behavior over implementation.** Specify what a caller can observe after success, failure, or interruption. Do not require a particular persistence protocol.
6. **Infrastructure independence.** Require capabilities rather than a particular database, cloud, or execution provider. Refuse configurations that cannot meet the declared contract.

## Agent-level durability

The unit of continuity is an **agent instance**. A new session can reuse a prior task's saved files without inheriting its conversation. A replacement worker can restore a pending approval without asking the caller to resubmit the task.

| Contract | What the runtime must recover | What the deployment must supply |
| --- | --- | --- |
| [Conversation](durability.md#durable-conversation) | Committed entries, tool results, and their order within a session | Persistent state storage for the same instance |
| [Execution](durability.md#durable-execution) | Accepted inputs, confirmed progress, pending decisions, and confirmed tool results or interruptions | A compatible definition, harness, and access to the required resources |
| [Workspace](durability.md#durable-workspace) | Files acknowledged as durable where tools actually run, including remote edits | Resources that retain or restore those files across the agreed failures |
| [Environment](durability.md#durable-environment) | Required execution capabilities and isolation where tools run | A compatible host, image, or sandbox template and current credentials |

An agent that only calls APIs need not request a filesystem. An agent that requires durable files MUST NOT silently fall back to temporary storage. Recovery covers committed work, not live token fragments, arbitrary software installations, process memory, or every uncommitted edit.

## Responsibility boundaries

| Owner | Responsibility |
| --- | --- |
| Agent author | Define objectives, instructions, skills, tools and requirements. Choose how the agent handles interrupted calls and verifies business outcomes. |
| Harness or framework | Choose the model loop, planning, and context management. Apply application policy to decide when to request approval and how to handle the response. |
| Host application | Own business state, memory strategy, triggers, and scheduling rules. Authenticate callers, route inputs to authorized instances, and define business policies. |
| FastAgent runtime | Coordinate execution and recovery, enforce configured access boundaries, and expose durable interrupts through the Agent API. |
| Deployment | Provision and retain compute, storage, software, isolation, and credentials. A self-hosted deployment can satisfy all four contracts. |

The open-source runtime does not own end-user channels, business or fleet scheduling, managed billing, or a hosted credential vault. It cannot guarantee model correctness or exactly-once effects in an independent external system.

## Acceptance criteria

Use the [X Growth Agent demo](reference-agent.md#operating-modes) and the [handoff walkthrough](developer-experience.md#publish-and-measure-across-workers). These are acceptance conditions, not measured results.

| Claim | Exercise | Independent check |
| --- | --- | --- |
| [Instance identity](instance-opening.md#acceptance-cases) | Restart with missing state, then try a different account's valid state under strict verification. | Neither open creates replacement state, reads another account's work, or invokes a tool. |
| Agent-level durability | Finish publication, retire its worker, then deliver a later measurement request. | A fresh session on the same instance reuses the saved script and the application's receipt. It does not republish. |
| [Conversation](session-model.md#acceptance-cases) | Reopen session A, then start B on the same instance. | A retains committed entries in order. B has no entries from A. Steering or canceling B does not redirect or cancel A. |
| [Execution](execution-model.md#acceptance-cases) | Replace the worker after the draft is committed. Retry the original request with its original key. | The same submission continues without an implicit approval step. |
| Optional approval | Repeat with a harness that requests approval before publication. | The same pending interrupt survives handoff. The harness receives the decision without a second submission. |
| Workspace | Replace a worker after a confirmed save. Repeat with a persistent volume and a temporary sandbox that syncs files. | The replacement reads the expected files. Missing required output blocks dependent work. |
| [Concurrency](architecture.md#concurrency-boundaries) | Let two tools edit one file. Separately, delay a runtime sync until a new owner saves newer work. | Judge tool edits by the tool's own contract. The stale runtime sync must never overwrite the newer save. |
| Environment | Replace the sandbox with one that can run the saved script but lacks a module it imports. | The agent receives the error, installs the authorized fixture, and produces the expected result without a host fallback. |
| [Portability](portability.md#portability-checks) | Install the same package on another host. Repeat the scenario embedded and over HTTP with equivalent fixtures. | The caller observes equivalent outcomes without a FastAgent account. Verify instance recovery separately from a fresh deployment. |
| Operability | Disconnect, reconnect, inspect, and cancel a session with queued work. | The client can identify the active and queued messages affected. Another session is unchanged. |
| Safe recovery | Interrupt a tool after dispatch but before its result is confirmed. | Identify the interrupted call. Do not assume it never ran or automatically repeat it without [safe re-entry](architecture.md#external-actions). |

A successful clean restart is not evidence of crash recovery. Use the [claim-to-test matrix](durability.md#claim-to-test-matrix) to check recovery at each boundary, including the independent publisher log.
