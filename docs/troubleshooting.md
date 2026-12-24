---
title: Troubleshooting
description: "Quick fixes for FastAgent setup, pnpm builds, local OS & cloud sandboxes, HITL exit codes, MCP negotiation, remote auth, and container deployments."
status: current
---

# Troubleshooting

[← Docs](README.md) · **English** · [简体中文](zh-CN/troubleshooting.md) · [日本語](ja/troubleshooting.md)

Look up the exact symptom or error message below. When filing an issue, include `npx @fastagent-sh/fastagent info --json`.

## Setup & package managers

### `missing model`

**Why:** No default model is configured and no interactive terminal is attached.
**Fix:** Run `fastagent models [search]` and pass `--model provider/modelId`, set `FASTAGENT_MODEL`, or set `model` in `fastagent.config.ts`.

### `auth: (none found)`

**Why:** The selected model provider has no local or environment credential.
**Fix:** Run `fastagent login` in the agent directory, or add the provider's API key (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, …) to `.env`.

### `pnpm` warns `Packages awaiting approval: protobufjs`

**Why:** `pnpm` v10–12 blocks transitive postinstall scripts by default; `fastagent init` passes `--config.strict-dep-builds=false` automatically so fresh scaffolds succeed (`protobufjs` runs pure JS without its optional postinstall).
**Fix:** Safe to ignore, or run `pnpm approve-builds` if you want to silence the notice in your workspace.

### A tool in `src/tools/` fails to load

**Fix:**
- Ensure `package.json` sets `"type": "module"`.
- Keep only `defineTool(...)` modules (default-exported) directly inside `src/tools/`; move shared helpers to `lib/`.
- Use `.ts` extensions on relative imports (`../../lib/helper.ts`) and `import type` for types.

## Local development & HITL pauses

### `fastagent invoke` exits with code `2` and prints `next: fastagent interrupt ...`

**Why:** A tool triggered [`requiresApproval` or `api.requestInput()`](human-in-the-loop.md). By design, `invoke` never hangs waiting on a terminal—locally, via `dev`, or over `--remote` / `--url`.
**Fix:** Run the printed `fastagent interrupt approve|deny|submit ...` command (or inspect `fastagent interrupt list`).

### `the storage ... is held by another process`

**Why:** Single-writer safety allows only one process to hold an instance's SQLite lock or PostgreSQL lease at a time.
**Fix:** Stop the other `start` / standalone process—or leave `fastagent dev` running so local `fastagent invoke` forwards through it automatically.

## Sandboxes & MCP servers

### Local OS sandbox refuses to start

**Why:** When `sandbox: "workspace"` or `"read-only"` is active with `bash`, FastAgent fails closed if the host OS cannot enforce kernel confinement (for example inside an unprivileged Linux container lacking user namespaces for `bwrap` and without `landlock-run`, or on Windows).
**Fix:** Inside containers, rely on container isolation (`--sandbox off`, the default) or offload to a [cloud `SandboxProvider`](sandboxes.md) (`--sandbox e2b`, `--sandbox vercel`); on Linux hosts, install `bubblewrap` (`bwrap`).

### Cloud `SandboxProvider` fails with `requires <SECRET_NAME>`

**Why:** Under `openAgent()` and CLI runs, cloud sandboxes (`e2b`, `vercel`, `modal`, `opensandbox`, `cloudflare`) refuse to start instead of silently reading host `process.env` or `~/.modal.toml` credentials across tenants.
**Fix:** Pass the credential explicitly in `.env` (CLI), `openAgent({ secrets })` (per-tenant BYOK), or provider `options` (shared platform key). On single-tenant Vercel hosts using OIDC (`VERCEL_OIDC_TOKEN`), pass `secrets: process.env` explicitly if desired.

### `MCP protocol version mismatch between client and server`

**Why:** The MCP server failed protocol negotiation (for example a legacy HTTP+SSE-only endpoint, a server incompatible with a pinned `protocol: "2026-07-28"`, or a server that closed during the `server/discover` probe).
**Fix:** Remove `protocol: "2026-07-28"` to let FastAgent auto-negotiate with legacy `initialize` servers, or upgrade the server to Streamable HTTP / stdio (`@modelcontextprotocol/server@^2.4.0`).

## Remote auth & deployments

### `unauthorized` vs `auth_required`

- **`unauthorized` (HTTP 401):** Missing/invalid **server** `FASTAGENT_API_KEY` (`--key` / `remotes.json`)—or `verifyApproval` rejected an unauthorized HITL `responder`.
- **`auth_required` (in `message.error`):** The FastAgent server accepted your request, but its **upstream model provider** has no valid credential. Set the provider key on the host or run `fastagent login <provider> --remote <name>`.

### `persistent storage is not mounted at /data`

**Why:** Deployed containers (`FASTAGENT_DEPLOYED=1`) require `/data` whenever SQLite is used **or** local workspace `codingTools` are enabled (`sandbox: "off" | "workspace" | "read-only"`).
**Fix:**
- Either attach a persistent volume at `/data` (`-v my-agent-data:/data`), **or**
- For **stateless PostgreSQL containers** (Kubernetes / Cloud Run / ECS with zero volumes), set `FASTAGENT_DATABASE_URL` + `FASTAGENT_NAME` **and** either set `codingTools: false` or configure a remote cloud `sandbox` (`FASTAGENT_SANDBOX=e2b` / `vercel` / `modal` / `opensandbox` / `cloudflare`) ([Deploy — Track 1](deploy.md#track-1-stateless-postgresql-containers-kubernetes-cloud-run-ecs)).

## Next steps

- Look up every structured `AgentError` & `SandboxError` code in [Error Codes](errors.md).
- Check service health, logs and optional traces in [Observability & OpenTelemetry](observability.md).
- Review secret isolation and live rotation in [Secrets & Context Layers](secrets.md).
