---
title: CLI Reference
description: "Complete fastagent CLI reference: commands grouped by workflow, flags, exit codes, and scripting/coding-agent behavior."
status: current
---

# CLI Reference

[← Docs](README.md) · **English** · [简体中文](zh-CN/cli.md) · [日本語](ja/cli.md)

```bash
fastagent [-C <dir>] <command> [args] [options]
fastagent <command> --help     # authoritative flags and examples generated from code
```

## Commands

### Create, develop & build

| Command | What it does |
| --- | --- |
| `init [dir]` | Create a new agent, adopt an existing agent directory (default `.`), or safely resume dependency install (`--no-install` skips) |
| `dev` | Serve the agent locally with live reload (`--no-watch` disables file watching) |
| `build` | Type-check and compile the agent into `dist/` (`--no-check`, `--json`) |
| `start` | Serve the compiled `dist/` build in production posture; refuses missing or stale builds |
| `info` | Report the resolved local configuration (`--json`) or query a service with `--remote` / `--url`. Local inspection can execute project code. Check [`modelError` and `unsetSecrets`](packaging-and-ci.md#3-gate-releases-in-cicd) in the local report. |
| `models [search]` | List available `provider/modelId` specs (`-g` built-ins only; `--json`) |

### Invoke, authenticate & manage remotes

| Command | What it does |
| --- | --- |
| `invoke [message]` | Send one message (positional, `-`, or piped `stdin`), stream the answer to `stdout`, and exit (`--last`, `--session`, `--conversation`, `--url`, `--remote`, `--json`) |
| `interrupt list\|approve\|deny\|submit` | List pending HITL approvals or input requests and approve, deny, or submit JSON input (`--session`, `--data <json\|->`, `--reason`, `--wait`, `--json`) |
| `session list\|export` | List sessions or export a `SessionSnapshot` JSON fixture locally or from `--url` / `--remote` (`-o <file>`, `--json`). See [inspection limits](sessions-and-storage.md#inspecting-existing-work). |
| `login [provider]` | Sign in to a model provider locally, globally (`-g`), or on a remote deployment (`--url` / `--remote`). With `--check`, report readiness (`ready`, `not_ready`, `invalid`) |
| `logout [provider]` | Remove a stored provider credential locally, globally (`-g`), or on a remote deployment (`--url` / `--remote`) |
| `remote list\|add\|remove\|default` | Manage saved remote endpoints in `~/.config/fastagent/remotes.json` ([Remotes & clients](remotes.md)) |

### Prepare & verify deployments

| Command | What it does |
| --- | --- |
| `deploy init <target>` | Write container and platform files (`docker`, `compose`, `fly`, or `railway`; `--force`) ([Deploy](deploy.md)) |
| `deploy check` | Load the project and check for local secrets and state in the container build context (`--json`). This can execute project code. |

## Options

Global options (`-C <dir>`, `-v`/`--version`) come before the command name; command options come after. `-h`/`--help` works everywhere.

| Option | Commands | Purpose |
| --- | --- | --- |
| `-C <dir>` | before any command | Run as if started in `<dir>` (including project CLI version forwarding) |
| `--model <provider/modelId>` | `dev`, `start`, `invoke`, `info` | Model override (`--model` > `FASTAGENT_MODEL` > config) |
| `--harness <pi-durable\|dsh>` | `dev`, `start`, `invoke`, `interrupt`, `session`, `info` | Runtime harness override (`--harness` > `FASTAGENT_HARNESS` > config > `pi-durable`) |
| `--sandbox <spec>` | `dev`, `start`, `invoke`, `interrupt`, `session`, `info` | Sandbox setting across `pi-durable` and `dsh`: `off` (default), `workspace`, `read-only`, `local`, or `<provider>[:workspace\|read-only]` (e.g. `e2b`, `vercel:read-only`, resolved lazily from `@fastagent-sh/fastagent/sandboxes/<name>`; also `FASTAGENT_SANDBOX`) |
| `--layer <path>` | `dev`, `start`, `invoke`, `interrupt`, `session`, `info` | Repeatable context layer directory (`SYSTEM.md`, `AGENTS.md`, `skills/`, `.mcp.json`, optional `layer.json`) or JSON file overlaid in order after `FASTAGENT_LAYERS` (path-delimiter separated) |
| `--port <n>` | `dev`, `start` | HTTP port (`dev`: default `8787`; `start`: `--port` > `PORT` > `8787`) |
| `--protocols <list>` | `dev`, `start` | Mount stateless protocol adapters directly: `ui-stream`, `ag-ui`, `a2a`, or `all` (also `FASTAGENT_PROTOCOLS`) |
| `--bind <addr>` | `dev`, `start` | Bind IP or `localhost` (`dev`: `127.0.0.1`; `start`: `0.0.0.0`) |
| `--root <dir>` | `dev`, `start`, `invoke`, `interrupt`, `session`, `info` | Instance root override (`--root` > `FASTAGENT_ROOT` > `.fastagent/<mode>`) |
| `--name <name>` | `dev`, `start`, `invoke`, `interrupt`, `session`, `info` | Instance name override (`--name` > `FASTAGENT_NAME`) |
| `--env-file <file>` | `dev`, `start`, `invoke`, `interrupt`, `session`, `info`, `login`, `logout` | Secret/value file override (default `.env`; must exist) |
| `--session <id>` | `invoke`, `interrupt`, `remote add` | Continue an existing session id (`invoke`), filter/target interrupts (`interrupt`), or set a default session id for a saved remote (`remote add`) |
| `--last` | `invoke` | Continue the most recently updated session (mutually exclusive with `--session` and `--conversation`) |
| `--conversation <name>` | `invoke` | Reuse or create a caller-named conversation session |
| `--data <json\|->`, `--reason <text>`, `--wait <seconds>` | `interrupt` | JSON object input (or `-`/piped stdin for `submit`), optional denial reason (`deny`), and settle wait window (`approve`/`deny`/`submit`) |
| `--url <base>`, `--remote <name>`, `--key <key>` | `info`, `invoke`, `interrupt`, `session`, `login`, `logout`, `remote add` (`--key`) | Target a served deployment instead of the local directory (or save an API key / `$ENV_VAR` reference with `remote add`). Prefer `FASTAGENT_API_KEY` or `$ENV_VAR` in `remotes.json` over literal `--key` |
| `--default` | `remote add` | Make the added or updated remote the default in `remotes.json` |
| `-g, --global` | `login`, `logout`, `models` | Target global `~/.fastagent/auth.json` (`login`/`logout`) or built-in models only (`models`) |
| `--check` | `login` | Report provider/model auth readiness without signing in (exit `0` ready, `1` not_ready, `2` invalid) |
| `--method <account\|api-key>` | `login` | Select sign-in method non-interactively |
| `--timeout <seconds>` | `login` | Interactive sign-in timeout |
| `--no-input` | `dev`, `start`, `invoke`, `login`, `logout` | Never prompt; exit `2` when required input or interactive auth is missing |
| `--json` | `info`, `models`, `invoke`, `interrupt`, `session list`, `login`, `build`, `deploy check`, `remote list` | Machine-readable JSON (or NDJSON for `invoke`) on `stdout` |

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Success (including `--help`, `--version`, and `login --check` ready) |
| `1` | Runtime failure: non-`completed` message, open failure, failed deploy check, invalid config, or `login --check` `not_ready` |
| `2` | Usage or non-interactive input error: unknown command/flag, invalid or conflicting arguments, missing choice in non-interactive mode, or interactive step requiring a human terminal |

## How CLI resolution works

- **Version forwarding:** Inside an agent directory, a globally installed `fastagent` delegates automatically to that agent's installed version. Without a global install, use `npm run dev`/`build`/`start` or `npx @fastagent-sh/fastagent <command>` (never `npx fastagent`, which is another package).
- **Sharing a running `dev` server:** `fastagent invoke` can forward to the local service at the selected root. To [compare harnesses](configuration.md#harness-and-sandbox-selection), use a separate instance. `--harness` does not change a running service.
- **Explicit directory targeting:** Commands run in the current directory (or `-C <dir>`). Running inside a subdirectory of an agent refuses cleanly and names the agent root rather than guessing.

- **Inspecting work:** `session list`, `session export` and `interrupt list` can open local storage if they do not use a running service. [Check the target first](sessions-and-storage.md#inspecting-existing-work). These commands are not read-only database viewers.

## Scripting & coding-agent guarantees

Every command works reliably in CI scripts and coding-agent loops:

- **Never hangs waiting for a terminal.** Missing choices exit `2` naming the exact flag (`login --json` emits structured `need_choice` with commands).
- **Human-only steps return immediately.** OAuth browser sign-in never blocks non-interactive runs: `login --json` exits `2` with `need_user_action`, `terminal_command` for the owner, and `check_command` to verify completion.
- **Secrets stay out of conversations.** Credentials are entered in the owner's own terminal or stored in `.env` / host secret stores.
- **Predictable streams.** Results go to `stdout`; progress, session hints, warnings, and errors go to `stderr`.

## Next steps

- Save named production endpoints and authenticate remotely in [Remotes & Clients](remotes.md).
- Wire `fastagent info`, `build`, and `deploy check` into CI in [Packaging, Distribution & CI/CD](packaging-and-ci.md).
- Diagnose exit codes and setup issues in [Troubleshooting](troubleshooting.md).
