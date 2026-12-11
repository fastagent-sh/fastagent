---
title: Technical Architecture
description: "FastAgent system layers: single Agent API contract, pluggable harnesses (pi-durable & dsh), SandboxProvider, HITL, codemode, and state leases."
status: current
---

# Technical Architecture

[← Docs](README.md) · **English** · [简体中文](zh-CN/architecture.md) · [日本語](ja/architecture.md)

FastAgent is designed around six production requirements for server-grade AI agents:

1. **One contract across every topology** so callers never break when you swap models, sandboxes, harnesses, or hosts.
2. **Crash-proof, single-writer durability** across deploys, disconnects, and scale-to-zero suspends.
3. **First-class HITL governance** (`requiresApproval`, `api.requestInput`, `$0`-idle pauses, `verifyApproval` wake re-checks).
4. **Low-latency multi-tool batching** (`codemode` single-turn read/filter orchestration that cannot bypass HITL gates).
5. **Defense-in-depth secret & sandbox isolation** across local OS sandboxes, cloud sandboxes, or custom `SandboxProvider` adapters.
6. **Zero-bloat package boundaries** so browsers and edge workers never pull in Node, cloud, or harness SDKs.

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ Callers & Protocol Adapters (@fastagent-sh/client — zero Node deps)          │
│  CLI · openAgent · connectAgent · connectAgentCore · ui-stream · ag-ui · a2a │
└──────────────────────────────────────┬───────────────────────────────────────┘
                                       │  One Contract: Agent API (/v1)
┌──────────────────────────────────────▼───────────────────────────────────────┐
│ Shared Serving Layer (@fastagent-sh/fastagent)                               │
│  Build & Layers · needs() & Live updateSecrets() · Durable Auth · MCP        │
│  HITL Coordinator (verifyApproval) · codemode · Privacy-safe OpenTelemetry   │
│  Pluggable SandboxProvider (off | Local OS | Cloud Sandboxes | Custom)       │
└────────────────────┬────────────────────────────────────┬────────────────────┘
                     │ (lazy)                             │ (optional, lazy)
┌────────────────────▼───────────────────┐ ┌──────────────▼────────────────────┐
│ Harness: pi-durable (default)          │ │ Harness: @fastagent-sh/harness-dsh│
│  Durable loop · single-writer state    │ │  @deepseek-ai/dsh · single-writer │
│  Built-in SQLite / PostgreSQL          │ │  Built-in SQLite / PostgreSQL     │
└────────────────────────────────────────┘ └───────────────────────────────────┘
```

## 1. One schema-defined contract: the Agent API

Every interaction — in-process `openAgent()`, HTTP/SSE, AWS AgentCore SigV4, CLI, or `ui-stream` / `ag-ui` / `a2a` protocol adapters — shares one schema-defined contract in `@fastagent-sh/client`:
- Request/response codecs, SSE frames, error taxonomy, and `GET /v1/openapi.json` derive from one source of truth.
- Harness and cloud runtime dependencies are statically blocked from ever entering `@fastagent-sh/client`.

## 2. Shared serving layer & pluggable runtime harnesses

All platform capabilities live once in the shared serving layer; harnesses own only the turn execution loop and session event storage:

| Capability | Shared serving layer | Harness-specific |
| --- | --- | --- |
| Prompts, AAIF `skills/`, `prompts/`, `fastagent.config.ts`, runtime `layers`, `fastagent build` | ✓ | — |
| `defineTool` (Standard JSON Schema v1), `needs()`, live `updateSecrets()`, `.mcp.json` & MCP clients | ✓ | — |
| Durable [HITL interrupts](human-in-the-loop.md) (`requiresApproval`, `requestInput`, `verifyApproval`, native `toolResult` resume) | ✓ | — |
| [`codemode`](configuration.md#codemode-tool-aggregation) (sandboxed single-turn read/filter orchestration with fork-accurate `store`/`load`) | ✓ | — |
| Pluggable [`SandboxProvider`](sandboxes.md) (local OS, cloud adapters, or custom implementations) | ✓ | — |
| Model providers (OpenAI, Anthropic, Gemini, DeepSeek, local OpenAI-compatible gateways), durable `/v1/auth/*` (`AES-256-GCM`), OpenTelemetry tracing | ✓ | — |
| Turn execution loop & isolated session event storage | — | `pi-durable` or `dsh` |

Both built-in harnesses pass the same full Agent API conformance suite.

## 3. Single-writer consistency & crash recovery

Every accepted message and HITL interrupt commits to durable storage before acknowledgment so sessions survive crashes, restarts, and scale-to-zero pauses. Today FastAgent ships two built-in storage backends:
- **Local SQLite (`<root>/.state/`):** Zero-config embedded storage using exclusive single-writer locking with WAL.
- **Shared PostgreSQL (`FASTAGENT_DATABASE_URL` / `openPostgresDatabase`):** Multi-tenant storage partitioned by instance `name`. Active writers hold time-bounded leases (batched over a shared pool), hand off cleanly when idle during rolling deploys, and block stale workspace flushes or sidecar writes (`interrupts`, `conversations`, `codemode`) immediately if a lease is lost.

## 4. Defense-in-depth security boundaries

1. **Artifact vs. environment:** `dist/` and container images never include `~/.pi/agent`, `.env*`, `.fastagent/`, or `.state/` (`fastagent deploy check`).
2. **Explicit secrets & sanitized subprocesses:** `bash`, skill scripts, `stdio` MCP servers, and remote cloud sandboxes never inherit host `process.env`; cloud `SandboxProvider` adapters refuse to start (`SandboxError("unavailable")`) rather than falling back to host credentials when secrets are omitted under `openAgent({ secrets })`.
3. **HITL & session-scope enforcement inside `codemode`:** Sandboxed `codemode` scripts (currently powered by QuickJS-WASM with zero host I/O) strictly refuse `requiresApproval` tools, `api.requestInput()`, recursive `codemode`, and tools outside `session.tools`.
4. **Privacy-safe observability:** OpenTelemetry spans (`fastagent.*`, `gen_ai.*`) export latency, tokens, cost, and `traceparent` links without recording prompt text, replies, tool arguments, or script source.

## 5. Four lockstep npm packages

| Package | Role & subpaths | Runtime baseline |
| --- | --- | --- |
| `create-fastagent` | `npm create fastagent@latest` scaffolder | Node ≥ 22.22 or Bun ≥ 1.4.4 |
| `@fastagent-sh/fastagent` | Runtime, `openAgent`, `defineTool`, `openPostgresDatabase`, CLI, `./harness`, `./agentcore`, `./sandboxes/{e2b,vercel,modal,opensandbox,cloudflare}` | Node ≥ 22.22 (24/26 LTS recommended) or Bun ≥ 1.4.4 |
| `@fastagent-sh/client` | Edge-ready client (`connectAgent`, `./auth`, `./ui-stream`, `./ag-ui`, `./a2a`, `./agentcore`) with zero Node.js dependencies | Node 22+, Browsers, Edge Workers, Deno, Bun (ES2024) |
| `@fastagent-sh/harness-dsh` | Optional DeepSeek Harness (`--harness dsh`) server adapter | Node ≥ 22.22 or Bun ≥ 1.4.4 |

## Next steps

- Explore the single wire contract at the center of all layers in [Agent API](agent-api.md).
- Review isolation postures across OS and cloud sandboxes in [Sandboxes & Isolation](sandboxes.md).
- Reproduce latency, 500-tenant density, and TCO numbers in [Benchmarks & Cost Model](benchmarks.md).
