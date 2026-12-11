---
title: Always-On Agent Benchmarks & Cost Model
description: "Reproducible wake-up latency, 500-tenant PostgreSQL density, 9:00 AM concurrent wake storm, HITL park/resume, and Brain-vs-Hands TCO benchmarks for FastAgent."
status: current
---

# Always-On Agent Benchmarks & Cost Model

[← Docs](README.md) · **English** · [简体中文](zh-CN/benchmarks.md) · [日本語](ja/benchmarks.md)

Always-on (persistent) agents spend **over 95% of wall time asleep** or waiting on upstream LLM replies and deferred human approvals. FastAgent follows the **Brain vs. Hands** split described in [Anthropic's *Building Always-On Agents*](https://claude.com/resources/articles/building-always-on-agents) and [LangChain's *Building Persistent Agents*](https://www.langchain.com/blog/building-persistent-agents): a lightweight, high-density control plane (`openAgent()`) multiplexed over a shared PostgreSQL pool, paired with isolated cloud sandboxes (`SandboxProvider`) billed only for the seconds untrusted code executes.

Every number on this page is measured hermetically (zero external network, zero-dependency in-memory faux model provider) and can be reproduced on your own machine with one command.

## Reproduce locally

```bash
# 1. Build packages
npm run build

# 2. Fast cold-start & 10-tenant smoke benchmark (SQLite, ~3s)
npm run bench -- --budget

# 3. Full Always-On benchmark on SQLite (500 tenants, 100 concurrent runs, 100 parked HITL)
npm run bench:always-on

# 4. Full Always-On benchmark against PostgreSQL 18 (runs inside a disposable schema and cleans up automatically)
docker run -d --name fa-pg -e POSTGRES_PASSWORD=fastagent -p 55432:5432 postgres:18
npm run bench:always-on -- --postgres postgres://postgres:fastagent@127.0.0.1:55432/postgres
docker rm -f fa-pg
```

Pass `--json` or `--out report.json` to export machine-readable JSON (used for charts and cost calculators).

---

## Reference environment

- **FastAgent:** `0.43.1` (`dist/` Rolldown code-split ESM build)
- **Runtime:** Node.js `v26.14.0` (`darwin/arm64`, Apple Silicon)
- **Database:** Local Docker `postgres:18` (loopback `~0 ms` RTT, shared pool `max: 10`, isolated disposable schema) and built-in `node:sqlite` WAL
- **Scope:** Measures **FastAgent runtime and storage overhead only** (excluding upstream LLM time-to-first-token and token spend, which are identical across runtimes).

---

## 1. Wake-up latency (event -> ready)

Median of 5 fresh Node processes (no `--expose-gc`, no duplicate `pi-ai` import):

| Path | Median Latency | Process RSS | What it measures |
| --- | ---: | ---: | --- |
| Cold in-process wake (pre-warmed read-only `NODE_COMPILE_CACHE`) | **82.4–82.6 ms** | **49.1 MB** | Fresh Node process: `import` -> `openAgent()` -> `serve()` -> `service.fetch(/v1/agent)` `200` |
| Cold TCP HTTP wake (pre-warmed read-only `NODE_COMPILE_CACHE`) | **101.7–118.0 ms** | **52.7–53.0 MB** | Same cold path + `service.listen(0)` TCP bind + real `fetch()` `GET /v1/agent` `200` |
| Cold in-process wake (no compile cache) | **115.6–119.4 ms** | **62.3–62.6 MB** | In-process path with `NODE_DISABLE_COMPILE_CACHE=1` |
| Cold TCP HTTP wake (no compile cache) | **133.7–133.9 ms** | **66.7 MB** | Full TCP HTTP path with `NODE_DISABLE_COMPILE_CACHE=1` |
| Warm-pool tenant mount (`openAgent()`, SQLite) | **2.7 ms** (P95: 4.2 ms) | — | Mounting a new tenant inside an already running host |
| Warm-pool tenant mount (`openAgent()`, PostgreSQL) | **27.7 ms** (P95: 36.7 ms) | — | Acquiring single-writer Postgres lease & opening tenant |

---

## 2. 9:00 AM wake storm & 500-tenant density (real PostgreSQL 18)

A single Node.js process mounting **1 -> 500 independent Always-On Agent tenants** sharing one compiled definition over one `openPostgresDatabase(url, { max: 10 })` connection pool (rootless, zero local disk):

| Mounted Standby Tenants | Settled RSS | Marginal RSS / Tenant | V8 Heap | Marginal Heap / Tenant | PG Pool Connections |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 56.9 MB | baseline | 16.9 MB | baseline | 1 / 10 |
| 10 | 66.8 MB | 1.11 MB | 20.9 MB | 0.44 MB | 1 / 10 |
| 100 | 116.2 MB | 0.60 MB | 40.7 MB | 0.24 MB | 1 / 10 |
| 250 | 172.6 MB | 0.47 MB | 72.6 MB | 0.22 MB | 1 / 10 |
| **500** | **238.3 MB** | **0.36 MB** | **125.8 MB** | **0.22 MB** | **1 / 10** (idle) |

A single **512 MB** container holds **500 standby Always-On tenants** (`238.3 MB` settled) and peaks at **`287.7 MB` live RSS (no forced GC)** during the 100-way concurrent wake storm below, leaving over 220 MB of headroom.

### Concurrent 9:00 AM storm telemetry (100 simultaneous runs, 500 ms split async LLM wait)

Includes 10 groups of **3x concurrent duplicate webhook retries** (same `idempotencyKey`) and 10 pairs of **same-tenant double-texting** (`whenBusy: "queue"`):

| Metric | PostgreSQL 18 (`max: 10`, loopback) | SQLite WAL |
| --- | ---: | ---: |
| Live peak RSS during storm (no forced GC) | **287.7 MB** (heap 187.3 MB) | 450.6 MB (heap 169.0 MB) |
| Event loop lag (P95 / P99) | **11.1 ms / 12.2 ms** | 13.6 ms / 16.8 ms |
| 100-way storm runtime overhead (P50 / P95)\* | **997.7 ms / 1,083.3 ms** | 364.6 ms / 443.7 ms |
| Peak PostgreSQL pool connections | **10 / 10** (strictly bounded) | n/a |
| Idle batched lease-renewal load (all 500 tenants, 16 s window) | **0.13 queries/s** (`2` queries / `1,000` lease rows renewed) | 0 (local lock) |
| Duplicate executions under 10x3 webhook retries | **0** | **0** |
| 100-cycle tenant churn (`open -> turn -> close`) post-GC heap delta | **+2.01 MB** (flat) | **+2.19 MB** (flat) |

*\* Measured against loopback Docker Postgres (`~0 ms` RTT). Under 100 simultaneous tool-calling turns sharing 10 connections, each `pi-durable` turn still commits fine-grained checkpoints for crash safety (each commit coalesced into 1 read + 1 writable CTE in `#1294`). Against managed cloud PostgreSQL (`1–4 ms` RTT), size your shared pool to `max: 20–30`; further turn-level checkpoint coalescing is tracked in [issue #1293](https://github.com/fastagent-sh/fastagent/issues/1293).*

---

## 3. Deferred approval (HITL) park & cold resume

Parking **100 sessions** in `awaiting_approval` state (verifying `0` premature tool executions), shutting down the process completely, then cold-waking fresh processes (median of 3 independent resumes) to run `verifyApproval`, resume one paused tool call to completion, and replay the exact `idempotencyKey` resolve call:

| Metric | PostgreSQL 18 | SQLite WAL |
| --- | ---: | ---: |
| Resident compute RAM while 100 approvals wait (hours/days) | **0 MB** | **0 MB** |
| Cold process wake + `verifyApproval` + tool resume (1 session, 100-session DB) | **301.8 ms** (70.3 MB RSS) | **102.1 ms** (60.8 MB RSS) |
| Lost or duplicated tool calls across restart & idempotent replay | **0** | **0** |

---

## 4. Reference "Brain vs. Hands" monthly infrastructure cost model

Sections 1–3 above are direct measurements. The table below is a **parameterized, editable reference model** (`computeBrainVsHandsCostModel()` in `scripts/bench-always-on.mjs`) estimating **non-LLM hosting infrastructure only** (30-day month, USD).

**Scope & assumptions to keep in mind:**
- **LLM tokens dominate high-volume bills:** At 300K–600K turns/month, upstream LLM API spend typically dwarfs hosting infrastructure across every architecture; this model isolates only the hosting layer.
- **Why "Whole-Agent MicroVM" differs from FastAgent:** FastAgent also uses isolated cloud MicroVMs/sandboxes (Modal, E2B, Vercel, Cloudflare) for code execution—the difference is that FastAgent keeps the lightweight control plane (waiting on messages, LLM streams, and approvals) multiplexed on shared hosts and bills the sandbox **only for the seconds code runs**, instead of keeping a 1 GB MicroVM alive across every LLM wait and interactive session keepalive.
- **Tunable AgentCore keepalive:** AWS Bedrock AgentCore defaults `IdleRuntimeSessionTimeout` to 15 minutes (`900 s`), used below for interactive sessions, and allows tuning down to `60 s` (pass `{ agentCoreInteractiveKeepAliveMinutes }` to `computeBrainVsHandsCostModel()` to compare shorter windows).
- **Apples-to-apples durable state:** Stopped serverless microVMs discard local RAM and disk, so durable sessions and cross-run memory still require external persistence. Both FastAgent and the Whole-Agent MicroVM column include the **same write-sized managed PostgreSQL tier (`$35` / `$75` / `$150/mo`)** (cheaper than per-event managed memory). If a batch job needs no durable sessions at all, a stateless microVM pays only its compute (`$14.62/mo` below).
- **Multi-replica routing & CPU sizing:** Running 2+ HA FastAgent replicas over shared PostgreSQL expects tenant-affinity routing (such as consistent hashing or `Fly-Replay`) so consecutive turns hit the active lease holder directly; synchronized multi-thousand-tenant cron bursts should step up from fractional shared vCPUs to dedicated CPU tiers.
- **No strawman comparisons:** No-sandbox customer support teams do not deploy one container per tenant, so the per-tenant container column is marked `n/a` there.
- **All recurring costs included:** FastAgent totals include **2 HA replicas**, **managed PostgreSQL**, and **per-second Modal Sandboxes (`$0` Starter base fee)**. *(If using E2B Pro above its 10-concurrent free limit, add its `$150/mo` platform fee.)*

| Always-On Workload Preset | FastAgent: Shared Brain + On-Demand Sandbox (+ Postgres) | Whole-Agent in Per-Session MicroVM (+ Postgres, AWS AgentCore v2) | Dedicated Always-On Container per Tenant (256 MB) |
| --- | --- | --- | ---: |
| **Personal Always-On Workspace Agent**<br>1,000 users · 10 turns/day (5 turns/session) · 30% × 15s sandbox · 15m interactive keepalive | **$124 / mo**<br>*(2x HA brain $13.40 + Postgres $75 + Modal sandbox $35.61)* | **$389 / mo**<br>*(MicroVM $314.28 + Postgres $75)* | $2,190 / mo |
| **Customer Support & Refund Agent**<br>1,000 merchants · 20 turns/day (5 turns/session) · 0% sandbox · 15m interactive keepalive | **$163 / mo**<br>*(2x HA brain $13.40 + Postgres $150 + sandbox $0)* | **$667 / mo**<br>*(MicroVM $516.65 + Postgres $150)* | n/a *(not deployed 1 container/tenant)* |
| **On-Call Incident & PR Teammate**<br>200 repos · 15 turns/day (5 turns/session) · 50% × 20s sandbox · 15m interactive keepalive | **$66 / mo**<br>*(2x HA brain $7.38 + Postgres $35 + Modal sandbox $23.74)* | **$150 / mo**<br>*(MicroVM $114.65 + Postgres $35)* | $438 / mo |
| **Scheduled Research & Reporting Agent**<br>2,000 teams · 4 turns/day (2 turns/session, 9:00 AM cron) · 10% × 10s sandbox · **0m batch stop** | **$108 / mo**<br>*(2x HA brain $26.80 + Postgres $75 + Modal sandbox $6.33)* | **$90 / mo**<br>*(MicroVM $14.62 + Postgres $75)* | $4,380 / mo |

### Public pricing sources (captured 2026-12)
- **Container compute (HA brain & per-tenant baseline):** [Fly.io Resource Pricing](https://docs.fly.io/about/pricing) (`iad` lowest region, exact 30-day list prices: `shared-cpu-1x` 256 MB `$2.19/mo`, 512 MB `$3.69/mo`, 1 GB `$6.70/mo`; FastAgent column includes **2 replicas** for HA rolling deploys).
- **Per-session microVM baseline:** [AWS Bedrock AgentCore Pricing](https://aws.amazon.com/bedrock/agentcore/pricing/) (v2 consumption: `$0.1276/vCPU-hr` active CPU during orchestration and code execution + `$0.0169/GB-hr` memory held during active LLM waits, code execution, and one 15-minute idle keepalive per interactive session, or `0m` when batch jobs explicitly stop the session on exit).
- **On-demand code sandbox:** [Modal Sandboxes Pricing](https://modal.com/products/sandboxes) (Starter `$0/mo` base fee; active-resource rate `$0.1419/core-hr` [0.5 core = 1 vCPU] + `$0.0240/GiB-hr` = `$0.00002638/s` for 1 vCPU / 1 GiB).
- **Managed PostgreSQL:** Sized by monthly write/storage volume (`$35/mo` ≤100K turns, `$75/mo` ≤300K turns, `$150/mo` >300K turns), explicitly included in FastAgent totals (or `$0` incremental if sharing your app's existing Postgres).

---

## Tradeoffs & when not to use this pattern

- **If your agent runs untrusted code on every turn without sharing a control plane:** Pair FastAgent with a cloud `SandboxProvider` (`e2b`, `modal`, `vercel`, `cloudflare`) so the trusted control plane stays multiplexed while every shell/file action executes in an isolated VM.
- **If you only need a single stateless LLM call inside an existing endpoint:** Calling the provider SDK directly has less surface area than a durable agent runtime. FastAgent pays off once you need multi-step durability, cross-day HITL pauses, resumable SSE, webhook idempotency, or multi-tenant isolation.

## Next steps

- Configure shared PostgreSQL pools and multi-tenant caching in [Embedding](embedding.md) and [Sessions, Memory & Storage](sessions-and-storage.md).
- Offload untrusted code execution to per-second cloud sandboxes in [Sandboxes & Isolation](sandboxes.md).
- Ship stateless containers or scale-to-zero hosts in [Deploy](deploy.md).
