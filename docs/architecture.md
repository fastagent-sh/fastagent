---
title: Technical Architecture
description: "System layers, single Agent API contract, dual server-grade harnesses (pi-durable & dsh), shared SandboxProvider, HITL & codemode runtime planes, single-writer fencing, and package boundaries."
status: current
---

# Technical Architecture

FastAgent solves six engineering problems required to run AI agents reliably in production:

1. **One contract across every topology** so callers never break when you swap models, sandboxes, harnesses, or clouds.
2. **Crash-proof, single-writer durability** across deploys, disconnects, and scale-to-zero suspends.
3. **First-class human governance** (`requiresApproval`, `api.requestInput`, `$0`-idle hibernation, `verifyApproval` wake re-checks).
4. **Low-latency multi-tool batching** (`codemode` QuickJS-WASM fan-out & local filtering without bypassing HITL gates).
5. **Defense-in-depth secret & sandbox isolation** across local OS kernels and pluggable cloud MicroVMs.
6. **Zero-bloat package boundaries** so browsers and Edge Workers never pull in Node, cloud, or harness SDKs.

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ Callers & Protocol Projections (@fastagent-sh/client — zero Node deps)       │
│  CLI · openAgent · connectAgent · connectAgentCore · ui-stream · ag-ui · a2a │
└──────────────────────────────────────┬───────────────────────────────────────┘
                                       │  One Contract: Agent API (/v1)
┌──────────────────────────────────────▼───────────────────────────────────────┐
│ Shared Serving Layer (@fastagent-sh/fastagent)                               │
│  Build & Layers · needs() & Live updateSecrets() · Durable Auth · MCP        │
│  HITL Coordinator (verifyApproval) · QuickJS-WASM codemode · OTLP Tracing    │
│  Orthogonal SandboxProvider (off | OS Seatbelt/bwrap/Landlock | 5 Cloud VMs) │
└────────────────────┬────────────────────────────────────┬────────────────────┘
                     │ (lazy)                             │ (optional, lazy)
┌────────────────────▼───────────────────┐ ┌──────────────▼────────────────────┐
│ Harness: pi-durable (default)          │ │ Harness: @fastagent-sh/harness-dsh│
│  Durable loop · SQLite (EXCLUSIVE)     │ │  @deepseek-ai/dsh · SQLite        │
│  PostgreSQL (shared fenced leases)     │ │  PostgreSQL (shared fenced leases)│
└────────────────────────────────────────┘ └───────────────────────────────────┘
```

## 1. One schema-defined contract: the Agent API

Every interaction—in-process `openAgent()`, HTTP/SSE, AWS AgentCore SigV4, CLI, or stateless `ui-stream` / `ag-ui` / `a2a` projections—passes through Effect Schemas in `@fastagent-sh/client`:
- Request/response codecs, SSE frames, error taxonomy, and `GET /v1/openapi.json` derive from one source of truth.
- Zero harness or cloud types ever leak into `@fastagent-sh/client` (enforced statically by `test/guards/package-boundary.test.ts`).

## 2. Shared serving layer & dual server-grade harnesses

All platform capabilities live once in the shared serving layer; harnesses own only the turn execution loop and session event log:

| Capability | Shared serving layer | Harness-specific |
| --- | --- | --- |
| Prompts, AAIF `skills/`, `prompts/`, `fastagent.config.ts`, runtime `layers`, `fastagent build` | ✓ | — |
| `defineTool` (Standard JSON Schema v1), `needs()`, live `updateSecrets()`, `.mcp.json` & MCP clients | ✓ | — |
| Durable [HITL interrupts](human-in-the-loop.md) (`requiresApproval`, `requestInput`, `verifyApproval`, native `toolResult` resume rewriting) | ✓ | — |
| QuickJS-WASM [`codemode`](configuration.md#codemode-tool-aggregation) (Okapi BM25 + `$ref` search, durable fork-accurate `store`/`load`) | ✓ | — |
| Orthogonal [`SandboxProvider`](sandboxes.md) (local OS + E2B, Vercel, Modal, OpenSandbox, Cloudflare) | ✓ | — |
| `pi-ai` providers, `defineOpenAICompatibleProvider`, durable `/v1/auth/*` (`AES-256-GCM`), OTLP traces | ✓ | — |
| Execution loop & session event log (`durable_*` vs `dsh_*` tables) | — | `pi-durable` or `dsh` |

Both harnesses pass 100% of `test/harnesses/agent-api-conformance.ts`.

## 3. Single-writer fencing & crash recovery

Every accepted message and interrupt record commits to durable storage before acknowledgment:
- **Local SQLite (`<root>/.state/`):** Lazy-loaded `node:sqlite` in `EXCLUSIVE` lock mode with WAL.
- **Shared PostgreSQL (`FASTAGENT_DATABASE_URL` / `openPostgresDatabase`):** Partitioned by explicit instance `name`. Active writers hold time-bounded fenced leases (batched up to 500 instances/query), yield cooperatively when idle during rolling deploys, and block zombie workspace flushes and sidecar writes (`interrupts`, `conversations`, `codemode`) immediately on lease loss (`leaseFenceBroken`).

## 4. Defense-in-depth security boundaries

1. **Artifact vs. environment:** `dist/` and container images never include `~/.pi/agent`, `.env*`, `.fastagent/`, or `.state/` (`fastagent deploy check`).
2. **Sanitized subprocess & sandbox envs:** `bash`, skill scripts, `stdio` MCP servers, and remote cloud sandboxes never inherit ambient host `process.env`; cloud `SandboxProvider`s fail closed (`SandboxError("unavailable")`) when control-plane keys are omitted under `openAgent({ secrets })`.
3. **HITL & session-scope enforcement inside `codemode`:** QuickJS-WASM runs with frozen intrinsics and zero host I/O, strictly refusing `requiresApproval` tools, `api.requestInput()`, recursive `codemode`, and tools outside `session.tools` (verified continuously by targeted mutation gates).
4. **Zero-content observability:** OTLP spans (`fastagent.*`, `gen_ai.*`) export latency, tokens, cost, and `traceparent` links without ever recording prompt text, replies, tool arguments, or script source.

## 5. Four lockstep npm packages

| Package | Role & subpaths | Runtime baseline |
| --- | --- | --- |
| `create-fastagent` | `npm create fastagent@latest` scaffolder | Node ≥ 22.22 or Bun ≥ 1.4.4 |
| `@fastagent-sh/fastagent` | Runtime, `openAgent`, `defineTool`, `openPostgresDatabase`, CLI, `./harness`, `./agentcore`, `./sandboxes/{e2b,vercel,modal,opensandbox,cloudflare}` | Node ≥ 22.22 (24/26 LTS recommended) or Bun ≥ 1.4.4 |
| `@fastagent-sh/client` | Zero-Node-dep client (`connectAgent`, `./auth`, `./ui-stream`, `./ag-ui`, `./a2a`, `./agentcore`) | Node 22+, Browsers, Edge Workers, Deno, Bun (ES2024) |
| `@fastagent-sh/harness-dsh` | Optional DeepSeek Harness (`--harness dsh`) server adapter | Node ≥ 22.22 or Bun ≥ 1.4.4 |
