---
title: Execution environment
status: proposed
---

# Execution environment

> **Proposed architecture.** This describes how to satisfy [Durable Environment](durability.md#durable-environment). The [requirements syntax](requirements.md) is a candidate, not released configuration.

An **environment** is what a tool can use where it runs. A sandbox constrains execution, an image can supply software, and a workspace holds files. A replacement worker needs the required capabilities again. It does not need the original machine.

## Where to check

| Consumer | Check here | Insufficient evidence |
| --- | --- | --- |
| Agent-authored script run by a shell tool | The selected shell environment, with its actual user, executable search path, and working files | The command exists on the host running FastAgent. |
| TypeScript tool running in the application | The tool's host runtime and permitted dependencies | A binary is present only in the coding sandbox. |
| Local MCP subprocess | Its configured launch environment and scoped credentials | The developer's interactive shell can start it. |
| External service | The configured integration's access and declared service capabilities | A local executable has the same name as a remote tool. |

A binding is the environment a particular consumer actually uses, including its identity and access restrictions. Checking a provider label is insufficient. If one tool produces a file in a sandbox and another consumes it on the host, establish [file visibility](workspace.md#binding-the-actual-files) as well as software readiness before dispatch.

## Command checks

`commands` describes executables, not package names, shell scripts, or install instructions. The first proposal supports two checks:

- `"*"`: the command is available for execution by this consumer under the configured policy.
- `">=3.12"`: the command is available and its verified numeric release is at least `3.12`. Accept one to three unsigned decimal components without leading zeroes except `0`. Compare components as integers, padding omitted components with zeroes. `3.9` fails, `3.12.0` passes. This is not a general package version language.

Accept a bare executable name, not a path or command line. Reject empty names, arguments, path separators, and unsupported comparisons at definition validation. Do not construct shell commands from declaration strings. A deployment can supply trusted evidence tied to the executable or a controlled, tool-specific probe at the execution location. Do not assume all programs implement `--version` or run untrusted workspace code as a readiness check.

A version requirement fails if the binding cannot determine a comparable release. Do not guess a version from arbitrary output or treat a prerelease as the corresponding final release. A successful version check does not certify installed Python modules, FFmpeg codecs, browser drivers, or compatibility with every later release. The application or tool owns any stronger functional check.

Example refusal:

```text
render_clip requires ffmpeg >=7 in the video sandbox. Found 6.1.
Select a compatible sandbox image or supply FFmpeg 7 or later there.
```

## Activation and replacement

1. Resolve requirements for the definition revision and the tools selected for this deployment. Supply the authorized resources. Do not infer permission to install packages, expand network access, mount extra paths, or expose host secrets.
2. Verify the actual capabilities before declaring the binding ready. Separate permission to use a service from possession of a credential. A missing capability must not trigger execution on a different, less isolated host.
3. Reuse evidence only while the relevant binding remains valid. Replacement, a changed executable or search path, changed policy, and credential rotation invalidate affected checks. When freshness cannot be established, verify again before dependent work or refuse. An earlier success cannot override an actual dispatch failure.
4. On recovery, load the [required revision](domain-model.md#definition-revisions-and-upgrades), restore required files, and obtain current authority. Report unresolved requirements before repeating work. When repaired, continue from confirmed progress under the [execution recovery contract](execution-model.md#recovery-contract).

A deployment can prepare resources ahead of time or on activation. FastAgent checks readiness and coordinates recovery. The deployment owns provisioning; there is no required package manager, image builder, or automatic installer in the kernel.

## Dependencies discovered during work

A running agent can write software whose requirements were unknown at build time. A tool may install software if authorized. A successful install establishes a fact about that environment only. It does not change the definition revision or automatically become a recovery guarantee.

For the [X Growth Agent](reference-agent.md#one-cycle-across-three-workers), suppose `scripts/analyze.py` imports a new Python module:

| What must continue | Who provides it |
| --- | --- |
| Script, input data, and any dependency description saved as files | The [workspace contract](workspace.md#when-a-write-counts-as-saved) covers their bytes. |
| Compatible Python interpreter | The deployment supplies it and FastAgent verifies the declared minimum at the execution location. |
| Additional module and its usable dependencies | The application or tool arranges a prepared environment or a repeatable setup from trusted inputs and verifies the import before analysis. |
| Permission to fetch or install anything | Current deployment policy. A saved recipe cannot authorize its own execution. |

For unfinished work, the harness must preserve any prerequisite check required by its continuation. For a new task, the application must make the dependency information available independently of the earlier transcript. The runtime does not infer package dependencies by inspecting scripts or shell history. For example, the application can save a lock file and a reference to retained packages, then use an authorized setup tool on the replacement. A lock file alone does not guarantee package availability. A copied virtual environment may contain absolute paths or native binaries incompatible with the new host.

Do not mark a continuation ready on the strength of a previous install receipt. If the setup cannot be reproduced, keep the saved work and identify the missing prerequisite. Do not rerun a prior publication, discard the script, or silently edit the agent definition. If the dependency becomes a permanent program requirement, the author can ship a new compatible revision.

## Acceptance cases

Use controlled fixtures and an independent dispatch log. Repeat the [environment cases](durability.md#claim-to-test-matrix) at activation and on replacement.

1. Keep FFmpeg on the host and omit it in the sandbox. Repeat with `6.1`, an unverifiable release, and `7.0`. Only the last satisfies `>=7`. Check `3.9` versus `3.12` separately to catch string or decimal comparisons.
2. Pass a capability check, then change the execution location, search path, or policy. The old check cannot authorize dispatch. Inspection still works without invoking the model or dependent tool.
3. Rotate or revoke a credential while work waits. Resume only with current authorized access. Verify that diagnostics identify the dependency without its value.
4. Save an analysis script and remove the original environment. Verify that an interpreter alone cannot satisfy a missing module. Rebuild from pinned local inputs in a different directory. Verify 30 clicks from 2,000 impressions gives 1.5%. Repeat with the inputs missing and require a visible blocker, not a fresh task.
5. Supply only a saved install command in the workspace. Verify that reopening the agent does not execute it or implicitly grant network or package-install access.
