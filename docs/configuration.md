---
title: Configuration
description: "Configure fastagent.config.ts, models, custom OpenAI-compatible gateways, codemode tool aggregation, runtime context layers (layer.json), secrets (needs & updateSecrets), SQLite/PostgreSQL, and OTLP traces."
status: current
---

# Configuration

> [!TIP]
> Looking for a focused guide on one topic? Jump directly to [Models & Providers](models.md), [Tools & Codemode](tools.md), [Secrets & Context Layers](secrets.md), [Sessions & Storage](sessions-and-storage.md), or [Observability & OpenTelemetry](observability.md).

FastAgent separates **immutable agent code** committed to Git (`fastagent.config.ts`, `SYSTEM.md`, `AGENTS.md`, `skills/`, `.mcp.json`, `src/tools/`) from **per-environment secrets, layers, and storage** supplied at runtime.

| What you configure | Where it lives |
| --- | --- |
| Standing instructions, skills, slash templates | `AGENTS.md`, `SYSTEM.md`, `skills/`, `prompts/` |
| Portable TypeScript tools | `src/tools/` (`defineTool`, `needs()`) |
| MCP tool servers | `.mcp.json` / `mcp.json` or `fastagent.config.ts` (`mcpServers`) |
| Default model, harness, sandbox, `codingTools`, `codemode`, custom providers | `fastagent.config.ts` |
| Runtime Workspace/Team overlays | `--layer` / `FASTAGENT_LAYERS` (`layer.json` / dir) or `openAgent({ layers })` |
| Secrets, storage, HTTP API keys, OTLP traces | `.env`, CLI flags, `FASTAGENT_*` / `OTEL_*` env vars, or `openAgent()` options |

## Agent defaults (`fastagent.config.ts`)

All fields are optional; unknown keys fail startup immediately. Never hardcode secrets here—wrap secret-dependent providers or tools in [`needs()`](#declare-secrets-in-code).

```ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-sonnet-4-6",
  thinkingLevel: "high",
  harness: "pi-durable",
  sandbox: "off",
  codingTools: true,
  codemode: false,
  maxSteps: 40,
  starters: ["Summarize today's open incidents"],
});
```

| Key | Default | What it controls |
| --- | --- | --- |
| `model` | none | Default `provider/modelId` ([Model selection](#model-selection)) |
| `thinkingLevel` | harness default | Reasoning effort: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| `harness` | `"pi-durable"` | `"pi-durable"` or `"dsh"` (requires `@fastagent-sh/harness-dsh`) |
| `sandbox` | `"off"` | `"off"`, `"workspace"`, `"read-only"`, `"e2b"`, `"vercel:read-only"`, `{ provider, mode, options }`, or a `SandboxProvider` ([Sandboxes & isolation](sandboxes.md)) |
| `codingTools` | `true` | Built-in `read` (auto-resizes/converts images including BMP via `pi-images` on `pi-durable`), `write`, `edit`, `bash`: `true`, `false`, or a subset like `["read"]` |
| `codemode` | `false` | QuickJS-WASM tool batching (`true`, `false`, or `CodemodeOptions`; see [`codemode` tool aggregation](#codemode-tool-aggregation)) |
| `maxSteps` | unlimited | Maximum model steps (tool rounds) per message turn before stopping `incomplete` |
| `starters` | none | Up to 6 example prompts (≤ 200 chars each) exposed in `info().starters` |
| `providers` | `[]` | Custom model gateways (`defineOpenAICompatibleProvider(...)`, optionally wrapped in `needs()`) |
| `mcpServers` | none | [MCP tool servers](mcp.md) available to the agent |

## Model selection

Precedence (highest first):

```text
--model / openAgent({ model }) > FASTAGENT_MODEL > runtime layers defaults.model > model in fastagent.config.ts
```

Run `fastagent models [search]` to list available `provider/modelId` specs.

### Custom models & OpenAI-compatible gateways

Connect vLLM, Ollama, LiteLLM, or internal OpenAI-compatible gateways with `defineOpenAICompatibleProvider` from `@fastagent-sh/fastagent` (zero `@earendil-works/pi-ai` direct dependency needed):

```ts
import { defineAgent, defineOpenAICompatibleProvider, needs } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "vllm/deepseek-v3",
  providers: [
    needs(["VLLM_API_KEY"], ({ VLLM_API_KEY }) =>
      defineOpenAICompatibleProvider({
        id: "vllm",
        name: "Internal vLLM",
        baseUrl: "https://vllm.internal.example.com/v1",
        apiKey: VLLM_API_KEY, // omit `apiKey` and `needs()` for unauthenticated local Ollama/vLLM
        models: [
          {
            id: "deepseek-v3",
            name: "DeepSeek V3",
            reasoning: true,
            contextWindow: 131072,
            maxTokens: 8192,
          },
        ],
      }),
    ),
  ],
});
```

## Harness and sandbox selection

Precedence (highest first):

```text
--harness > FASTAGENT_HARNESS > harness in fastagent.config.ts > "pi-durable"
--sandbox > FASTAGENT_SANDBOX > sandbox in fastagent.config.ts > "off"
```

Both `pi-durable` and `dsh` enforce `sandbox` identically through `SandboxProvider` and isolate their session event logs in separate namespaces while sharing durable credentials, interrupt state, `codemode` stores, and conversation mappings. See [Sandboxes & isolation](sandboxes.md) for local OS sandboxes, built-in cloud adapters, and custom `SandboxProvider` implementations.

## `codemode` tool aggregation

When an agent fans out across many read-only tools or MCP servers (for example: fetching 30 items, enriching each concurrently, and filtering to the top 3), standard tool calling requires N+1 LLM round-trips and dumps hundreds of KB of raw JSON into the session transcript.

Enabling `codemode` registers a sandboxed QuickJS-WASM `codemode` tool across **both `pi-durable` and `dsh`** (lazily loaded; zero cold-start or WASM overhead when disabled):

```ts
export default defineAgent({
  model: "anthropic/claude-sonnet-4-6",
  codemode: {
    timeoutMs: 60_000, // hard ceiling per script (default: 60_000)
    memoryLimitBytes: 64 * 1024 * 1024, // QuickJS heap cap (default: 64 MiB)
    maxOutputTokens: 10_000, // middle-truncation budget (default: 10_000)
    inlineBudget: 3_000, // prompt token budget for TypeScript declarations (default: 3_000)
  },
});
```

Inside `codemode`, the model writes one `async` JavaScript snippet (no Node APIs, filesystem, network, env vars, or timers exist inside QuickJS):
- **Parallel calls & filtering:** `await Promise.all(ids.map((id) => tools.lookup_lead({ id })))` runs on the host and returns only the filtered summary to the model transcript.
- **Okapi BM25 & `$ref` discovery:** `ALL_TOOLS`, `await searchTools(query, { limit?, namespace? })` (indexing nested `$defs`/`$ref` schemas), `await describeTool(name)`, and `await describeNamespace(mcpServer)`.
- **Durable, fork-accurate `store(key, value)` / `load(key)`:** Persisted lazily in SQLite (`codemode.sqlite`) or PostgreSQL (`fastagent_codemode_store`) across restarts and reconstructed to the exact point-in-time `entryId` on `sessions.create({ forkFrom })`.
- **Strict HITL & session-allowlist safety:** Tools with [`requiresApproval`](human-in-the-loop.md), tools calling `api.requestInput()`, recursive `tools.codemode()`, and tools outside `session.tools` fail closed inside QuickJS—ensuring mutating actions always run as top-level tool calls behind human approval.
- **Visible nested truncation warnings:** When an unstructured tool called inside a script truncates its output (`outputLimits` or `details.truncated`), `codemode` appends a truncation warning to the outer tool result (preserving the script's return value and surviving outer output-budget trimming).

## Runtime context layers

Overlay organization, team, or workspace instructions, skills, skill exclusions, model defaults, and MCP servers onto an immutable agent artifact at runtime—without baking multi-tenant hierarchies into your build.

### Precedence & merge semantics

Layers apply **broadest-to-narrowest** (`FASTAGENT_LAYERS` first, then repeatable `--layer <path>` flags, or the ordered array in `openAgent({ layers })`):
- **`instructions`:** Appended in order (`<context_layer id="...">`) after artifact `SYSTEM.md` and `AGENTS.md`.
- **`skills` & `mcpServers`:** Nearest-wins by name (later layers override earlier layers and artifact definitions).
- **`hideSkills`:** Removes named skills from model discovery, `/skill:<name>`, and `read_skill` (unless re-added by a narrower layer).
- **`defaults` (`model`, `thinkingLevel`, `maxSteps`):** Nearest-wins over `fastagent.config.ts` (explicit `--model` / `FASTAGENT_MODEL` still wins).
- **Provenance:** `GET /v1/agent` (`agent.info().layers`) reports sanitized layer metadata (`id`, `label`, `hasInstructions`, skill/MCP names, `defaults`) without exposing secret values or instruction prose.

### Directory layer (`--layer ./workspace-eng` + `layer.json`)

A layer directory can hold `SYSTEM.md`, `AGENTS.md`, `skills/<name>/SKILL.md`, `.mcp.json` / `mcp.json`, and an optional `layer.json` manifest:

```json
{
  "id": "workspace:eng",
  "label": "Engineering Workspace",
  "instructions": ["Prefer concise root-cause summaries with commit SHAs."],
  "hideSkills": ["legacy-playbook"],
  "defaults": {
    "model": "anthropic/claude-sonnet-4-6",
    "thinkingLevel": "high",
    "maxSteps": 30
  },
  "mcpServers": {
    "sentry": {
      "type": "http",
      "url": "https://mcp.sentry.example.com/mcp",
      "headers": { "Authorization": "Bearer ${SENTRY_TOKEN}" }
    }
  }
}
```

*(A `--layer <file.json>` path may also point directly to a JSON file containing one `ContextLayer` object or an array of `ContextLayer` objects, including inline `skills: [{ name, description, content }]`.)*

```bash
FASTAGENT_LAYERS=/etc/layers/org-acme fastagent start --layer ./layers/workspace-eng
```

## Portable tools (`src/tools/`) & skills (`skills/`)

- **`src/tools/`:** Auto-loaded by default export (`defineTool` with JSON Schema `as const` or Standard JSON Schema v1: Zod v4, Valibot, ArkType, Effect Schema). Set `requiresApproval` or call `await api.requestInput({ prompt, schema })` for [durable human-in-the-loop pauses](human-in-the-loop.md), and `await sessionIdOf(api, context)` to read the active session ID.
- **`skills/<name>/SKILL.md`:** Validated against the AAIF `Agent Skills` spec (`name`, `description`, optional `license`, `compatibility`, `metadata`, `allowed-tools`, `disable-model-invocation`). When `codingTools: false` disables `read`, FastAgent automatically mounts a confined `read_skill` tool so skills still load progressively without exposing host paths.

## Auth and secrets

Provider credentials resolve in order:
1. **Instance durable credentials** (`/v1/auth/*` or `fastagent login --remote`, stored in `credentials.sqlite` or PostgreSQL `fastagent_credentials`; set `FASTAGENT_CREDENTIALS_KEY` ≥ 16 chars for `AES-256-GCM` encryption at rest).
2. **Project auth file** (`.fastagent/auth.json`, local CLI only).
3. **Environment / `secrets` variables** (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, etc.).
4. **Global auth file** (`~/.fastagent/auth.json`, local CLI only).

`openAgent()` and deployed containers (`FASTAGENT_DEPLOYED=1`) never read `.env`, `.fastagent/`, or `~/.fastagent`.

### Declare secrets in code

Wrap any tool or provider that reads a secret in `needs()`:

```ts
import { defineTool, needs } from "@fastagent-sh/fastagent";

export default needs(
  ["LINEAR_API_KEY", { name: "LINEAR_TEAM", optional: true }],
  ({ LINEAR_API_KEY, LINEAR_TEAM }) =>
    defineTool({
      name: "list_issues",
      description: "List active Linear issues.",
      parameters: { type: "object", properties: {} } as const,
      execute: async () => fetchIssues(LINEAR_API_KEY, LINEAR_TEAM ?? "ENG"),
    }),
);
```

Missing required secrets fail startup immediately naming the declaring file. In embedded hosts, call **`await agent.updateSecrets(nextSecrets)`** to atomically rotate `needs()` secrets, model provider keys, and MCP headers/stdio envs in place without releasing storage leases or dropping active SSE streams.

## HTTP server & API keys

```text
port   dev: --port > 8787              start: --port > PORT > 8787
bind   dev: --bind > 127.0.0.1         start: --bind > 0.0.0.0
```

Set `FASTAGENT_API_KEY` (`new,old` comma-separated for zero-downtime rotation) to mount `/v1` (`Authorization: Bearer <key>`). Pass `--protocols all` (`FASTAGENT_PROTOCOLS=all`) to also mount `/v1/ui-stream`, `/v1/ag-ui`, `/v1/a2a`, and public `/.well-known/agent-card.json` ([Frontend & multi-agent protocols](protocols.md)).

## Storage: SQLite vs PostgreSQL

### Local SQLite (default)

Stored under `<root>/.state/` (`agent.sqlite`, `credentials.sqlite`, `conversations.sqlite`, `interrupts.sqlite`, and lazy `codemode.sqlite`) in `EXCLUSIVE` lock mode.

### Sessions in PostgreSQL

Set `FASTAGENT_DATABASE_URL` (or pass `database` to `openAgent`) and an explicit instance name (`FASTAGENT_NAME` / `--name` / `openAgent({ name })`):

```bash
FASTAGENT_DATABASE_URL='postgres://user:pass@db.internal:5432/agents?sslmode=require' \
FASTAGENT_NAME=support-prod \
fastagent start
```

- Single-writer time-bounded leases prevent concurrent write conflicts across replicas; idle holders hand off ownership cleanly during rolling deploys without interrupting active turns.
- Multi-tenant hosts share one `pg` pool via `openPostgresDatabase()` ([Embedding](embedding.md#hosting-multiple-instances-on-one-postgresql-pool)), batching up to 500 tenant lease renewals per query.

## Logging & OpenTelemetry traces

Set `FASTAGENT_LOG_LEVEL` (`debug` | `info` | `warn` | `error`). Set `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) to export OTLP/HTTP JSON spans across both `pi-durable` and `dsh` with GenAI token/cost attributes (`gen_ai.*`) and W3C `traceparent` propagation across restarts—**never** exporting prompt text, replies, tool arguments, or `codemode` source code.
