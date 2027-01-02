---
title: Storage and recovery
status: proposed
---

# Storage and recovery

> **Proposed architecture.** A replacement must be able to recover the [commitments](architecture.md#the-commit-boundary) made to callers. This does not describe the backup set or recovery guarantees of the released runtime.

**Keep the original evidence. Store only what it cannot prove.** Start with the harness's transaction and native history. Put missing facts beside the transition that establishes them when possible. A second execution log would add another handoff to reconcile. A native log alone is insufficient if it cannot distinguish a queued input from a lost one, or a pending approval from a finished turn.

For example, A is waiting for approval and B is queued. A backup that contains a tool result but lacks the question and B's receipt cannot establish that A finished or that B was never accepted. A replacement needs both facts. It does not need two transcripts, two queues or a copy of every message in an approval record.

Each instance has one authoritative set of work state. An application binding, native history and retained resources can supply all the evidence the host needs. Do not require a separate kernel database or a duplicate registry in that case.

## Default local database

**One agent instance, one local work database by default.** Keep the instance identity, native harness state and any missing runtime facts in `agent.sqlite`. SQLite's write-ahead log (WAL) and shared-memory files belong to that database. Workspace files and referenced content can live separately. [Credentials](#credentials-and-recovery) stay outside the work backup.

- **FastAgent** defines what must be verifiable before activation: the intended instance, compatible harness and storage format, and authority to write. These checks must work before the first session exists.
- **The storage integration** controls access to the database, including creation, locking, opening, conversion, backup and close. Check the binding and required native state before any operation that could initialize or repair them. Use existing metadata when sufficient. Do not infer compatibility from the file name or let a new native namespace claim a populated database.
- **The harness** owns its schema, transactions and recovery semantics. Use its supported commit paths for related facts. The kernel need not understand native tables or expose a database handle.

With an exclusive SQLite writer, route operations through the owner's serialized access path. A second connection can be locked out. A raw write on the owner's connection can accidentally join an unrelated transaction and roll back after reporting success. Only an explicit part of that transaction may share its outcome. Do not serialize model or tool execution just to serialize database access.

This default is not a portable file format. A different backend or harness can use another layout with a defined [recovery set](#backup-move-and-restore). PostgreSQL can share a database across instances. Scope identity, uniqueness and [write ownership](#write-ownership) to the instance across all participating schemas. The backends share behavioral checks, not SQL or a migration sequence.

## What must survive

Use the [harness authority rules](harness-contract.md#responsibility-and-authority) per fact. The following are obligations, not tables. The owner of a fact may use native storage. A reference suffices only while the referenced evidence remains accessible and unambiguous.

| Fact | Who establishes it | What a replacement needs |
| --- | --- | --- |
| Instance and compatible state | The local creator or trusted [provisioning authority](instance-opening.md#creation-contract) | Stable identity, compatible native namespace and format, and a way to recognize required retained resources. This must work before the first session exists. Check the [independent identity](instance-opening.md#production-identity-checks) before recovery. |
| Session and settings | Session creation, update, fork or deletion | Session identity, retained history boundary, explicit settings and any retirement needed to prevent ID reuse. A fork has its own lifecycle. |
| Receipt and retry | The native acceptance commit and its associated evidence | Original [request scope](session-model.md#retries-and-identity-reuse), input or durable reference, message ID, order, mode and evidence to compare keyed retries. Preserve the association to the generated session on first invocation. |
| Incorporation and progress | Harness or native extension | Which inputs share work; the continuation, prepared selections, consumed budget and confirmed results across native turns. |
| History and content | Harness commit and any referenced content store | Ordered entries, stable cursors and readable attachments. Only committed history can back durable replay. |
| Wait, decision and stop | The transaction establishing each control | Question, owner, dependents and operation; the winning response or stop and its scope. Preserve a stop against late writes without canceling future work in the session. |
| Tool dispatch | Harness or integration at the [dispatch boundary](execution-model.md#recovery-contract) | Associate possible dispatch with the call and its confirmed result or interruption, including after cancellation. Reuse native progress records when sufficient. |
| Promised files | [Workspace storage](workspace.md#when-a-write-counts-as-saved) | The saved bytes and removals under the retention contract. Retain a link to a pending or confirmed save only when needed to reconcile dependent work. |
| Public outcome | [Settlement rules](durability.md#observable-outcomes) applied to confirmed execution, controls and required saves | Each message's irreversible disposition and applicable answer or error. Preserve any necessary association at the authoritative transition. A projection must not decide a different outcome. |

A receipt returned by a tool can be part of its saved result. The application owns any business ledger and interprets the receipt. FastAgent requires no separate record of transactions inside the tool.

For an [interrupt](harness-contract.md#interrupts-without-a-second-execution-loop), first ask what would be lost if the worker disappeared. Keep the link from the question to the original call and affected receipts, the decision and any progress needed for safe continuation. Reuse the original admission, inbox, results and budget. No second transcript or full session snapshot is required to record a decision.

### Program state

[Code Mode](harness-contract.md#code-mode) can involve three kinds of state with different lifetimes:

- **Live variables** may disappear with the interpreter. Retaining a process between calls does not make its memory durable.
- **Execution progress** belongs to the running program. Keep the evidence needed to reconcile nested calls and reuse confirmed results. A [fork](session-model.md#fork-and-delete) never inherits an active program.
- **Saved values** belong to the scope promised by the feature. For a durable session scratchpad, recover successful changes with their script result. A failed script cannot publish staged values. This rule does not roll back external effects.

When the feature promises historical forks, derive values at the selected entry, including overwrites and removals. An implicit head and the same explicit entry must agree. Prefer a native commit of result and changes. A current snapshot alone cannot establish history; a transcript alone may omit a committed change. Reconcile discrepancies before use or refuse the affected operation. Never run the program to rebuild saved values.

## Credentials and recovery

**Restoring an agent restores its work, not its authorization.** Credentials are deployment inputs. Do not use the instance database, workspace or work backup as a credential store. Retain only the non-secret information needed to identify a dependency or check the intended account. A stored reference must not itself grant access.

- The deployment supplies static secrets to [authorized consumers](requirements.md#deployment-and-delivery). Do not copy them into execution records.
- A CLI user, host or provider can persist a login separately. Where remote sign-in is supported, bind it to an authorized credential store outside the work recovery set. Keep any required installation identity and rotated tokens with that store. A replacement can use the same grant only through a current binding. The store may itself use SQLite. No new public provider interface is required.
- On restore, never discover credentials from copied files or silently substitute another account. Verify [current access](environment.md#where-to-check) before dependent work. If access is missing, preserve progress and identify the required binding or login. A valid approval still does not supply access.

Removing a saved login removes that source only. Other explicitly authorized sources can remain available. Distinguish removing the login, disabling login endpoints and revoking access at the provider. Restoring a backup must not undo a logout or token rotation.

The [released remote login](../docs/remotes.md#remote-model-provider-authentication) persists grants in instance storage. Changing that behavior requires separate review of existing logins, refresh, logout and the Auth API.

## Choosing the commit

1. **Use one authoritative commit.** For example, [Pi](integrations/pi-durable.md#admission-and-placement) can associate a submission and its public receipt in a conversation transaction. A failed transaction publishes neither. A conversation-local request lookup cannot by itself answer a first-invocation retry with no session ID.
2. **Rebuild a view when sufficient.** A [DSH](integrations/dsh.md#activation-and-input) inbox projection can locate accepted input. Compare identity, mode and target against the admission. A synthetic repair, a model context or a live event cannot replace the original evidence.
3. **Check actual handoffs.** If the harness hands off accepted work or decisions across commits, follow the [handoff rules](harness-contract.md#joining-two-commits). The receiver must recognize the work independently of caller key expiry. The same database or file does not make two writes atomic. Do not add a runtime acceptance queue.

On a lost storage commit response, read from an authority that can establish the outcome. A stale replica, unavailable index or timed-out read cannot establish absence. Before retrying, exclude a still-pending first write or use a conditional operation that cannot accept both. Recheck stops and ownership. Repeat this rule if recovery itself fails. Apply the [partial commit cases](harness-contract.md#reconciling-partial-commits); if neither reconciliation nor safe retry is possible, preserve the evidence and report the blocker.

### First invocation without a session ID

These associations are required for the [Agent API selectors](agent-api.md#target-the-original-request). A native host need not create a public session index to activate a program.

A caller sends `{ content: "Publish", idempotencyKey: "job1" }` and loses the response. The retry has no session ID. A search for `job1` across sessions is ambiguous: another session may legitimately have used that key. Neither the latest session nor a thread name absent from that request can identify it.

Preserve the [original request scope](session-model.md#retries-and-identity-reuse). Within the retry window, resolve a scoped input key to the original session and message or recognize retirement. A read must not submit work, create a session or wake a worker. A per-session index alone cannot recover an omitted selector.

For `sessionKey`, retain the binding independently of any individual request key. A new event in that thread still needs the same session after earlier keys expire. A native document or indexed admission can establish the association without a separate database or a second copy of the message.

- **Before acceptance:** native preparation may allocate an ID or write a header. Keep it out of public lookup, listing and latest-session selection. It must not authorize execution. Reuse or reclaim abandoned preparation only after excluding an outstanding commit.
- **At acceptance:** commit visibility of the new session, its first receipt, any thread binding and any retry association together. Competing first inputs to a thread must not expose two sessions. Enforce the [same-session key conflict](session-model.md#retries-and-identity-reuse) at the admission commit, including when a thread name and its session ID race. Distinct events can each be admitted to that history. A lost reply must not make work depend on a retry. Preserve committed admission order, the effective composed input and sufficient original intent to check retry equivalence even after prompt or skill changes.
- **After deletion:** preserve retirement of the session ID and external thread binding beyond the retry window. Keep enough evidence to refuse a still-recognized retry without retaining the deleted content.

Explicit `sessions.create` commits a session without input and has its own retry scope. The service allocates the session ID. A caller-supplied business identifier may select an external thread through first input, never the session ID to allocate.

## Write ownership

A takeover must order **all conflicting authoritative writes** with the change of owner. This includes in-flight writes, deletions, retirement, native repair and delayed runtime file publication. A [thread binding or retry association](#first-invocation-without-a-session-id) that determines where a request goes must share this protection, even when stored outside the native execution tables. A write committed before takeover must be visible to the replacement. A former owner's write arriving afterwards must not take effect or receive a success acknowledgment. Checking a lease before sending a write or observing loss on the next heartbeat is insufficient. A worker can die while a child or upload still has authority. Either exclude conflicting access until writers are quiescent or enforce the current owner's authority at commit. An active flag alone cannot distinguish successive owners.

| Deployment | Sufficient pattern under the stated conditions |
| --- | --- |
| Local SQLite | Hold exclusive ownership across the protected state for the writer's lifetime on a filesystem with reliable locks. Finish or exclude outstanding writes before releasing ownership. Locking one file does not protect independent writers to other files or a copied directory. |
| Shared PostgreSQL | Order takeover and each protected transaction on the same ownership record, for example by locking it and comparing a non-reusable owner value inside the transaction. Abort the whole write on mismatch. A lease can allow takeover; it does not fence unrelated tables or external storage. |
| Separate workspace storage | Reject stale runtime saves at the destination or exclude outstanding writers before transfer. If neither is possible, do not enable conflicting replacement writes. |

A shared path does not establish a shared lock domain. For SQLite, verify that all potential writers actually exclude one another on the selected filesystem, including across host and container boundaries. Seeing the same bytes or taking a lock independently on each side is insufficient. Do not assume concurrent takeover is safe across environments. If mutual exclusion is unverified, prevent overlap through a controlled stop and transfer or refuse conflicting activation.

Use the [opening sequence](architecture.md#opening-and-recovering-an-instance) even when the new worker selects a different harness. Different native locks cannot independently authorize writes to shared instance state. This constrains commits, not parallel execution in independent sessions. It does not revoke an external operation already in flight.

## Reading and retaining state

For [inspection](operability.md#inspect-work-without-activating-it), use a consistent view of the facts supporting each answer. A read-only transaction can still see different commits across statements. Use a stable snapshot, a single consistent read or validate that the relevant facts did not change. Separate stores need compatible evidence too. A missing control record cannot be treated as no pending decision unless completeness is established.

Do not acquire or renew writer authority, request handoff, create missing state, migrate or repair it. Preserve storage locking and include committed WAL data. A read-only connection may still need SQLite coordination files. If the source must remain byte-for-byte untouched, use an owner-supported snapshot or an isolated complete copy taken with writers stopped. Refuse unsafe access rather than bypassing locks.

A projection is disposable only if rebuilding it preserves every promised answer, order and decision without executing work. Resolve a message ID within the instance without requiring a session ID. If a lookup also enforces uniqueness, restore that constraint **before** accepting conflicting input. Keep internal delivery evidence until all possible redeliveries are resolved, even after the [caller retry window](session-model.md#retries-and-identity-reuse). Retiring a session ID can outlive its contents.

Preserve [recorded usage](operability.md#interpret-usage-and-context) at its promised scope. An aggregate can outlive a deleted session without keeping its content. Rebuilding a projection must not charge the same report again.

Locate unfinished work without loading every completed conversation. Page committed history from a stable position without projecting the entire transcript for each page. Bound live buffers separately. A rebuild may scan retained data; a normal cold open or one-page read should not require that rebuild. Report records read and rewritten as well as latency. Do not trade away a required commit to reduce round trips.

## Backup, move and restore

Define the recovery set for each deployment: authoritative instance and native state, required control records, referenced content and promised files. Distinguish an unused optional resource from one that held confirmed work. Use a consistent backup or stop writers and finish required saves before copying. Include database recovery data required by the backup method. Separate snapshots are usable together only when their relationship can be verified or reconciled.

For live SQLite backups, use a supported snapshot operation coordinated with the owner. Otherwise close cleanly before copying the complete recovery set. Never copy a live main file in isolation. It can pass integrity checks and carry the right instance ID while committed inputs exist only in the WAL. On systems with process-scoped file locks, even opening and closing the live file outside SQLite in the owner process can invalidate writer exclusion.

Replacing a worker against intact storage is different from restoring a backup. Verify the selected recovery point's origin and coverage against evidence independent of the copy. A file can be overwritten in place without changing its path or filesystem identity. Neither an instance ID nor a valid format proves that a later commit is not missing. If the provider or operator cannot establish which state is authoritative, block activation.

Inspect before repair. Reject incompatible formats and incomplete or mixed state before advancing affected work. If it cannot be isolated, refuse activation. Preserve the source during conversion and verify identities, controls and references before switching writers. A compatible program update need not convert storage.

A copy carries the same instance ID, not proof of freshness or authority. The deployment must select the authoritative copy and exclude the old writer. Restoring an older backup is not transparent worker replacement: identify the possible loss interval and account for later runtime acknowledgments and possible dispatches before resuming affected work. Restoring a snapshot cannot settle [business outcomes](architecture.md#external-actions). If freshness cannot be established, require operator intervention. Do not merge diverged copies automatically.

### Rehearse recovery

Provide a tested recovery procedure for each default deployment using its storage tools. `fastagent session export` provides session content, not a recovery set. It cannot establish which work to resume. Use the platform’s backup and restore commands rather than a generic FastAgent archive.

1. Identify the intended lifetime, recovery point and covered resources independently of the copy. For a single host, stop writers and finish saves before copying the full set, or coordinate a supported SQLite backup with the corresponding files. For PostgreSQL, use native dumps, snapshots or point-in-time recovery. Account separately for other databases, objects and files.
2. Restore into an isolated location without starting a worker. Compare [confirmed work](operability.md#inspect-work-without-activating-it) with independent receipts, decisions and expected file contents. A database integrity check alone cannot establish coverage. Keep the source intact.
3. Reconcile the loss interval and [issued references](#references-after-restore). Before any real activation, verify compatibility, [current grants](#credentials-and-recovery) and [exclusion of former writers](#write-ownership). Exercise continuation with controlled destinations in a drill. Do not let a rehearsal publish live effects.

### References after restore

Restoring an older snapshot must never make an issued ID or cursor refer to different work. This includes references issued **after** the restore point and [retired session IDs](session-model.md#fork-and-delete) whose retirement the snapshot predates. Preserve the original association or reject the reference. Do not treat a missing retry record as proof of new input during the possible loss interval. If the deployment cannot prevent reuse or misdelivery, refuse activation under that identity.

## Recovery checks

Use fresh readers, independent receipts and the [harness fault cases](harness-contract.md#conformance-cases). A refusal is correct for an unsafe restore, not a successful recovery of intact state.

| Case | Fault or change | Required observation |
| --- | --- | --- |
| S1 | Interrupt [first admission](#first-invocation-without-a-session-id) before commit or lose its reply. Race `invoke` and `stream` across embedded and HTTP, with and without a thread name. Read by original scope with a same-key decoy. | No provisional history or cross-target match. One receipt and action for equivalent retries. Racing a name against its bound session ID with one key yields one admission and one conflict. No dispatch on lookup. Recover the thread after key expiry and refuse rebinding after deletion. |
| S2 | Kill before native acceptance, while queued, after incorporation and again during recovery. Lose confirmation at any separate native handoff. Expire the caller key. | No work before acceptance. Eligible accepted input advances once, in order, without resubmission. A confirmed stop still wins. |
| S3 | Delay a queue or decision write, transfer ownership, confirm cancellation, then release the write. Repeat with the successor still active when the delayed write arrives. Reverse the commit order. | A new reader sees the committed cancellation and its exact scope. No stale wait or queue reappears. Also verify [thread routing across takeover](#thread-routing-across-takeover). |
| S4 | Open another native namespace against the same target while the first writer is live and after it exits. For each claimed locking combination, test competing acquisition in both directions, including host and container where applicable. Try a newer schema marker and interrupt conversion before and after commit. | No competing activation, empty replacement history or overwritten version. If both lock attempts succeed concurrently, the locks alone cannot authorize takeover. Only a verified complete state becomes eligible for use. |
| S5 | Restore a waiting A and queued B. Try a session export alone, omit a required part, mix snapshots, then restore the complete set. | Refuse unsafe recovery. The complete restore preserves both receipts and the original question. An unused optional store remains optional. A valid but older copy cannot establish that all acknowledged work is present. |
| S6 | Rebuild indexes after compaction and deletion. Reconnect from a retained cursor and request one page as history grows. | Same ordered entries and attachments, no replayed work or retired ID reuse. Measure cold reads, page reads and writes for one new input. |
| S7 | Move a copy with a pending workspace save and a tool call interrupted after dispatch. Let the former worker finish late. Repeat with an older backup. | Reject stale runtime writes. Recover promised bytes and dispatch evidence or block affected work if coverage is uncertain. No automatic replay of an unsafe call. |
| S8 | Back up waiting work. Rotate a fixture grant and restore with the current binding, then repeat without it and after logout. Separately place a stale auth file in the restored work directory. | Same receipt and wait. Only the current authorized grant can be used. No credential in the work backup, no revival of a removed grant and no dependent dispatch without access. |
| S9 | With a durable scratchpad, interrupt a write around result commit. Reopen, fork before and after the write and compare both head selectors. Repeat after conversion or omission of required state. | Recover the values at each promised cut or refuse unsafe recovery. No silent reset, inherited execution or repeated tool call. A separate session starts empty. |
| S10 | Race local creators. Hold a native transaction open, submit an unrelated write and roll back the first. Take a supported snapshot during work and contend for ownership. For SQLite compare a main-file-only copy with commits still in the WAL. | One published identity. No false success or unintended rollback of the unrelated write. Writer exclusion survives backup. A fresh reader of the snapshot recovers the commitments at its cut. Reject incomplete copies even when integrity checks pass. |
| S11 | Snapshot A, then admit B in a new session. Save both sets of IDs outside the worker. Restore the snapshot, including a trial overwriting the same files in place. Repeat with a named session deleted after the snapshot. | Refuse unsafe activation under the original identity. For a verified restore, admit C in a new session and look up A and B. A still identifies A. No old read, retry, decision or cancellation may target C or revive retired sessions or thread bindings. Verify the actual history and tool log. |

### Thread routing across takeover

Hold the write that would publish the first binding for a `sessionKey` after submission but before commit. Check that no provisional session is visible. Exercise both orders:

- **Admission first.** Let it commit, then transfer ownership. The replacement must find the original receipt and route a distinct follow-up to that session.
- **Transfer first.** If takeover can complete while the write is pending, have the replacement commit the first input for that thread. Release the delayed write and send a distinct follow-up. Verify that only the session bound by the replacement receives the follow-up. An error from the former worker is not proof that its write had no effect.

If the backend excludes takeover until the first writer stops, verify that exclusion and the outcome of the pending write before admitting the follow-up.
