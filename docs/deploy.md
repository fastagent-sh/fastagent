---
title: Deploy
description: "Deploy FastAgent on stateless Kubernetes/Cloud Run/ECS containers with PostgreSQL, scale-to-zero Fly.io/Railway hosts, or AWS Bedrock AgentCore."
status: current
---

# Deploy

[← Docs](README.md) · **English** · [简体中文](zh-CN/deploy.md) · [日本語](ja/deploy.md)

Deploy a compiled agent with its harness and [Agent API](agent-api.md). Choose where session state and workspace files will live before starting a worker.

## Pick your deployment track

| Track | Best for | State & filesystem |
| --- | --- | --- |
| **[Track 1: Stateless PostgreSQL containers](#track-1-stateless-postgresql-containers-kubernetes-cloud-run-ecs)** | Kubernetes, Cloud Run, AWS ECS/Fargate, multi-agent fleets | `FASTAGENT_DATABASE_URL` + `FASTAGENT_NAME`; omit `/data` only with no required local files and either `codingTools: false` or a [remote sandbox](sandboxes.md) |
| **[Track 2: Scale-to-zero single-instance containers](#track-2-scale-to-zero-containers-flyio-railway-docker-compose)** | Background ops, PR review, AI SRE, self-hosted VPS | Fly.io (`suspend`), Railway (App Sleeping), Docker or Compose. Automatic wake-up requires host support. |
| **[Track 3: Amazon Bedrock AgentCore MicroVMs](#track-3-amazon-bedrock-agentcore-microvms)** | Regulated enterprise workloads (HIPAA, SOC 2, FedRAMP, IAM SigV4) | `@fastagent-sh/fastagent/agentcore` per-session MicroVMs + PostgreSQL + `@fastagent-sh/client/agentcore` |

## Pre-deploy CI gate (`fastagent deploy check`)

Run these commands on trusted projects in isolated CI with minimal permissions. They can execute project code. [Check the local `info` report](packaging-and-ci.md#3-gate-releases-in-cicd), including `modelError` and `unsetSecrets`, even on exit `0`. Test the installed program separately on the target.

```bash
npx @fastagent-sh/fastagent info --json
npx @fastagent-sh/fastagent build --json
npx @fastagent-sh/fastagent deploy check --json   # check project and container build context
```

---

## Track 1: Stateless PostgreSQL containers (Kubernetes, Cloud Run, ECS)

PostgreSQL retains session state, not workspace files. For this example, set `codingTools: false` in `fastagent.config.ts` or configure a [remote sandbox](sandboxes.md#3-cloud-microvm-sandboxes-fastagent-shfastagentsandboxes) before building. Persist required application and sandbox files separately. Verify a saved file from the next worker, not just a recovered session.

```bash
fastagent deploy init docker
fastagent deploy check
docker build --pull -t my-agent:1.0.0 .

# No /data mount: local coding tools must be disabled and no local files need to survive.
docker run -d --name my-agent \
  -e FASTAGENT_DATABASE_URL="postgres://user:pass@pg.internal:5432/agents?sslmode=require" \
  -e FASTAGENT_NAME="billing-agent-prod" \
  -e FASTAGENT_API_KEY="$FASTAGENT_API_KEY" \
  -e ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY" \
  -p 8787:8787 \
  my-agent:1.0.0
```

- **Rolling deploys:** Keep the same harness and instance name. The new worker can wait for the current writer to release its lease. Complete the handoff before allowing conflicting writes. See [moving an agent between hosts](packaging-and-ci.md#moving-an-agent-between-hosts).
- **Local workspace tools need `/data`:** If local `codingTools` (`read`/`write`/`edit`/`bash` with `sandbox: "off" | "workspace" | "read-only"`) are enabled, mount a persistent volume at `/data` even when `FASTAGENT_DATABASE_URL` is set so workspace files persist.

---

## Track 2: Scale-to-zero containers (Fly.io, Railway, Docker, Compose)

`fastagent deploy init <target>` scaffolds clean, editable deployment files once (`Dockerfile`, `.dockerignore`, plus `fly.toml` or `compose.yml`) for Node 24 or Bun (auto-detected from `packageManager` and lockfiles). Measure wake-up time and memory on your host. The [local benchmarks](benchmarks.md#reference-environment) do not include platform scheduling or machine startup.

### Fly.io (`auto_stop_machines = "suspend"`)

```bash
fastagent deploy init fly
fastagent deploy check
fly launch --copy-config --ha=false --no-deploy
fly secrets set FASTAGENT_API_KEY="$(openssl rand -hex 32)" ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY"
fly deploy --ha=false
```

The generated `fly.toml` uses a `/data` volume, `GET /health`, `min_machines_running = 0` and `suspend`. When an [approval or input request](human-in-the-loop.md) ends the HTTP response, the machine can become idle. Fly controls suspension, wake-up and billing. Test `messages.resolve` after the machine wakes.

### Railway & Docker Compose

```bash
# Railway: attach /data unless you meet the PostgreSQL conditions in Track 1.
fastagent deploy init railway

# Single-server VPS with persistent /data volume
fastagent deploy init compose
docker compose up -d --build
```

### Waking scale-to-zero services from webhooks & cron

Drive scheduled or webhook triggers with a single `POST /v1/invoke` request carrying `Idempotency-Key` and `wait` (up to `600` seconds) or `"stream": true`:

```bash
curl -s https://my-agent.fly.dev/v1/invoke \
  -H "Authorization: Bearer $FASTAGENT_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: triage-$(date +%F-%H)" \
  -d '{"conversation": "ops-triage", "content": "/triage", "whenBusy": "steer", "wait": 300}'
```

---

## Track 3: Amazon Bedrock AgentCore MicroVMs

Use `@fastagent-sh/fastagent/agentcore` and `@fastagent-sh/client/agentcore` for per-session Amazon Bedrock AgentCore MicroVMs and IAM SigV4 authentication.

### 1. MicroVM server entrypoint (`@fastagent-sh/fastagent/agentcore`)

AgentCore routes each `runtimeSessionId` to a dedicated isolated MicroVM on port `8080` (`GET /ping` returning `Healthy` / `HealthyBusy` from `agent.busy()`, and `POST /invocations`). Back sessions with Amazon Aurora / RDS PostgreSQL so state survives MicroVM recycling:

```ts
// server.ts (inside your AgentCore container image)
import { openPostgresDatabase } from "@fastagent-sh/fastagent";
import { serveAgentCore } from "@fastagent-sh/fastagent/agentcore";
import agentDefinition from "./dist/index.js";

const db = openPostgresDatabase({ url: process.env.DATABASE_URL! }, { max: 5 });

await serveAgentCore(agentDefinition, {
  database: db,
  // Optional async secret loader (e.g. AWS Secrets Manager / SSM Parameter Store)
  values: async () => ({
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY!,
  }),
});
```

*(Need a custom HTTP server wrapper? Use `agentCoreHandler(definition, options)` to get `{ fetch, close }` directly.)*

### 2. IAM SigV4 caller (`@fastagent-sh/client/agentcore`)

Callers install `@fastagent-sh/client` plus optional peer `@aws-sdk/client-bedrock-agentcore` and get a standard `RemoteAgent` implementing the full Agent API (streaming, `invoke`, HITL `messages.resolve`, and remote provider OAuth via `connectAgentCoreAuth`):

```bash
npm install @fastagent-sh/client @aws-sdk/client-bedrock-agentcore
```

```ts
import { connectAgentCore, connectAgentCoreAuth } from "@fastagent-sh/client/agentcore";

const connection = {
  runtimeArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/my-agent-rt",
  // 33–256 alphanumeric / '-' / '_' chars; each sessionId maps to its own isolated MicroVM & instance
  sessionId: "tenant-acme-workspace-prod-session-0001",
  qualifier: "prod", // optional; defaults to DEFAULT
};

const agent = connectAgentCore(connection);
const reply = await agent.invoke({ content: "Run compliance check" }, { wait: 120 });

// Optional: manage provider credentials inside that AgentCore instance
const auth = connectAgentCoreAuth(connection);
const providers = await auth.providers();
```

---

## Operate & rotate credentials on live deployments

```bash
fastagent remote add prod https://my-agent.example.com --key '$PROD_AGENT_KEY' --default
fastagent info --remote prod
fastagent invoke --remote prod "status check"
fastagent login openai-codex --remote prod
```

To rotate `FASTAGENT_API_KEY`, deploy with `FASTAGENT_API_KEY=new_key,old_key`, switch callers to the new key, verify access and then remove the old key.

## Next steps

- Export privacy-safe OTLP traces and monitor spend in [Observability & OpenTelemetry](observability.md).
- Operate live deployments and rotate provider credentials in [Remotes & Clients](remotes.md).
- Troubleshoot `/data` mounts and container errors in [Troubleshooting](troubleshooting.md).
