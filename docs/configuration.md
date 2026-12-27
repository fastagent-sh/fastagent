---
title: Configuration
description: "Reference for fastagent.config.ts options, precedence rules, environment variables, HTTP server settings, and links to models, codemode, secrets, and storage."
status: current
---

# Configuration

[← Docs](README.md) · **English** · [简体中文](zh-CN/configuration.md) · [日本語](ja/configuration.md)

> [!TIP]
> Looking for step-by-step guides? Jump to [Prompts, Rules & Skills](prompts-and-skills.md), [Tools & Codemode](tools.md), [Models & Providers](models.md), [Secrets & Context Layers](secrets.md), [Sessions & Storage](sessions-and-storage.md), or [Observability & OpenTelemetry](observability.md).

FastAgent separates **immutable agent code** committed to Git (`fastagent.config.ts`, `SYSTEM.md`, `AGENTS.md`, `skills/`, `.mcp.json`, `src/tools/`) from **runtime secrets, layers, and storage** supplied per environment.

| What you configure | Where it lives | Guide |
| --- | --- | --- |
| Standing instructions, skills, slash templates | `AGENTS.md`, `SYSTEM.md`, `skills/`, `prompts/` | [Prompts, Rules & Skills](prompts-and-skills.md) |
| Typed TypeScript tools & single-turn batching | `src/tools/` (`defineTool`), `piCodemode`, `dshPtc` | [Tools & Codemode](tools.md) |
| External MCP tool servers | `.mcp.json` / `mcp.json` or `mcpServers` | [MCP Servers](mcp.md) |
| Models, harnesses, sandboxes, custom gateways | `fastagent.config.ts` | [Models & Providers](models.md) · [Sandboxes](sandboxes.md) |
| Secrets, context overlays, storage, OTLP traces | `.env`, CLI flags, `FASTAGENT_*` / `OTEL_*`, `openAgent()` | [Secrets & Layers](secrets.md) · [Storage](sessions-and-storage.md) |

## Agent defaults (`fastagent.config.ts`)

All fields are optional; unknown keys fail startup immediately. Never hardcode secrets here—wrap secret-dependent providers or tools in [`needs()`](secrets.md).

```ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-opus-5-5",
  thinkingLevel: "high",
  harness: "pi-durable",
  sandbox: "off",
  codingTools: true,
  maxSteps: 40,
  starters: ["Summarize today's open incidents"],
});
```

| Key | Default | What it controls |
| --- | --- | --- |
| `model` | none | Default `provider/modelId` ([Models & Providers](models.md)) |
| `thinkingLevel` | harness default | Reasoning effort: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| `harness` | `"pi-durable"` | `"pi-durable"` or `"dsh"` (requires `@fastagent-sh/harness-dsh`) |
| `sandbox` | `"off"` | `"off"`, `"workspace"`, `"read-only"`, `"e2b"`, `"vercel:read-only"`, `{ provider, mode, options }`, or a `SandboxProvider` ([Sandboxes](sandboxes.md)) |
| `codingTools` | `true` | Built-in `read`, `write`, `edit`, `bash`: `true`, `false`, or a subset like `["read"]` |
| `piCodemode` | unset | Names of non-interactive authored tools exposed to Pi Durable's QuickJS `codemode` |
| `dshPtc` | unset | Names of non-interactive authored tools exposed to DSH's local TypeScript `batch` (Node.js only) |
| `maxSteps` | unlimited | Maximum model steps (tool rounds) per message turn before stopping `incomplete` |
| `starters` | none | Up to 6 example prompts (≤ 200 chars each) exposed in `info().starters` |
| `providers` | `[]` | Custom OpenAI-compatible gateways (`defineOpenAICompatibleProvider()`, optionally wrapped in `needs()`) |
| `mcpServers` | none | [MCP tool servers](mcp.md) available to the agent |

## Model selection

Precedence (highest first):

```text
--model / openAgent({ model }) > FASTAGENT_MODEL > runtime layer defaults.model > fastagent.config.ts
```

### Custom models & OpenAI-compatible gateways

Register vLLM, Ollama, LiteLLM, or private OpenAI-compatible endpoints via `defineOpenAICompatibleProvider()` in `fastagent.config.ts`. See full examples in [Models & Providers](models.md).

## Harness and sandbox selection

```text
--harness > FASTAGENT_HARNESS > harness in fastagent.config.ts > "pi-durable"
--sandbox > FASTAGENT_SANDBOX > sandbox in fastagent.config.ts > "off"
```

This precedence applies when starting a local worker. `fastagent invoke` can forward to a service already running at the selected root. `--harness` does not reconfigure it. Both adapters use the [sandbox interface](sandboxes.md). Verify the selected provider and tools on the target host.

> [!WARNING]
> Changing harnesses does not convert sessions. Reusing storage can show empty history while sharing auxiliary state. For comparisons, use a fresh root and a unique PostgreSQL instance name, for example `fastagent invoke "Say hello." --harness dsh --root .fastagent/dsh-test --name dsh-test`. See [moving an agent between hosts](packaging-and-ci.md#moving-an-agent-between-hosts).

## `codemode` tool aggregation

Use `piCodemode: ["lookup"]` with Pi Durable or `dshPtc: ["lookup"]` with DSH. These are program requirements, not deployment overrides. A conflicting harness selection is refused. See [native tool batching](tools.md#single-turn-tool-batching-codemode).

## Runtime context layers

Overlay organization, team, or workspace `instructions`, `skills`, `hideSkills`, `defaults`, and `mcpServers` onto an immutable compiled package via `--layer <path>`, `FASTAGENT_LAYERS`, or `openAgent({ layers })`. Layers merge broadest-to-narrowest. See [Secrets & Context Layers](secrets.md) for `layer.json` schema and precedence details.

## Auth and secrets

### Declare secrets in code

Wrap secret-dependent tools and custom gateways in `needs([...], (secrets) => ...)` so missing secrets fail startup immediately and credentials can rotate live via `await agent.updateSecrets(nextSecrets)`. See [Secrets & Context Layers](secrets.md).

## HTTP server & API keys

```text
port   dev: --port > 8787              start: --port > PORT > 8787
bind   dev: --bind > 127.0.0.1         start: --bind > 0.0.0.0
auth   --key > FASTAGENT_API_KEY       (comma-separated keys rotate without downtime)
```

- `fastagent dev` auto-generates a local key in `.fastagent/dev/api-key` when `FASTAGENT_API_KEY` is unset.
- `fastagent start` refuses to expose `/v1/*` without a key (serving only `GET /health`).
- Set `FASTAGENT_PROTOCOLS=all` (or `--protocols ui-stream,ag-ui,a2a`) to mount protocol routes directly on the server.

## Storage: SQLite vs PostgreSQL

- **Local SQLite (default):** Stored under `<root>/.state/` in exclusive single-writer WAL mode.
- **Shared PostgreSQL:** Set `FASTAGENT_DATABASE_URL` + `FASTAGENT_NAME` (or pass `openPostgresDatabase()` to `openAgent()`) to share a database across instances. [Retain workspace files separately](deploy.md#track-1-stateless-postgresql-containers-kubernetes-cloud-run-ecs).

See [Sessions, Memory & Storage](sessions-and-storage.md) for pooling, forking, compaction, and graceful shutdown.

## Logging & OpenTelemetry traces

`FASTAGENT_LOG_LEVEL` (`debug` | `info` | `warn` | `error`) sets log verbosity. For optional OTLP/HTTP JSON traces, set `OTEL_EXPORTER_OTLP_ENDPOINT` to the collector base URL or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` to the full traces URL. See [Observability & OpenTelemetry](observability.md).

## Next steps

- Look up every CLI flag and exit code in [CLI Reference](cli.md).
- Inspect all 4 npm packages and subpath exports in [API Reference](api-reference.md).
- Configure production deployments in [Deploy](deploy.md).
