# @fastagent-sh/sandbox-opensandbox

Remote [AAIF OpenSandbox](https://github.com/alibaba/OpenSandbox) `SandboxProvider` adapter for [FastAgent](https://github.com/fastagent-sh/fastagent). Offloads built-in coding tools (`read`, `write`, `edit`, `bash`) and AAIF `Agent Skills` from `openAgent()` (`pi-durable` or `dsh`) to self-hosted OpenSandbox clusters or managed warm pools over the standard **OpenSandbox Lifecycle API** (`/v1/sandboxes`) and **Execd API** (`/command`, `/files/*`, `/directories/*`) with zero vendor SDK dependencies.

## Install

```bash
npm install @fastagent-sh/fastagent @fastagent-sh/sandbox-opensandbox
```

## Usage

```ts
import { openAgent } from "@fastagent-sh/fastagent";
import { createOpenSandboxProvider } from "@fastagent-sh/sandbox-opensandbox";
import definition from "./dist/index.js";

const agent = await openAgent(definition, {
  root: "/var/lib/fastagent/tenant-acme",
  sandbox: "workspace",
  sandboxProvider: createOpenSandboxProvider({
    lifecycleUrl: "https://sandbox.example.com/v1",
    apiKey: process.env.OPEN_SANDBOX_API_KEY,
    create: {
      image: { uri: "ubuntu:24.04" },
      resourceLimits: { cpu: "1", memory: "1Gi" },
      timeout: 3600,
    },
  }),
});
```

See [Embedding](https://github.com/fastagent-sh/fastagent/blob/main/docs/embedding.md) and [Technical architecture](https://github.com/fastagent-sh/fastagent/blob/main/docs/architecture.md).
