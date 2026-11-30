# `@fastagent-sh/e2b`

E2B Firecracker MicroVM [`SandboxProvider`](../../docs/embedding.md) adapter for [FastAgent](https://github.com/fastagent-sh/fastagent).

Offload `read`, `write`, `edit`, and `bash` from either `pi-durable` or `@fastagent-sh/harness-dsh` into isolated E2B Firecracker MicroVMs without changing your agent definition or exposing host secrets.

## Install

```bash
npm install @fastagent-sh/fastagent @fastagent-sh/e2b e2b
```

Set `E2B_API_KEY` in your host environment (or pass `apiKey` explicitly).

## Usage

```ts
import { baseEnv, openAgent } from "@fastagent-sh/fastagent";
import { createE2bSandboxProvider } from "@fastagent-sh/e2b";
import agentDef from "@acme/my-agent";

const agent = await openAgent(agentDef, {
  root: "/var/lib/myapp/tenants/acme",
  secrets: { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY },
  env: baseEnv(process.env),
  sandboxProvider: createE2bSandboxProvider({
    template: "base",
    timeoutMs: 300_000,
  }),
});
```

Passing `sandboxProvider` automatically defaults `sandbox` to `"workspace"`.

## Guarantees

- **Workspace confinement:** Enforces POSIX path confinement under `workdir` (default `/home/user/workspace`) and protects `.state` and `.fastagent`.
- **Read-only mode:** Refuses all mutating filesystem operations and `bash` execution (`SandboxError("permission_denied")`) when `sandbox: "read-only"`.
- **Skill staging:** Automatically stages `extraReadableRoots` (such as `skills/`) read-only inside the microVM.
- **Zero host secret leakage:** Never forwards host `process.env`; only explicit `request.env` or `options.envs` reach the microVM.
- **Clean lifecycle:** Rolls back and kills the microVM if startup staging fails, and kills on `agent.close()` (disable with `killOnClose: false`).

## License

MIT
