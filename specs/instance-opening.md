---
title: Creating and opening an agent instance
status: proposed
---

# Creating and opening an agent instance

> **API proposal, not released behavior.** The names and signatures below are for review. See [Embedding](../docs/embedding.md) for the current SDK.

A service restarts after three months of operation. Its volume is missing, but the mount point is a writable directory. **Startup must fail visibly.** It must neither create a blank agent nor accept work against another account's state.

## Two host operations

| Intent | Proposed call | Success means |
| --- | --- | --- |
| Provision once | `await createInstance(definition, binding)` | The initial identity and recovery record are committed. No running handle is returned. |
| Start or restart | `const agent = await openAgent(definition, binding)` | The expected instance exists, is compatible, and is ready to use through a local handle. |

An open-or-create default makes a missing volume indistinguishable from first use. Instead, the host provisions during onboarding and opens on every startup. It can restrict creation to a provisioning job. Separate method names communicate intent; the deployment must still enforce the permissions.

Both calls are local host operations. `connectAgent()` accesses an existing service. The proposal adds no provisioning endpoint to the Agent API.

### What the host supplies

The [instance address](domain-model.md#instance-identity) tells the runtime **where to look**. The proposed `instanceId` tells it **which instance to expect there**. A valid database at the wrong mount point can pass an existence check and still belong to someone else.

The host allocates a fresh, stable ID for each new instance and saves the address and ID together **before** provisioning, independently of the storage being checked. A project record or deployment configuration is sufficient. No central registry is required. The ID is not a credential, package version, directory name, or per-start random value.

```ts
// Project A's provisioning job. The host has already saved this ID.
const binding = { root: resolve("./data/project-a"), instanceId: project.agentInstanceId };
await createInstance(growthAgent, binding);
```

```ts
// Every worker startup, including the first. Never fall back to creation.
const agent = await openAgent(growthAgent, binding);
```

The snippets run at different times. Each host reconstructs the binding from trusted configuration. Never read the expected ID from the store being opened; that would accept a swapped volume. For shared PostgreSQL, the address uses `database` and `name` instead of a dedicated SQLite root. A worker may still need a separate workspace binding. Switching providers is not a migration.

## Creation contract

1. Authorize creation at the intended address. Require a definition, an unambiguous address, and a fresh ID. Do not treat inability to read the store as evidence of absence.
2. Establish the ID, definition revision, recovery format, and initial state as one logical commit. At most one creator may win at an address. A losing request MUST NOT overwrite state, adopt the winner, or acquire a handle.
3. Return only after the commit. Provisioning MUST NOT invoke a model, execute a tool, resume pending work, or start a service. An existing instance with no messages is still an existing instance.

A failed or interrupted initialization must leave either a complete record or no usable instance. Incomplete or unrecognized state requires explicit repair. Do not silently reinitialize it.

### Lost creation response

If the result is uncertain, keep the original address and ID. The startup owner can attempt a strict open with that ID on the intended store. Success means the instance is active; a mismatch is a conflict. Opening may resume work, so do not use it as a read-only provisioning check. A busy or unavailable store is not evidence that creation failed.

Only the provisioning owner may retry creation, with the same ID, after confirming the original store and absence of a committed instance. A duplicate create is a conflict, not permission to open the winner. Never run `createInstance` in a generic `openAgent` error handler.

## Opening contract

A durable open MUST verify the expected identity against committed state before starting recovery. Verify it under the same ownership boundary used for activation, or recheck it after acquiring ownership. A separate file-existence check followed by a create-capable open is insufficient.

| Condition | Required behavior |
| --- | --- |
| No address or expected identity | Reject ambiguous configuration. Do not select an instance from the definition name. |
| Missing root, database, or instance record | Refuse without initializing an instance. Report the missing resource and suggest checking the mount or binding. |
| Store unavailable or access denied | Report the actual failure. Never treat it as a missing instance. |
| Valid state for a different ID | Refuse before reading user content, restoring files, or dispatching work. Do not expose the other tenant's identity. |
| Incomplete, corrupt, or incompatible state | Preserve it. Identify the failed check and a safe recovery action. |
| Existing writer | Wait for a safe handoff or report contention. Never create a second writer. |
| Matching, compatible instance | Follow the [recovery sequence](architecture.md#opening-and-recovering-an-instance). Only then return a handle. |

A refused open must not create a new state directory, initialize a database schema, insert an instance registration, or substitute an empty workspace. Temporary coordination metadata must not count as registration. A successful open may acquire a lease and write recovery progress. Closing the handle does not delete the identity.

## Defaults and limits

- **Embedded applications and `fastagent start`:** open existing state only. Provision separately before the first start. A deployment restart is never an onboarding signal.
- **Local Quickstart:** `fastagent init` scaffolds source. Only a freshly initialized project's own development target may opt into one-time provisioning. The CLI records that intent and the expected ID separately from the development store. The first invocation consumes the intent before attempting creation. A crash follows the [lost response rules](#lost-creation-response). Repeating `init` must not reset an existing binding.
- **Strict CLI paths:** `--last`, explicit storage targets, and subsequent invocations require an existing binding. Never infer first use from missing files. If the binding is missing or ambiguous, explain how to restore it or explicitly set up a new project.
- **Replacement:** creating a different instance at a retired address requires a new ID. Old bindings must fail. An upgrade of the same instance retains its ID and follows the [revision contract](domain-model.md#definition-revisions-and-upgrades).
- **Limits:** an ID match cannot detect a stale backup or two copies of the same instance. Restore freshness, exclusive ownership across storage copies, and authorization require independent controls. The host must verify the intended storage before initial provisioning.

## Acceptance cases

Exercise both SQLite and PostgreSQL bindings. Check the store and external action log, not just the exception.

1. Open an instance that has never received a message. It succeeds. Repeat against an empty replacement volume or unknown database key. It fails without creating state.
2. Swap A's binding to B's valid store while keeping A's expected ID. No B data or pending work becomes visible to A. Restore the original binding and verify A's marker is intact.
3. Race two creators with different IDs for one address. Exactly one commits. Only its ID can reopen the result.
4. Drop the response after the creation commit. Reopen using the saved ID. Verify one registration and no duplicate initialization.
5. Interrupt creation before commit. No partial record may become an active instance. Retry only through the provisioning path.
6. Open while the original writer is active, then release it. Verify a single writer throughout and the same identity after handoff.
7. Retire A, then create B at the same address with a new ID. An old worker configured for A must not activate B, even if both use the same package.
8. For the local CLI, run the Quickstart twice against one binding. Remove the development store and retry with and without `--last`. Neither invocation may create replacement state.
