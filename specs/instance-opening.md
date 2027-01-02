---
title: Create, load, and connect to an agent
status: proposed
---

# Create, load, and connect to an agent

> **Proposed lifecycle.** For current behavior see [embedding](../docs/embedding.md). Loading can resume accepted work before the caller sends a message. For inspection use [non-activating reads](operability.md#inspect-work-without-activating-it).

## Four operations

| Operation | Contract |
| --- | --- |
| `await createAgent(source, options?)` | Create a new durable agent and return its ready local handle. |
| `await loadAgent(source, options?)` | Activate the intended existing agent. Never create replacement state. |
| `connectAgent(url, options?)` | Return a remote caller handle. Connecting does not activate an instance. |
| `await agent.close()` (local only) | End this handle's participation and release owned resources. Idempotent; not cancellation, drain or deletion. |

Pass a [selected directory, URL, TypeScript or ESM source, or imported program](authoring.md#choose-the-source-explicitly) to the appropriate integration. No intermediate definition or separate start step is required. Await the local operation before calling methods. A remote client has no worker lifecycle or native control privileges.

Validate options before defaulting, allocating resources or touching state, including variables and spreads. Reject unknown fields, invalid values and conflicting selectors. On load, use exactly one of a stable `id`, a scoped `name` or, when both are omitted, an established default binding. Never guess the selector from the spelling. A name can be reassigned; save `agent.id` for continuation. `agent.name` is optional. `root` and `database` locate resources, not agents.

## Creation contract

1. Verify that the host is authorized to create an instance for the selected program and that the target is unused. A store that cannot be read is not an empty store. An instance with no messages is still an existing instance.
2. Acquire exclusive creation rights before initialization. Generate a fresh local ID, bind the initial native state and required resources, then publish one complete identity binding. A competing create must not overwrite or adopt the winner. A requested name must be free in its scope.
3. Activate only after publication. Return the handle for exactly that agent. Creation submits no user input, invokes no model or tool and starts no server. Provisioning alone is an internal step, not an activation flag on either SDK operation.

A trusted application or infrastructure provider may already have provisioned the instance. In that case start the existing instance without a second creation, ID or registry. The provider must establish the same guarantees, including unique creation, retirement and [independent verification](#production-identity-checks) before the first session. If a customer key can name successive agents, distinguish each lifetime independently of that key. An existing directory is never proof of provisioning.

### Interrupted creation

- **Before commit:** never activate partial state. Confirm absence on the intended store before retrying. Report incomplete or unrecognized state for repair.
- **After commit, activation fails:** preserve the instance. Tell the authorized creator that creation succeeded, identify the instance and failed activation step, and direct them to start that instance after repair.
- **Binding delivery fails or response is lost:** preserve any committed instance and existing binding. Report the last confirmed step and reconcile against trusted evidence of the original creation. If identity is uncertain, stop automatic onboarding and require operator intervention. Finding data at a location is not proof of ownership.

## Opening contract

Before `loadAgent()` can release work, verify the intended instance and the program selected by the deployment. A directory locates data; its path does not establish identity. A package name alone cannot establish [upgrade compatibility](runtime-mutability.md#which-program-runs).

| Condition | Required behavior |
| --- | --- |
| Ambiguous target or insufficient access | Refuse. A program name is not authorization. |
| Missing, inaccessible, or incompatible instance state | Distinguish the cause, preserve existing data and refuse activation before native repair. An empty namespace for another harness cannot substitute for the original history. |
| Required identity check fails | Refuse before exposing user content, restoring files, or running work. Do not disclose the other account's identity. |
| Conflicting ownership | Coordinate a safe handoff or report contention. Do not allow conflicting runtime commits. |
| A continuation is incompatible with the deployed program or harness | If the instance is readable, isolate [affected work](runtime-mutability.md#which-program-runs) and report what must be repaired. Preserve the queue, interrupts and decisions. If isolation cannot be enforced, refuse activation. |
| Compatible state and valid authority | Follow the [recovery sequence](architecture.md#opening-and-recovering-an-instance), then return a handle to the original agent. |

Enforce creation, existing-only activation and [non-activating inspection](operability.md#inspect-work-without-activating-it) at the [storage boundary](storage.md#default-local-database). An existence check followed by an opener that can create replacement state is insufficient. Check existing format markers before bootstrap or migration can replace them. An interrupted creation or conversion must not make a partial database look ready. A refused open must not initialize state, insert a replacement registration, or substitute an empty workspace. Distinguish an [intentionally empty workspace](workspace.md#binding-the-actual-files) from a missing mount before seeding files. Closing a handle releases runtime resources without deleting the agent.

For copied or restored state, verify the [recovery set and writer transfer](storage.md#backup-move-and-restore) before activation. A matching ID alone cannot establish that a backup is complete or current.

### Production identity checks

Verify [which lifetime to load](domain-model.md#instance-identity) independently of the state being opened. Resolve a name or established default to the intended ID under trusted authority. For a direct storage location supply `id` or an equivalent independent binding. A tenant or shop ID is sufficient only if it identifies exactly one non-reused lifecycle. No duplicate ID or kernel registry is required. Bind each remote base URL to one lifetime through replacements and upgrades. A moving alias may aid discovery but cannot safely identify a retry; never reuse retired lifecycle addresses.

The default production setup records the expected ID in deployment-owned configuration outside the resources it verifies. Reuse an authoritative installation record when available. Publish the complete binding atomically without overwriting an existing one, even under concurrent creation or retry. For example, redirecting creation output straight into the live file can truncate it before creation is refused. If publication is uncertain, follow [interrupted creation](#interrupted-creation).

Reject missing, invalid or mismatched evidence. An ambient name, alternate store or working directory must not silently change the selected target. Recheck the identity, native state and required workspace bindings under [write ownership](storage.md#write-ownership) before native repair or dispatch. A prior lookup can race a target replacement. Checking the returned handle is too late.

### Release and replacement

Closing the local owner ends its activation. Stop new dispatch, release the resources acquired for that activation and leave borrowed pools, servers and other instances usable. Closing a connection, closing the owner and [canceling work](session-model.md#admission-and-control) are distinct operations.

Keep conflicting writers excluded until they can no longer commit, or require enforcement at the destination. If cleanup fails, preserve the original failure, report the release problem and refuse unsafe reuse. A replacement cannot rely on a shutdown callback having run.

## Defaults and limits

- **New project:** the standalone generator provisions a fresh development agent after installation. Keep trusted identity evidence independent of the resource being opened. A clone needs an explicit `fastagent create`. Adding program files with `fastagent init` never provisions or resets an instance.
- **Restarts:** `dev`, `start` and `invoke` (including [the `--last` shortcut](agent-api.md#cli)) require existing state. Missing identity or storage cannot distinguish a new checkout from lost work. Never fall back from load to create.
- **Replacement:** reuse of a retired location creates a new identity. A compatible [program upgrade](domain-model.md#program-upgrades) retains the original identity.

## Candidate SDK syntax

### Local development

```ts
import { createAgent, loadAgent } from "@fastagent-sh/fastagent";

const fresh = await createAgent("./agent", { name: "campaign" });
const id = fresh.id;
await fresh.close();

const same = await loadAgent("./agent", { id });
try {
  console.log(same.id, same.name);
} finally {
  await same.close();
}
```

### Initialize without activating

The generator, `fastagent create` or a trusted provisioner may establish and return the binding without running factories, starting native plugins or requiring execution credentials. Publish only once. A failed installation must not publish an agent.

### Start or restart

Use `await loadAgent(program, { name: "campaign" })` to select today's named instance, or `await loadAgent("./agent")` for an established default. For a remote lifecycle, import `connectAgent` from `@fastagent-sh/client`. The handle from `connectAgent(url, { apiKey })` exposes its ID through `info()`. Save the stable address and message ID for automation. No preliminary discovery call is necessary.

## Acceptance cases

Exercise local and shared backends where applicable. Inspect durable state and external effects, not just return values.

1. Create two independent agents from one program. Both handles are immediately usable, with different identities and no work submitted by creation itself.
2. Close and reopen an unused agent. Its identity is unchanged. A second create fails. Repeat with a trusted external binding and verify no duplicate provisioning. An empty replacement volume or unknown database key cannot be opened.
3. Initialize without activation while execution credentials and plugin services are unavailable. Verify the identity receipt, no factory or plugin startup and no dispatch. Pass an unsupported activation flag to both SDK operations and a misspelled selector via a spread to `loadAgent`. All must fail before allocation, state changes or activation. Supply the prerequisites, start the instance, interrupt accepted work and replace the worker. Verify that startup can resume it without a new submission. Constructing a remote client must not start a local worker.
4. Give A and B distinct histories under the same program. Keep A's expected identity and location, but substitute B's valid state. Repeat with missing or invalid verification evidence and with a swap between preflight and ownership. Refuse before disclosing B's work, restoring files, repairing state or dispatching. Restore both bindings and verify each original receipt.
5. Race two creators for one target. Only one creation commits. The loser does not acquire a handle.
6. Interrupt creation before commit, lose the binding after commit, fail activation and lose the response separately. Retry against an existing binding. Verify each [recovery path](#interrupted-creation) without duplicate initialization, truncation or replacement of an earlier receipt.
7. Attempt a conflicting open during handoff. Verify the same identity afterward and that the former owner cannot overwrite confirmed progress. Fail activation and release separately and together. Check both failures remain diagnosable, conflicting reuse is blocked while ownership is uncertain, and borrowed resources still work. With a shared pool, close a handle twice, then use that pool to reopen its instance and query another.
8. Retire A and create B at the same location. A's trusted identity must not activate B even with the same program. Repeat with a reused application account key.
9. Run the local Quickstart, remove the store, and retry with and without `--last`. Neither invocation may create replacement state. Restore the original store, remove only the independent identity record and verify the same refusal. Compare a clean clone and total local state loss. Require explicit creation in the former, and preserve recoverability in the latter. Reject a dual selector even if both resolve to the same instance. Reassign a name and verify that the former ID cannot follow it.
10. Open a populated instance with an incompatible harness and an empty native namespace. Verify no new history, dispatch or decision consumption. Reopen with the original compatible harness and recover the same receipts, queue and pending wait.
