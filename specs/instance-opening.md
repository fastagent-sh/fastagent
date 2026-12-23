---
title: Define, create, start, and connect to an agent
status: proposed
---

# Define, create, start, and connect to an agent

> **Target behavior, not the released SDK.** Today `defineAgent()` types a configuration object and [embedding](../docs/embedding.md) uses `openAgent()`, which can initialize missing state. The proposed `startAgent()` requires an existing instance. SDK signatures and migration require separate review.

Create a **new instance**, start **an existing instance on this host**, or connect to **a service that runs it**. Starting can resume accepted work before the caller sends a message or checks status. Do not use startup for inspection.

## Four operations

| Operation | Contract |
| --- | --- |
| `defineAgent()` | Describe a reusable program without creating an instance or allocating live resources. |
| `createAgent()` | Establish a new identity and return a ready local handle by default. |
| `startAgent()` | Activate the intended existing instance and return a local handle. Never create replacement state. |
| `connectAgent()` | Access an existing service through a remote handle. The service owns activation. |

The host calls top-level `createAgent()` or `startAgent()` with a definition it constructs, [loads from a directory](authoring.md#choose-the-source-explicitly) or imports from a package. The definition can contain executable tools and factories, but it has no lifecycle methods. The host selects the runtime. A service client needs only `connectAgent()` and no access to storage. Creation and startup are not remote Agent API operations.

## Creation contract

1. Verify that the host is authorized to create an instance for the selected program and that the target is unused. A store that cannot be read is not an empty store. An instance with no messages is still an existing instance.
2. FastAgent generates the identity and commits it with the initial state. Concurrent creators for the same target must not establish competing instances. A losing call cannot overwrite or silently adopt the winner.
3. Return a ready handle to that exact instance by default. A host may request initialization alone and receive the identity without starting a worker, invoking tool factories, starting native plugins or requiring execution credentials. Creation itself must not invoke a model, dispatch a tool, or start a service.

### Interrupted creation

- **Before commit:** never activate partial state. Confirm absence on the intended store before retrying. Report incomplete or unrecognized state for repair.
- **After commit, activation fails:** preserve the instance. Tell the authorized creator that creation succeeded, identify the instance and failed activation step, and direct them to start that instance after repair.
- **Response lost:** reconcile against trusted evidence of the original creation. If identity is uncertain, stop automatic onboarding and require operator intervention. Finding data at a location is not proof of ownership.

## Opening contract

Before `startAgent()` can release work, verify the intended instance and the program selected by the deployment. A directory locates data; its path does not establish identity. A package name alone cannot establish [upgrade compatibility](runtime-mutability.md#which-program-runs).

| Condition | Required behavior |
| --- | --- |
| Ambiguous target or insufficient access | Refuse. A definition name is not authorization. |
| Missing, inaccessible, or incompatible instance state | Distinguish the cause, preserve existing data and refuse activation before native repair. An empty namespace for another harness cannot substitute for the original history. |
| Required identity check fails | Refuse before exposing user content, restoring files, or running work. Do not disclose the other account's identity. |
| Conflicting ownership | Coordinate a safe handoff or report contention. Do not allow conflicting runtime commits. |
| A continuation is incompatible with the deployed program or harness | If the instance is readable, isolate [affected work](runtime-mutability.md#which-program-runs) and report what must be repaired. Preserve the queue, interrupts and decisions. If isolation cannot be enforced, refuse activation. |
| Compatible state and valid authority | Follow the [recovery sequence](architecture.md#opening-and-recovering-an-instance), then return a handle to the original agent. |

Use the [storage integration](storage.md#default-local-database) to distinguish creation from opening. Check existing format markers before bootstrap or migration can replace them. An interrupted creation or conversion must not make a partial database look ready. A refused open must not initialize state, insert a replacement registration, or substitute an empty workspace. Distinguish an [intentionally empty workspace](workspace.md#binding-the-actual-files) from a missing mount before seeding files. Closing a handle releases runtime resources without deleting the agent.

For copied or restored state, verify the [recovery set and writer transfer](storage.md#backup-move-and-restore) before activation. A matching ID alone cannot establish that a backup is complete or current.

### Production identity checks

Production recovery requires trusted evidence of [which agent to expect](domain-model.md#instance-identity) independent of the state being opened. A host record or trusted deployment mapping can provide that evidence. Verify the match at activation, not just in an earlier lookup. Missing or invalid evidence must never weaken a required check.

Local development may rely on a dedicated location alone. This detects missing state but cannot detect a valid database mounted for the wrong account. Even a matching ID cannot prove freshness or establish write authority across copies.

## Defaults and limits

- **Quickstart:** a freshly initialized project's own development target may allow one-time creation. Never infer first use from missing state. Repeating `init` must not reset an agent.
- **Restarts:** `fastagent start`, `--last`, explicit storage targets, and subsequent CLI invocations require existing state. Never fall back to `createAgent()` when `startAgent()` fails.
- **Replacement:** reuse of a retired location creates a new identity. A compatible [program upgrade](domain-model.md#program-upgrades) retains the original identity.

## Candidate SDK syntax

The operation names and outcomes above are the design baseline. The option names, return fields, and storage examples below are **illustrative**. They do not require a public storage provider, binding object, or central registry.

### Local development

Assume `growth-agent.ts` exports a [definition](authoring.md#start-in-an-application). The same operations apply to a loaded directory or installed package.

```ts
import { resolve } from "node:path";
import { createAgent, startAgent } from "@fastagent-sh/fastagent";
import growthAgent from "./growth-agent.ts";

const root = resolve("./data/project-a");
const agent = await createAgent(growthAgent, { root });
const originalId = agent.id;
try {
  await agent.invoke({ content: "Research developer questions about shared files." });
} finally {
  await agent.close();
}

const restarted = await startAgent(growthAgent, { root });
try {
  console.log(restarted.id === originalId); // true
} finally {
  await restarted.close();
}
```

### Initialize without activating

A provisioning job could receive only an identity receipt. Here `projects` belongs to the application, outside the volume being checked.

```ts
const { id } = await createAgent(growthAgent, { root, activate: false });
await projects.saveAgentId(projectId, id);
```

### Start or restart

A worker could load the expected ID from that record. A deployment can also supply an equivalent independent check without requiring every caller to pass an ID.

```ts
const expectedId = await projects.getAgentId(projectId);
if (!expectedId) throw new Error("Missing agent identity for this project");
const agent = await startAgent(growthAgent, { root, expectedId });
```

## Acceptance cases

Exercise local and shared backends where applicable. Inspect durable state and external effects, not just return values.

1. Create two independent agents from one definition. Both handles are immediately usable, with different identities and no work submitted by creation itself.
2. Close and reopen an unused agent. Its identity is unchanged. A second create fails. An empty replacement volume or unknown database key cannot be opened.
3. Initialize without activation while execution credentials and plugin services are unavailable. Verify the identity receipt, no factory or plugin startup and no dispatch. Supply the prerequisites, start the instance, interrupt accepted work and replace the worker. Verify that startup can resume it without a new submission. Constructing a remote client must not start a local worker.
4. Point A at B's valid state. Strict opening cannot expose B's work. Repeat with missing and invalid verification evidence.
5. Race two creators for one target. Only one creation commits. The loser does not acquire a handle.
6. Interrupt creation before commit, fail activation after commit, and lose the response. Verify each [recovery path](#interrupted-creation) without duplicate initialization.
7. Attempt a conflicting open during handoff. Verify the same identity afterward and that the former owner cannot overwrite confirmed progress.
8. Retire A and create B at the same location. A's trusted identity must not activate B even with the same definition.
9. Run the local Quickstart, remove the store, and retry with and without `--last`. Neither invocation may create replacement state.
10. Open a populated instance with an incompatible harness and an empty native namespace. Verify no new history, dispatch or decision consumption. Reopen with the original compatible harness and recover the same receipts, queue and pending wait.
