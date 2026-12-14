---
title: Define, create, open, and connect to an agent
status: proposed
---

# Define, create, open, and connect to an agent

> **Proposed API, not released behavior.** Today `defineAgent()` types a configuration object. Returning a complete definition, adding `createAgent()`, and changing opening semantics require SDK review. See [Embedding](../docs/embedding.md) for current usage.

Use `createAgent()` when you want a **new agent**. Use `openAgent()` when you want **the same agent back**. Both return a ready local handle by default. Neither submits a task on your behalf.

## Four operations

| Intent | Proposed call | Result |
| --- | --- | --- |
| Describe what to run | `defineAgent(...)` | A reusable definition. No instance, credentials, or live resources are allocated. |
| Start with independent work | `await createAgent(definition, options)` | A local handle to a newly created instance with a runtime-generated `id`. |
| Continue existing work | `await openAgent(definition, options)` | A local handle to an existing compatible instance. Missing state is an error. |
| Access a service | `connectAgent(url, options)` | A remote handle. The service owns the instance lifecycle. |

These are choices, not four steps to run in sequence. Importing an assembled definition replaces the need to define it yourself. A caller using an existing service needs only `connectAgent()`. Creation and opening are host operations, not endpoints on the remote Agent API.

## Local development

For an agent with its own local storage, supply a dedicated root. FastAgent generates and persists the identity. The caller does not need an ID registry.

```ts
import { resolve } from "node:path";
import { createAgent, openAgent } from "@fastagent-sh/fastagent";
import growthAgent from "./agents/x-growth-agent/index.ts";

const root = resolve("./data/project-a");
const agent = await createAgent(growthAgent, { root });
const originalId = agent.id;
try {
  await agent.invoke({ content: "Research developer questions about shared files." });
} finally {
  await agent.close();
}

const reopened = await openAgent(growthAgent, { root });
try {
  console.log(reopened.id === originalId); // true
} finally {
  await reopened.close();
}
```

The second handle refers to the original instance. A second **create** at that root must fail, even if the first agent never received a message. For another account, create at another root. Changing a display name does not isolate data.

## Production identity checks

An [address](domain-model.md#instance-identity) tells the runtime **where to look**. An independently recorded ID tells it **which instance to expect**. An empty mount fails on either opening path. A mount containing another valid database can look normal to an address-only open.

### Initialize without activating

For a provisioning job, the proposed `activate: false` option returns only an identity receipt. No running handle, service, or active writer remains. Store the returned ID in a trusted project record outside the volume being checked, before enabling any worker.

```ts
const { id } = await createAgent(growthAgent, { root, activate: false });
await projects.saveAgentId(projectId, id);
```

`projects` represents the host application's storage, not a FastAgent registry. A host that also runs the new agent can instead persist `agent.id` from the default creation path before routing requests to it.

### Start or restart

```ts
const expectedId = await projects.getAgentId(projectId);
if (!expectedId) throw new Error("Missing agent identity for this project");
const agent = await openAgent(growthAgent, { root, expectedId });
```

Production hosts MUST require an independent `expectedId`. Never derive it from the store being opened. A missing host record, an invalid ID, or a mismatch must not downgrade startup to address-only mode. Host authorization is still required: an ID is not a credential.

For shared PostgreSQL, `database` and `name` locate state. Use the same `expectedId` check and bind the instance's workspace separately where needed. A provider switch does not migrate an instance.

## Creation contract

1. Verify creation authority and the intended storage target. An inaccessible store is not an empty one. Only an unused address is eligible.
2. Generate a fresh ID and commit it with the initial state, definition revision, and recovery format as one logical operation. At most one concurrent creator wins. Losing calls MUST NOT overwrite or adopt the winner.
3. With `activate: false`, return the committed ID. Otherwise activate **that exact ID** under the [opening contract](#opening-contract) and return a usable handle. The caller can invoke immediately. Creation alone MUST NOT run a model, dispatch a tool, or start an HTTP service.

### Interrupted creation

- **Before commit:** no partial state may be activated. A provisioning owner may retry only after confirming the intended store and absence of committed state. Incomplete or unrecognized state requires repair.
- **After commit, activation fails:** preserve the instance. Report that creation committed, include the new ID for the authorized creator, and identify the failed activation step. Retry opening with that ID after fixing the cause.
- **Response lost or host record not saved:** if the ID was independently recorded, reopen with it. Otherwise stop automatic onboarding. The provisioning owner must verify the original creation against trusted evidence before binding the ID. Finding an instance at the address is not proof of ownership. If ownership cannot be established, leave the state untouched and require operator intervention.

Never call `createAgent()` as a fallback in an `openAgent()` error handler.

## Opening contract

An open MUST require a committed identity, including in local development. If `expectedId` is supplied, compare it under the same ownership boundary used for activation, or recheck it after acquiring ownership. An earlier file-existence check is insufficient.

| Condition | Required behavior |
| --- | --- |
| No unambiguous address | Refuse. Never select a tenant from the definition name. |
| Missing root, database, or instance registration | Report the missing resource and suggest checking the mount or address. Do not initialize state. |
| Unavailable store or access denied | Report the actual failure. Do not treat it as absence. |
| Invalid explicit `expectedId`, including an empty or undefined value | Refuse. Only deliberate omission permits address-only local opening. |
| Committed ID differs from `expectedId` | Refuse before reading user content, restoring files, or dispatching work. Do not expose the other tenant's ID. |
| Incomplete, corrupt, or incompatible state | Preserve it. Identify the failed check and a safe recovery action. |
| Existing writer | Wait for safe handoff or report contention. Never create a second writer. |
| Compatible state and successful identity checks | Follow the [recovery sequence](architecture.md#opening-and-recovering-an-instance), then return a handle with the stored `id`. |

A refused open must not create state directories, initialize schemas, insert registrations, or substitute an empty workspace. Temporary coordination metadata is not registration. A successful open may resume pending work; it is not a read-only existence check.

## Defaults and limits

- **Quickstart:** `fastagent init` scaffolds source. The CLI may record one-time creation intent for a new project-local development target. Consume that intent before creation and retain the generated ID separately. A crash follows the [interrupted creation rules](#interrupted-creation). Repeating `init` must not reset an existing binding.
- **Restarts:** `fastagent start`, `--last`, explicit storage targets, and subsequent CLI invocations require an existing binding. Missing state is never first use.
- **Replacement:** retirement and recreation at the same address require a new ID. Old expected IDs must fail. A compatible [revision upgrade](domain-model.md#definition-revisions-and-upgrades) retains the existing ID.
- **Limits:** address-only opening cannot detect a valid but swapped store. Even an ID match cannot detect a stale backup or two copies of the same instance. Freshness and exclusive ownership across copies require separate controls.

## Acceptance cases

Use SQLite and PostgreSQL where applicable. Inspect committed registrations and external effects, not just returned values.

1. Define once and create at two independent addresses. Both handles are immediately usable, with different IDs and no work submitted by creation itself.
2. Close and reopen an unused instance. Its ID is unchanged. A second create fails. An empty mount or unknown key cannot be opened.
3. Initialize without activation. Verify the receipt, absence of an active writer, and successful strict startup with the saved ID.
4. Swap A's volume for B's valid volume. A strict open for A cannot expose B's work. An absent production ID or explicitly invalid ID cannot bypass the check.
5. Race two creators at one address. Only one registration commits. The loser does not acquire a handle.
6. Interrupt before commit, fail activation after commit, and lose the creation response. Verify each distinct [recovery path](#interrupted-creation) without duplicate initialization.
7. Open while a writer is active, then release it. Verify a single writer throughout and the same ID after handoff.
8. Retire A and create B at the same address. A's saved ID must not activate B even with the same definition.
9. Run the local Quickstart, remove the store, and retry with and without `--last`. Neither invocation may create replacement state.
