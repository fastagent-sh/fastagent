---
title: Workspace architecture
status: proposed
---

# Workspace architecture

> **Proposed contract.** See [Sandboxes](../docs/sandboxes.md) for released staging and persistence hooks. Those hooks alone do not establish [workspace durability](durability.md#durable-workspace).

A **workspace** is the set of working files an agent instance can use across tasks. A tool's working directory (`cwd`) defaults to the workspace root. A sandbox limits where the tool can run and what it can access. Changing the path or replacing the sandbox does not change the agent's identity. Retention, working directory and authority are independent. Neither a separate path nor a session ID confines system file tools or shell commands.

## What a developer declares

An agent that only calls APIs need not request a workspace. FastAgent derives file access needs from [enabled tools](requirements.md#what-fastagent-can-derive). Declare [`environment.workspace: "durable"`](requirements.md#authoring-surface) when the program also relies on saved files across workers. The author need not choose a storage provider, allocate a workspace ID, or call a save API. The default local distribution supplies retained storage for the generated project. Prefer a directly retained directory, volume or provider filesystem. No universal synchronization hooks are required.

By default the durable declaration covers ordinary working files under the workspace root, excluding protected resources and explicitly temporary areas. It must at least survive [worker process loss](durability.md#scope-of-a-claim) with the backing storage intact. The deployment specifies the paths, supported file features, retention, and any wider failure coverage. FastAgent must communicate these limits to callers and tools and refuse an unmet requirement before dependent work starts.

For example, after `release.md` is reported as saved, a tool in a fresh session must be able to read it by that relative path after a covered restart. For a local project, show the developer where to open it. For remote work, report the logical file location. The host or client controls how to retrieve it. Never present a nonexistent host path as the output.

## File ownership and lifetime

| What | Authority | Effect of replacing a worker |
| --- | --- | --- |
| Program source, packaged instructions, skills | Agent author | Load the deployed program. Do not restore the package over working files. |
| Runtime state, including history and recovery records | Runtime | Recover through the state store. Do not expose it as a working file or include it in workspace transfers. |
| Working files, including scripts the agent writes | Instance, subject to application access policy | Reattach or restore covered changes at the tool location. A new session or a fork does not copy or rewind them. |
| Scratch files, caches, running processes | Execution environment | May disappear. [Installed dependencies](environment.md#agent-managed-dependencies) are not guaranteed to work on a replacement, even if their files are saved. |
| A published post, order, or externally stored artifact | Destination application | The application checks the destination. Restoring files cannot undo or prove an external action. |

These are logical boundaries, not a mandated directory layout. A local checkout can contain several of them. A repository being edited as the agent's task is working data; editing it does not switch the active program. Protected runtime data and deployment secrets must stay out of transfers. Read-only inputs can be staged separately but are never written back as agent outputs.

Closing a handle, retiring a sandbox, canceling work, or deleting a session does not erase saved files. Instance deletion must identify what the runtime may remove and what remains host-owned. Never recursively delete a host directory merely because it was supplied as a working directory.

## Binding the actual files

1. **Identify and authorize.** Follow the [opening checks](instance-opening.md#opening-contract). Establish which files belong to this instance and what the current worker may change. Only explicit initialization can seed a new workspace. A previously saved workspace may legitimately contain zero files; absence or a failed lookup is not proof of emptiness. Check the actual mount or provider binding, not a marker beside a replaceable directory. A matching marker on an old snapshot cannot establish freshness.
2. **Locate each tool.** Identify where file tools, shell commands, and custom tools actually read and write. A host path and a sandbox path with identical spelling can refer to different files. Tools using unrelated storage are outside the workspace contract unless explicitly integrated.
3. **Prepare before use.** Make the required saved state available at that location. Before a second location consumes an output, establish visibility there or refuse the dependent operation. Do not treat two independently writable copies as interchangeable.
4. **Preserve confinement.** Validate the destination and allowed paths on import, export, and restore. Reject escapes, unsafe links, or unsupported required file features. Never transfer protected data through an alias or switch to a less isolated location to make recovery succeed.

For covered regular files, preserve relative paths, bytes, renames, and deletions. If a task requires permissions, links, or other filesystem semantics, verify support rather than silently changing them. Report excluded or temporary locations before relying on them. An application that requires a particular version of a mutable file must provide a way to recognize it.

## When a write counts as saved

A write can be **visible** to a tool before it is **recoverable** by a replacement. The workspace provider supplies evidence of a save. The harness must enforce the following boundaries before dependent work advances. Delaying just the public response is insufficient.

| Boundary | Required behavior for a durable workspace |
| --- | --- |
| Tool returns or model reports progress | A local write may be visible. Do not report it as durable until confirmed. Generated prose is not a save receipt. |
| Confirm a resumable step | Preserve covered changes the continuation relies on before confirming that step. If a required output cannot be verified on recovery, stop before consuming it. Do not blindly rerun its producer. |
| Request review or other input | Save any files required to make that decision before exposing the interrupt. A path alone does not freeze the reviewed content. |
| Report `completed` | Confirm required durable outputs, including promised removals, before publishing success. Unrelated work does not require a workspace-wide save. |
| Fail, cancel, or hit a limit | Preserve earlier commitments. Report which additional outputs, if any, were confirmed. Do not imply rollback or a successful final save. |

The harness identifies recovery boundaries. Applications and tools identify required outputs; the runtime does not infer dependencies from scripts. The workspace integration must account for covered changes made outside built-in file tools, including shell writes. If a tool can change arbitrary covered files and cannot enumerate them, protect the covered working set or decline the guarantee. This need not copy every file if the backing filesystem already satisfies the contract. For disposable filesystems, integrate any required export with the real save boundary. An idle or shutdown callback alone cannot establish durability.

## Deployment choices

| Arrangement | What can satisfy the contract | Limit |
| --- | --- | --- |
| Retained local directory | Reopen the same authorized files after process loss on the same host. | Loss of that disk requires a separate recovery mechanism. |
| Persistent volume | Attach the correct volume and establish write durability and reader visibility under its actual semantics. Some volumes require explicit commit or refresh. | A mount path alone proves neither identity nor freshness. |
| Retained remote filesystem | Rebind to the correct remote files, verifying retention, access, and the promised failure scope. | Pause and resume do not establish recovery after sandbox deletion. |
| Disposable sandbox with external storage | Export covered changes from the execution filesystem and restore the confirmed set into a replacement. | Seeding from the host does not copy remote edits back. |

For example, an object-backed integration can stage changed objects, verify them, and conditionally publish a manifest describing the resulting files. An interrupted upload must not expose a mixture as a confirmed save. A replacement must not resurrect removed files by overlaying the manifest on an old copy. A manifest is an option, not a universal workspace resource or a file history requirement.

## Handoff and failure

- **Save failed or outcome unknown:** withhold dependent success. If confirmation was lost, reconcile against the authoritative storage before retrying. If files were saved but execution progress was not, their existence alone cannot advance the execution.
- **Recovery blocked:** preserve confirmed state. Report the affected work, safe relative path or scope, execution location, failing operation, and next safe action. Do not replace missing work with a fresh checkout. Never include file contents or credentials in default diagnostics.
- **Ownership changed:** prevent an old runtime upload, restore, or write already in flight from superseding newer confirmed work. If that cannot be enforced, do not grant conflicting access. A state-store lease by itself cannot fence independent file writes.
- **Business edits overlap:** application and tool semantics govern competing edits. The runtime need not merge them or provide transactions between sessions. If an application authorizes publication of exact bytes, it must revalidate those bytes before dispatch or request a new decision under its policy.

## Acceptance cases

Apply the [workspace and cross-contract cases](durability.md#claim-to-test-matrix) to each supported arrangement. Use the [five reference files](reference-agent.md#1-research-and-create) for the full handoff. Record expected bytes or digests independently. Inspect the files from the replacement tool, not just the host or the model's reply.

1. **Process replacement.** Write a file through a tool and edit it through a shell. After confirmed completion, kill the worker without closing it. Reopen under a different absolute path and verify the same relative file in a fresh session. Swap only the mounted work directory while leaving adjacent identity records unchanged. Repeat with an older snapshot of the same lifetime. Require proof of the intended recovery set or block dependent work.
2. **Remote divergence.** Seed `report.md` with `v1`, write `v2` only inside a disposable sandbox, and hold export open. Check both the live response and an independent read of the same message: neither may report dependent success. Kill the worker without cleanup and discard the sandbox while export is blocked. The replacement must not claim `v2` is saved based on the tool result. In a separate trial, finish the save, discard the sandbox and require `v2` on replacement. A host-only flush fails this test. Queue a second write to the same path during export. Protect the promised bytes or defer the conflicting write until the [commit boundary](architecture.md#the-commit-boundary); unrelated work may proceed.
3. **Partial transfer.** Rename one file and delete another. Interrupt export between files and again during restore. Never confirm a mixed set or resume on a partial restore. After successful recovery, verify both old names are absent.
4. **Empty versus missing.** Save an intentional deletion of every covered file. Reopen the empty workspace without reseeding. Repeat with missing or mismatched storage and require refusal before tool access.
5. **Stale owner.** Delay an old upload until after handoff and a newer save. Release the upload while the successor is still active. The old upload cannot replace the new content. Repeat after closing the successor. A deployment unable to guarantee this must refuse the unsafe handoff.
6. **Isolation and review.** Check that transfers exclude protected state, credentials, and another instance's files. Fail a required media save before review: no interrupt claiming the file is ready and no publish attempt. In a separate trial, change the reviewed bytes and verify the demo application does not publish the replacement under the original decision.
