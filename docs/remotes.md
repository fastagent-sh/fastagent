---
title: Remotes & Clients
description: "Manage named HTTP deployments in remotes.json, operate and authenticate remotely via CLI, and connect over HTTP or AWS SigV4 with @fastagent-sh/client."
status: current
---

# Remotes & Clients

[← Docs](README.md) · **English** · [简体中文](zh-CN/remotes.md) · [日本語](ja/remotes.md)

Operate live FastAgent deployments from your terminal through `~/.config/fastagent/remotes.json`, and call them from any Node, Bun, Deno, web API route, or Edge Worker using `@fastagent-sh/client` (zero Node.js dependencies).

## 1. Save named deployments (`fastagent remote`)

`fastagent remote` manages endpoints in `~/.config/fastagent/remotes.json` (override via `FASTAGENT_REMOTES_PATH` or `$XDG_CONFIG_HOME/fastagent/remotes.json`):

```bash
# Prefer $ENV_VAR references so literal keys never touch disk
fastagent remote add prod https://agent.example.com --key '$PROD_AGENT_KEY' --default

fastagent remote list
fastagent remote list --json
fastagent remote default prod
fastagent remote remove prod
```

## 2. Inspect, invoke & resolve interrupts remotely

Every operational CLI command accepts `--remote <name>` or `--url <url>` (`FASTAGENT_API_KEY` or `--key`):

```bash
# Inspect remote AgentInfo (models, tools, commands, sanitized layers)
fastagent info --remote prod
fastagent info --remote prod --json

# Send a message or reuse a caller-named conversation
fastagent invoke --remote prod --conversation daily-brief "/daily-brief"

# List and resolve paused HITL approvals or input requests
fastagent interrupt list --remote prod
fastagent interrupt approve int_01J... --session ses_... --remote prod

# List sessions or export a SessionSnapshot JSON fixture
fastagent session list --remote prod
fastagent session export ses_... --remote prod -o snapshot.json
```

Treat exports as sensitive. Review the [inspection and export limits](sessions-and-storage.md#inspecting-existing-work) before sharing a snapshot.

### Remote model-provider authentication

Sign a deployed instance into OAuth or API-key model providers without baking provider tokens into container images (persisted in `credentials.sqlite` or PostgreSQL `fastagent_credentials`, encrypted with `AES-256-GCM` when `FASTAGENT_CREDENTIALS_KEY` is set):

```bash
fastagent login openai-codex --remote prod
fastagent login openai/gpt-5.5 --check --remote prod --json   # exit 0 ready, 1 not_ready, 2 invalid
fastagent logout openai-codex --remote prod
```

Keep the two authentication planes distinct:
- **`FASTAGENT_API_KEY`** authenticates **callers to your FastAgent instance**.
- **`fastagent login --remote`** authenticates **your FastAgent instance to an upstream model provider**.

## 3. Connect from code (`@fastagent-sh/client`)

Install **only `@fastagent-sh/client`** on remote callers (depends solely on `effect`; zero Node.js or cloud-vendor SDKs):

```ts
import { connectAgent } from "@fastagent-sh/client";
import { connectAuth } from "@fastagent-sh/client/auth";

const agent = connectAgent("https://agent.example.com", {
  apiKey: process.env.PROD_AGENT_KEY!,
});

const msg = await agent.invoke(
  { conversation: "customer:42", content: "Check my latest invoice" },
  { wait: 120 },
);

const auth = connectAuth("https://agent.example.com", {
  apiKey: process.env.PROD_AGENT_KEY!,
});
const providers = await auth.providers();
```

- **Frontend & multi-agent protocol adapters:** Expose `agent` to `@ai-sdk/react` `useChat()`, `AG-UI 1.0`, or `A2A 1.0` via `@fastagent-sh/client/{ui-stream,ag-ui,a2a}` ([Frontend & multi-agent protocols](protocols.md)).
- **AWS Bedrock AgentCore (IAM SigV4):** Call per-session AgentCore MicroVMs via `connectAgentCore` and `connectAgentCoreAuth` from `@fastagent-sh/client/agentcore` ([Deploy — Track 3](deploy.md#track-3-amazon-bedrock-agentcore-microvms)).

## Next steps

- Review every HTTP route, streaming frame, and auth endpoint in [Agent API](agent-api.md).
- Deploy stateless containers, Fly.io / Railway, or AWS AgentCore in [Deploy](deploy.md).
- Look up `unauthorized` vs. `auth_required` fixes in [Error Codes](errors.md) and [Troubleshooting](troubleshooting.md).
