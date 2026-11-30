# `@fastagent-sh/vercel-sandbox`

Vercel Sandbox Linux MicroVM [`SandboxProvider`](../../docs/embedding.md) adapter for [FastAgent](https://github.com/fastagent-sh/fastagent).

Offload `read`, `write`, `edit`, and `bash` from either `pi-durable` or `@fastagent-sh/harness-dsh` into isolated Vercel Sandbox Linux MicroVMs without changing your agent definition or exposing host secrets.

## Install

```bash
npm install @fastagent-sh/fastagent @fastagent-sh/vercel-sandbox @vercel/sandbox
```

Authenticate your environment via Vercel OIDC (e.g. `vercel link && vercel env pull` locally, or automatic on Vercel).

## Usage

```ts
import { baseEnv, openAgent } from "@fastagent-sh/fastagent";
import { createVercelSandboxProvider } from "@fastagent-sh/vercel-sandbox";
import agentDef from "@acme/my-agent";

const agent = await openAgent(agentDef, {
  root: "/var/lib/myapp/tenants/acme",
  secrets: { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY },
  env: baseEnv(process.env),
  sandboxProvider: createVercelSandboxProvider({
    createParams: {
      timeout: 300_000,
      networkPolicy: "default",
    },
  }),
});
```

Passing `sandboxProvider` automatically defaults `sandbox` to `"workspace"`.

## Guarantees

- **Workspace confinement:** Enforces POSIX path confinement under `workdir` (defaults to `sandbox.cwd` / `/vercel/sandbox`) and protects `.state` and `.fastagent`.
- **Read-only mode:** Refuses all mutating filesystem operations and `bash` execution (`SandboxError("permission_denied")`) when `sandbox: "read-only"`.
- **Skill staging:** Automatically stages `extraReadableRoots` (such as `skills/`) read-only inside the microVM.
- **Zero host secret leakage:** Never forwards host `process.env`; only explicit `request.env` or `createParams.env` reach the microVM.
- **Clean lifecycle:** Rolls back and stops the microVM if startup staging fails, and stops on `agent.close()` (disable with `stopOnClose: false`).

## License

MIT
