# `@fastagent-sh/sandboxes`

Official commercial cloud [`SandboxProvider`](../../docs/embedding.md) adapters for [FastAgent](https://github.com/fastagent-sh/fastagent), delivered as zero-runtime-dependency subpath exports.

Offload `read`, `write`, `edit`, and `bash` from either `pi-durable` or `@fastagent-sh/harness-dsh` into isolated cloud microVMs without changing your agent definition or exposing host secrets.

## Install

Install `@fastagent-sh/sandboxes` alongside **only** the vendor SDK you use:

```bash
# E2B Firecracker MicroVMs
npm install @fastagent-sh/fastagent @fastagent-sh/sandboxes e2b

# Vercel Sandbox Linux MicroVMs
npm install @fastagent-sh/fastagent @fastagent-sh/sandboxes @vercel/sandbox
```

## Subpath exports

| Subpath | Vendor peer dependency | Factory |
| --- | --- | --- |
| `@fastagent-sh/sandboxes/e2b` | `e2b@^2.0.0` | `createE2bSandboxProvider` |
| `@fastagent-sh/sandboxes/vercel` | `@vercel/sandbox@^5.0.0` | `createVercelSandboxProvider` |

## Usage

### E2B (`@fastagent-sh/sandboxes/e2b`)

```ts
import { baseEnv, openAgent } from "@fastagent-sh/fastagent";
import { createE2bSandboxProvider } from "@fastagent-sh/sandboxes/e2b";
import agentDef from "@acme/my-agent";

const agent = await openAgent(agentDef, {
  root: "/var/lib/myapp/tenants/acme",
  secrets: {
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    E2B_API_KEY: process.env.E2B_API_KEY,
  },
  env: baseEnv(process.env),
  sandbox: createE2bSandboxProvider({
    template: "base",
    timeoutMs: 300_000,
  }),
});
```

### Vercel Sandbox (`@fastagent-sh/sandboxes/vercel`)

```ts
import { baseEnv, openAgent } from "@fastagent-sh/fastagent";
import { createVercelSandboxProvider } from "@fastagent-sh/sandboxes/vercel";
import agentDef from "@acme/my-agent";

const agent = await openAgent(agentDef, {
  root: "/var/lib/myapp/tenants/acme",
  secrets: {
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    VERCEL_OIDC_TOKEN: process.env.VERCEL_OIDC_TOKEN,
  },
  env: baseEnv(process.env),
  sandbox: createVercelSandboxProvider({
    createParams: { timeout: 300_000, networkPolicy: "default" },
  }),
});
```

Passing a `SandboxProvider` instance (or declarative `sandbox: "e2b"` / `"vercel:read-only"` / `{ provider: "e2b", mode: "read-only", options: { ... } }`) automatically defaults the mode to `"workspace"` unless `"read-only"` is specified, and scopes declared provider credentials (`E2B_API_KEY`, `VERCEL_OIDC_TOKEN`, etc.) from `openAgent({ secrets })` without exposing unrelated agent secrets to the microVM.

## Guarantees

- **Workspace confinement:** Enforces POSIX path confinement under the remote workspace and protects `.state`, `.fastagent`, and any custom `protectedPaths`.
- **Read-only mode:** Refuses all mutating filesystem operations and `bash` execution (`SandboxError("permission_denied")`) when `sandbox: "read-only"`.
- **Skill staging:** Automatically stages `extraReadableRoots` (such as `skills/`) read-only inside the microVM without following host symlinks.
- **Zero host secret leakage:** Never forwards host `process.env`; only explicit `request.env` or provider env options reach the microVM.
- **Clean lifecycle:** Rolls back (`kill()` / `stop()`) if startup staging fails, and cleans up on `agent.close()`.

## License

MIT
