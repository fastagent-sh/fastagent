---
title: Execution environment
status: proposed
---

# Execution environment

> **Proposed architecture.** This describes how to satisfy [Durable Environment](durability.md#durable-environment).

An **environment** is what a tool can use where it runs. A sandbox constrains execution, an image can supply software, and a workspace holds files. A replacement worker needs the required execution capabilities again. It does not need the original machine.

By default, selected file and shell tools use the execution environment the deployment provides. A selected system shell runs with the executing account's actual permissions. It can reach files outside the workspace and use available network services. Do not require an additional sandbox, Docker, an isolation flag or repeated approval merely for this default. The application and deployment choose any additional isolation; explicit restrictions must hold at the execution location.

Prefer native filesystem and command mechanisms. In Pi use the native execution environment and coding tools. A managed command daemon such as `pi-env` is an optional candidate, not proof of isolation or safe transfer. Remote environments may use provider-native integrations. No common sandbox session protocol is required. Close owned connections; do not destroy a borrowed environment or retained volume on handle close.

## Where to check

FastAgent verifies the [required resources](requirements.md#authoring-surface) at the execution location. Apply the [trust boundary for the actual caller](trust-boundaries.md#who-directs-the-operation) when binding those resources. A shell on the host cannot satisfy a requirement to run in an isolated sandbox. A host tool consuming a sandbox output also needs [access to the saved file](workspace.md#binding-the-actual-files).

Bind static configuration when activating an instance. Sandboxes, connections and credentials can be acquired on demand. Configuration alone does not establish that a particular resource is ready. On replacement or a relevant change, recheck the affected resources, isolation, and [current authority](runtime-mutability.md#what-stays-current) before dependent work. A retained environment cannot restore revoked access. If the required binding is unavailable or cannot be verified, preserve confirmed progress and report the blocker. Never fall back to a less isolated host.

A deployment check must distinguish satisfied, missing and unverified prerequisites. An unallocated sandbox is unverified, not ready. Refuse the affected promise when a requirement is known to be missing. Block the whole activation only when safe independent work is impossible. For deferred resources, complete required checks before the first model request or resumed action that depends on them. Checking a declared executable means locating it on the effective shell path without running it. This establishes neither version compatibility nor authentication.

Process ownership is separate from confinement. Test worker loss without cleanup while a child can still write. Before conflicting reuse, establish that earlier writers have stopped or that the destination rejects their writes. Reconnecting a resource must not replay a command with an unknown outcome. See [write ownership](storage.md#write-ownership).

## Agent-managed dependencies

Declare only software the program needs up front. FastAgent does not infer packages from prompts, scripts or shell history. A working shell can run a script that fails because a module is missing. The shell worked. The script failed. Return the exit status and useful, safe diagnostics to the harness so the agent can decide what to do next.

Within current permissions and remaining execution limits, the agent can inspect the environment, install a package, change the script, choose another approach, or report the problem. A tool error alone does not settle the message. A reply explaining a failure is not evidence that the script succeeded.

An installation changes the current environment, not the agent program. The deployment may retain installed software or provide a fresh environment. The [workspace contract](workspace.md#when-a-write-counts-as-saved) still covers promised files. A saved lockfile can help the agent rebuild, but no dependency manifest is required.

FastAgent does not track packages or replay setup commands from history or files on reopen. A new installation needs current authorization. The agent decides how to repair its dependencies. Recovery of the [original shell call](architecture.md#external-actions) must not silently rerun an interrupted installation.

## Acceptance cases

Use a scripted model, a local package fixture, and an independent tool log. Check actual outputs, not just message status.

1. **Install during work.** Run the [analysis script](reference-agent.md#3-measure-and-adapt-in-a-new-session) without its module. Observe the nonzero exit and missing module in the tool result. Let the agent install the fixture offline and retry the analysis within the same message. Verify 30 clicks from 2,000 impressions gives 1.5%.
2. **Replace the worker.** Keep the script, discard the installation and caches, and start a fresh session. Verify the script is accessible, the agent can repair the missing dependency again, and the earlier publication is not repeated.
3. **Fail the repair.** Remove the package source and rule out alternatives in the fixture. Verify the failed installation reaches the harness, the agent reports the blocker without a fabricated result, and the saved script remains intact.
4. **Lose the sandbox.** Require an isolated shell, then provide one only on the host. Report the missing sandbox capability with zero host dispatches. Restore a compatible sandbox and continue from confirmed progress.
5. **Revoke access.** Save an install command and revoke a credential while work waits. Reopening alone runs no command. A new request cannot use the old grant, reveal the credential, or bypass a denied installation.
6. **Check the target.** Require `python3` and `ffmpeg`. Supply both on the host but only Python in the sandbox. Check before allocation, then after binding: unverified, then missing FFmpeg, with zero dependent model requests. Supply both in the sandbox and verify work can start. Repeat on replacement.
7. **System execution.** Use the existing system shell and retained directory with no extra sandbox. Then remove a remote binding. Verify no host fallback or unrelated credential inheritance. Kill a worker with an outstanding child write; replacement cannot lose confirmed work to the old child. Verify an independent API-only path needs no daemon.
