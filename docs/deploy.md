---
title: Deploy
description: "Deploy FastAgent on stateless Kubernetes/Cloud Run/ECS containers with PostgreSQL, scale-to-zero Fly.io/Railway hosts, or AWS Bedrock AgentCore."
status: current
---

# Deploy

[← Docs](README.md) · **English** · [简体中文](zh-CN/deploy.md) · [日本語](ja/deploy.md)

Ship the same compiled FastAgent artifact across standard container orchestrators, scale-to-zero PaaS hosts, or regulated AWS runtimes — behind the identical [Agent API](agent-api.md) and zero-leak CI gates.

## Pick your deployment track

| Track | Best for | State & filesystem |
| --- | --- | --- |
| **[Track 1: Stateless PostgreSQL containers](#track-1-stateless-postgresql-containers-kubernetes-cloud-run-ecs)** | Kubernetes, Cloud Run, AWS ECS/Fargate, multi-agent fleets | `FASTAGENT_DATABASE_URL` + `FASTAGENT_NAME`; **no `/data` volume required** when `codingTools: false` or using a [cloud sandbox](sandboxes.md) |
| **[Track 2: Scale-to-zero single-instance containers](#track-2-scale-to-zero-containers-flyio-railway-docker-compose)** | Background ops, PR review, AI SRE, self-hosted VPS | Fly.io (`suspend`), Railway (App Sleeping), Docker, or Compose (`/data` volume or PostgreSQL) woken via `POST /v1/invoke` |
| **[Track 3: Amazon Bedrock AgentCore MicroVMs](#track-3-amazon-bedrock-agentcore-microvms)** | Regulated enterprise workloads (HIPAA, SOC 2, FedRAMP, IAM SigV4) | `@fastagent-sh/fastagent/agentcore` per-session MicroVMs + PostgreSQL + `@fastagent-sh/client/agentcore` |

## Pre-deploy CI gate (`fastagent deploy check`)

Before building or pushing any image, gate CI with deterministic read-only checks:

```bash
npx @fastagent-sh/fastagent info --json
npx @fastagent-sh/fastagent build --json
npx @fastagent-sh/fastagent deploy check --json   # exits 1 if .env*, .fastagent/, or .state/ could enter Docker build context
```

---

## Track 1: Stateless PostgreSQL containers (Kubernetes / Cloud Run / ECS)

PostgreSQL can retain session state without a persistent container disk. You can omit `/data` if the agent needs no local files. With [remote sandboxes](sandboxes.md#3-cloud-microvm-sandboxes-fastagent-shfastagentsandboxes), arrange separate retention or synchronization for files you need after replacement. Verify a saved file from the next worker, not just a recovered session.

```bash
fastagent deploy init docker
fastagent deploy check
docker build --pull -t my-agent:1.0.0 .

# Run completely statelessly against PostgreSQL (zero volume mounts!)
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

## Track 2: Scale-to-zero containers (Fly.io / Railway / Docker / Compose)

`fastagent deploy init <target>` scaffolds clean, editable deployment files once (`Dockerfile`, `.dockerignore`, plus `fly.toml` or `compose.yml`) for Node 24 or Bun (auto-detected from `packageManager` and lockfiles). Generated images pre-warm the runtime at build time, so scale-to-zero containers wake in ~100 ms with under 60 MB of baseline memory and no extra tuning.

### Fly.io (`auto_stop_machines = "suspend"`)

```bash
fastagent deploy init fly
fastagent deploy check
fly launch --copy-config --ha=false --no-deploy
fly secrets set FASTAGENT_API_KEY="$(openssl rand -hex 32)" ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY"
fly deploy --ha=false
```

`fly.toml` configures **1 machine** (`--ha=false`), a `/data` volume, `GET /health` readiness checks, and `min_machines_running = 0` with `suspend`. While a turn pauses on a [HITL interrupt](human-in-the-loop.md) (`awaiting_approval` / `input_required`), the HTTP response settles and Fly suspends the machine at **$0 compute** until `messages.resolve` resumes it.

### Railway & Docker Compose

```bash
# Railway (1 replica, attach /data volume or set FASTAGENT_DATABASE_URL, enable App Sleeping)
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

Deploy compiled FastAgent artifacts into per-session **Amazon Bedrock AgentCore** MicroVMs for regulated AWS environments (HIPAA, SOC 2, FedRAMP, VPC PrivateLink, IAM SigV4) with zero AWS SDK bloat in `@fastagent-sh/fastagent` or `@fastagent-sh/client`.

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

Rotate `FASTAGENT_API_KEY` with zero downtime by setting `FASTAGENT_API_KEY=new_key,old_key`, updating callers, and removing `old_key`.

## Next steps

- Export privacy-safe OTLP traces and monitor spend in [Observability & OpenTelemetry](observability.md).
- Operate live deployments and rotate provider credentials in [Remotes & Clients](remotes.md).
- Troubleshoot `/data` mounts and container errors in [Troubleshooting](troubleshooting.md).
