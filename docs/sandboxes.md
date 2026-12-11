---
title: Sandboxes & Isolation
description: "Isolate read, write, edit, and bash across harnesses via SandboxProvider: containers, local OS sandboxes, E2B/Vercel/Modal/Cloudflare, or custom."
status: current
---

# Sandboxes & Isolation

[← Docs](README.md) · **English** · [简体中文](zh-CN/sandboxes.md) · [日本語](ja/sandboxes.md)

FastAgent decouples tool execution confinement from the agent loop through one pluggable contract: **`SandboxProvider`**. Every sandbox mode, built-in cloud adapter, and custom provider works identically across `pi-durable` and `@fastagent-sh/harness-dsh` without changing prompts, skills, or caller code.

## 1. Pick the right isolation posture

| Workload | Recommended setting | Enforcement boundary |
| --- | --- | --- |
| **Single-tenant container / isolated VM** (Docker, Fly.io, Railway, AWS AgentCore, K8s `agent-sandbox`) | `sandbox: "off"` *(default)* | Container/VM boundary; FastAgent still strips host `process.env` from child processes and protects `.state`, `.fastagent`, and `.env*`. |
| **Multi-tenant embedded SaaS copilot** (no arbitrary shell/file access) | `codingTools: false` | Removes `read`, `write`, `edit`, and `bash` completely; custom `defineTool`s enforce tenant scoping via `sessionIdOf()`. |
| **Local dev or single-host confinement** (macOS / Linux) | `sandbox: "workspace"` or `"read-only"` | Canonical `realpath` path confinement + OS kernel shell sandboxing (`sandbox-exec` Seatbelt on macOS; `bwrap` or `landlock-run` on Linux). Refuses to start if unavailable. |
| **Multi-tenant cloud coding / shell agents** (untrusted code execution) | `sandbox: "e2b"` / `"vercel"` / `"modal"` / `"opensandbox"` / `"cloudflare"` (or `:read-only`) | Ephemeral remote isolated sandboxes per instance; host secrets and `.env*` never enter the sandbox. |

Precedence (highest first):

```text
--sandbox / openAgent({ sandbox }) > FASTAGENT_SANDBOX > sandbox in fastagent.config.ts > "off"
```

## 2. Local OS kernel sandboxing (`workspace` & `read-only`)

Run confined on macOS or Linux with zero cloud accounts:

```bash
fastagent dev --sandbox workspace
fastagent invoke "Audit dependencies for CVEs" --sandbox read-only
```

- **`workspace`:** Allows reading and writing inside `workdir` while blocking symlink escapes (`..`), protecting `.state`, `.fastagent`, and `.env`, mounting `skills/` (and runtime `--layer` skill directories) read-only, and running `bash` inside macOS `sandbox-exec` or Linux `bubblewrap` (`bwrap`) / `landlock-run`.
- **`read-only`:** Allows `read` and read-only `bash` inspection while refusing `write`, `edit`, and filesystem writes.
- **Fail-closed startup:** FastAgent probes OS sandbox usability asynchronously at startup. Inside unprivileged Linux containers where `bwrap` lacks user namespaces and `landlock-run` is absent, startup fails visibly with a single-line `SandboxError` rather than running unconfined—use `sandbox: "off"` (relying on container isolation) or a cloud `SandboxProvider` instead.

## 3. Cloud MicroVM sandboxes (`@fastagent-sh/fastagent/sandboxes/*`)

All five built-in cloud sandbox adapters ship as zero-runtime-dependency subpaths on `@fastagent-sh/fastagent` with optional vendor `peerDependencies`—install **only** the SDK you use:

| Provider spec | Subpath | Optional peer package | Provider secret(s) |
| --- | --- | --- | --- |
| `"e2b"` / `"e2b:read-only"` | `@fastagent-sh/fastagent/sandboxes/e2b` | `e2b@^2.0.0` | `E2B_API_KEY` |
| `"vercel"` / `"vercel:read-only"` | `@fastagent-sh/fastagent/sandboxes/vercel` | `@vercel/sandbox@^5.0.0` | `VERCEL_OIDC_TOKEN` *(or `VERCEL_TOKEN` + `VERCEL_TEAM_ID` + `VERCEL_PROJECT_ID`)* |
| `"modal"` / `"modal:read-only"` | `@fastagent-sh/fastagent/sandboxes/modal` | `modal@^0.12.0` | `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET` *(optional `MODAL_ENVIRONMENT`)* |
| `"opensandbox"` / `"opensandbox:read-only"` | `@fastagent-sh/fastagent/sandboxes/opensandbox` | `@alibaba-group/opensandbox@^1.3.0` | `OPEN_SANDBOX_API_KEY`, `OPEN_SANDBOX_DOMAIN` |
| `"cloudflare"` / `"cloudflare:read-only"` | `@fastagent-sh/fastagent/sandboxes/cloudflare` | `@cloudflare/sandbox@^1.0.0` *(Worker side only)* | `CLOUDFLARE_SANDBOX_URL`, `CLOUDFLARE_SANDBOX_TOKEN` |

### Declarative config or CLI

```bash
npm install e2b
# Set E2B_API_KEY in .env, then run:
fastagent dev --sandbox e2b
fastagent invoke "Run the test suite and summarize failures" --sandbox e2b:read-only
```

Or in `fastagent.config.ts`:

```ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-opus-5-5",
  sandbox: {
    provider: "e2b",
    mode: "workspace", // or "read-only"
    options: {
      template: "base",
      timeoutMs: 300_000,
    },
  },
});
```

### Programmatic embedding (`openAgent`)

```ts
import { baseEnv, openAgent } from "@fastagent-sh/fastagent";
import { createE2bSandboxProvider } from "@fastagent-sh/fastagent/sandboxes/e2b";
import coder from "@acme/coding-agent";

const agent = await openAgent(coder, {
  name: "tenant-acme",
  database: sharedPg, // shared database + remote sandbox needs no local `root` directory
  secrets: {
    ANTHROPIC_API_KEY: vault.read("anthropic"),
  },
  env: baseEnv(process.env),
  sandbox: createE2bSandboxProvider({
    apiKey: vault.read("e2b-platform-key"), // or pass E2B_API_KEY per-tenant in `secrets`
    template: "base",
    timeoutMs: 300_000,
  }),
});
```

### Cloudflare Sandbox 1.0 Worker gateway

Connect a Node/Bun FastAgent host to Cloudflare Sandbox containers via an authenticated Cloudflare Worker gateway (zero `@cloudflare/sandbox` dependency needed on the Node/Bun host):

```ts
// Cloudflare Worker entrypoint (installs @cloudflare/sandbox)
import { cloudflareSandboxWorkerHandler } from "@fastagent-sh/fastagent/sandboxes/cloudflare";

export default {
  fetch: (request: Request, env: Env) =>
    cloudflareSandboxWorkerHandler({
      apiKey: env.SANDBOX_GATEWAY_TOKEN,
      getSandbox: ({ sessionId }) => {
        const id = env.SANDBOX_DO.idFromName(sessionId);
        return { id: sessionId, container: env.SANDBOX_DO.get(id) };
      },
    })(request),
};
```

Set `CLOUDFLARE_SANDBOX_URL` and `CLOUDFLARE_SANDBOX_TOKEN` in `.env` or `openAgent({ secrets })` and pass `sandbox: "cloudflare"` (when co-located inside a Worker, pass `createContainer` directly to `createCloudflareSandboxProvider` for zero HTTP hops).

## 4. Runtime vs. sandbox secret isolation

Every remote `SandboxProvider` enforces three multi-tenant secret boundaries:
1. **Zero `.env*` or state staging:** Workspace staging (`syncWorkspace: true`, default) copies workspace files into the remote sandbox while unconditionally excluding `.env`, `.env.*` (except `.env.example`), `.fastagent/`, `.state/`, `.git/`, and `node_modules/`.
2. **Runtime keys never enter sandbox commands:** Provider credentials (`E2B_API_KEY`, `VERCEL_OIDC_TOKEN`, `MODAL_TOKEN_SECRET`, `CLOUDFLARE_SANDBOX_TOKEN`, model API keys, `FASTAGENT_DATABASE_URL`) authenticate only host-side SDK calls and are **never** injected into remote `bash` `exec` environments.
3. **Explicit multi-tenant credentials (no host fallback):** Under `openAgent()` and CLI commands, cloud providers read credentials strictly from explicit provider `options` (shared platform key) or `openAgent({ secrets })` / `.env` (tenant BYOK). If neither is supplied, `openAgent()` refuses to start with `SandboxError("unavailable")` instead of silently reading host `process.env` or `~/.modal.toml` across tenants.

## 5. Durable workspace persistence hooks (`hydrate` & `flush`)

When pairing ephemeral containers or local scratch directories with object storage (S3 / R2 / GCS), pass `workspace` hooks to `openAgent()`:

```ts
const agent = await openAgent(coder, {
  root: "/tmp/workspaces/tenant-acme",
  name: "tenant-acme",
  database: sharedPg,
  secrets: { ANTHROPIC_API_KEY: key },
  workspace: {
    async hydrate({ name, workdir }) {
      await s3SyncDown(`s3://agent-workspaces/${name}/`, workdir);
    },
    async flush({ name, workdir }) {
      await s3SyncUp(workdir, `s3://agent-workspaces/${name}/`);
    },
  },
});
```

- `hydrate` runs once **after** acquiring the single-writer storage lock/lease and before resuming turns.
- `flush` runs after active turns settle to idle and once more during clean `agent.close()` before releasing ownership.
- **Stale-writer protection:** If a stalled process loses its single-writer lease, `flush` is automatically skipped so an old container can never overwrite a newer instance's workspace files.

## 6. Build a custom `SandboxProvider`

Wrap an internal Kubernetes pool, Daytona, or Firecracker fleet using `@fastagent-sh/fastagent/harness`:

```ts
import {
  type SandboxProvider,
  collectStageableFiles,
  createRemotePathRouter,
  formatPosixCommand,
} from "@fastagent-sh/fastagent/harness";

export const customPoolProvider: SandboxProvider = {
  name: "acme-pool",
  secretNames: ["ACME_POOL_TOKEN"],
  async open(ctx) {
    const remoteWorkdir = "/workspace";
    const router = createRemotePathRouter({
      hostWorkdir: ctx.workdir,
      remoteWorkdir,
      mode: ctx.mode,
      ...(ctx.protectedPaths === undefined ? {} : { hostProtectedPaths: ctx.protectedPaths }),
    });
    const files = await collectStageableFiles(ctx.workdir, remoteWorkdir);
    // Provision VM using ctx.secrets?.ACME_POOL_TOKEN, stage `files`, and return a `SandboxSession`
    // delegating path checks to `router` and formatting shell argv via `formatPosixCommand(...)`.
    return session;
  },
};
```

## Next steps

- Keep tool and provider credentials isolated with `needs()` in [Secrets & Context Layers](secrets.md).
- Compare per-second cloud sandbox TCO against whole-agent MicroVMs in [Benchmarks & Cost Model](benchmarks.md).
- Diagnose local `bwrap` / `sandbox-exec` and cloud credential errors in [Troubleshooting](troubleshooting.md).
