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
| `connectAgent()` | Access an existing service through a remote handle. Connecting does not activate an instance. |

The host calls top-level `createAgent()` or `startAgent()` with a definition it constructs, [loads from a directory](authoring.md#choose-the-source-explicitly) or imports from a package. The definition can contain executable tools and factories, but it has no lifecycle methods. The host selects the runtime. A service client needs only `connectAgent()` and no access to storage. Creation and startup are not remote Agent API operations.

Validate `createAgent` and `startAgent` options at runtime before applying defaults, allocating resources or touching instance state. Reject unknown fields, invalid values and incompatible combinations, including options passed through variables or spreads. Only omission selects a default. For example, `activate` belongs to creation only; a misspelled flag must never start a worker.

## Creation contract

1. Verify that the host is authorized to create an instance for the selected program and that the target is unused. A store that cannot be read is not an empty store. An instance with no messages is still an existing instance.
2. Establish one stable identity and commit its binding to the initial state. FastAgent generates the identity for local creation. Concurrent creators for the same target must not establish competing instances. A losing call cannot overwrite or silently adopt the winner.
3. Return a ready handle to that exact instance by default. A host may request initialization alone and receive the identity without starting a worker, invoking tool factories, starting native plugins or requiring execution credentials. Creation itself must not invoke a model, dispatch a tool, or start a service.

A trusted application or infrastructure provider may already have provisioned the instance. In that case start the existing instance without a second creation, ID or registry. The provider must establish the same guarantees, including unique creation, retirement and [independent verification](#production-identity-checks) before the first session. If a customer key can name successive agents, distinguish each lifetime independently of that key. An existing directory is never proof of provisioning.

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

Every restart requires trusted evidence of [which agent to expect](domain-model.md#instance-identity) independent of the state being opened. When opening a location directly, supply the expected instance ID. A trusted host binding may perform the equivalent check. A local `root` locates files; shared storage needs an explicit target independent of the program's display name.

Reject missing, invalid or mismatched evidence. Recheck the identity, native state and required workspace bindings under [write ownership](storage.md#write-ownership) before native repair or dispatch. A prior lookup can race a target replacement. Checking the returned handle is too late.

### Release and replacement

Closing the local owner ends its activation. Stop new dispatch, release the resources acquired for that activation and leave borrowed pools, servers and other instances usable. Closing a connection, closing the owner and [canceling work](session-model.md#admission-and-control) are distinct operations.

Keep conflicting writers excluded until they can no longer commit, or require enforcement at the destination. If cleanup fails, preserve the original failure, report the release problem and refuse unsafe reuse. A replacement cannot rely on a shutdown callback having run.

## Defaults and limits

- **Quickstart:** the CLI may provision a fresh project's development target once and keep its trusted identity outside that target. Never infer first use from missing state or a missing identity record. Repeating `init` must not reset an agent.
- **Restarts:** `fastagent start`, `--last`, explicit storage targets, and subsequent CLI invocations require existing state. Never fall back to `createAgent()` when `startAgent()` fails.
- **Replacement:** reuse of a retired location creates a new identity. A compatible [program upgrade](domain-model.md#program-upgrades) retains the original identity.

## Candidate SDK syntax

The operation names and outcomes above are the design baseline. The option names, return fields, and storage examples below are **illustrative**. They do not require a public storage provider, binding object, or central registry.

### Local development

Assume `growth-agent.ts` exports a [definition](authoring.md#start-in-an-application). The application keeps `projects` outside the work directory. The same operations apply to a loaded directory or installed package.

```ts
import { resolve } from "node:path";
import { createAgent, startAgent } from "@fastagent-sh/fastagent";
import growthAgent from "./growth-agent.ts";

const root = resolve("./data/project-a");
const agent = await createAgent(growthAgent, { root });
try {
  await projects.saveAgentId(projectId, agent.id);
  await agent.invoke({ content: "Research developer questions about shared files." });
} finally {
  await agent.close();
}

const expectedId = await projects.getAgentId(projectId);
if (!expectedId) throw new Error("Missing agent identity for this project");
const restarted = await startAgent(growthAgent, { root, expectedId });
try {
  console.log(restarted.id === expectedId); // true
} finally {
  await restarted.close();
}
```

### Initialize without activating

A provisioning job can request only an identity receipt. Save it in the same independent application record before starting a worker.

```ts
const { id } = await createAgent(growthAgent, { root, activate: false });
await projects.saveAgentId(projectId, id);
```

### Start or restart

Use the same checked startup as in [local development](#local-development) after either form of creation. If saving the identity fails, [reconcile creation](#interrupted-creation) before retrying. Do not read the expected ID from the storage being verified.

## Acceptance cases

Exercise local and shared backends where applicable. Inspect durable state and external effects, not just return values.

1. Create two independent agents from one definition. Both handles are immediately usable, with different identities and no work submitted by creation itself.
2. Close and reopen an unused agent. Its identity is unchanged. A second create fails. Repeat with a trusted external binding and verify no duplicate provisioning. An empty replacement volume or unknown database key cannot be opened.
3. Initialize without activation while execution credentials and plugin services are unavailable. Verify the identity receipt, no factory or plugin startup and no dispatch. Pass a variable with `actviate: false` (misspelled) to creation, then pass `activate: false` to startup. Both must fail before allocation, state changes or activation. Supply the prerequisites, start the instance, interrupt accepted work and replace the worker. Verify that startup can resume it without a new submission. Constructing a remote client must not start a local worker.
4. Point A at B's valid state. Strict opening cannot expose B's work. Repeat with missing and invalid verification evidence. Swap the target after a successful preflight but before acquiring ownership. Verify no native repair or dispatch.
5. Race two creators for one target. Only one creation commits. The loser does not acquire a handle.
6. Interrupt creation before commit, fail activation after commit, and lose the response. Verify each [recovery path](#interrupted-creation) without duplicate initialization.
7. Attempt a conflicting open during handoff. Verify the same identity afterward and that the former owner cannot overwrite confirmed progress. Fail activation and release separately and together. Check both failures remain diagnosable, conflicting reuse is blocked while ownership is uncertain, and borrowed resources still work.
8. Retire A and create B at the same location. A's trusted identity must not activate B even with the same definition. Repeat with a reused application account key.
9. Run the local Quickstart, remove the store, and retry with and without `--last`. Neither invocation may create replacement state. Restore the original store, remove only the independent identity record and verify the same refusal.
10. Open a populated instance with an incompatible harness and an empty native namespace. Verify no new history, dispatch or decision consumption. Reopen with the original compatible harness and recover the same receipts, queue and pending wait.
