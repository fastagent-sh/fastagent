---
title: Always-On Agent Benchmarks & Cost Model
description: "Reproducible wake-up latency, 500-tenant PostgreSQL density, 9:00 AM concurrent wake storm, HITL park/resume, and Brain-vs-Hands TCO benchmarks for FastAgent."
status: current
---

# Always-On Agent Benchmarks & Cost Model

**English** · [简体中文](zh-CN/benchmarks.md)

Always-on (persistent) agents spend **over 95% of wall time asleep** or waiting on upstream LLM replies and deferred human approvals. FastAgent follows the industry **Brain vs. Hands** split: a lightweight, high-density control plane (`openAgent()`) multiplexed over a shared PostgreSQL pool, paired with isolated cloud sandboxes (`SandboxProvider`) billed only for the seconds untrusted code executes.

Every number on this page is measured hermetically (zero external network, local faux model provider) and can be reproduced on your own machine with one command.

## Reproduce locally

```bash
# 1. Build packages
npm run build

# 2. Fast cold-start & 10-tenant smoke benchmark (SQLite, ~3s)
npm run bench -- --budget

# 3. Full Always-On benchmark on SQLite (500 tenants, 100 concurrent runs, 100 parked HITL)
npm run bench:always-on

# 4. Full Always-On benchmark against a disposable PostgreSQL 18 container (max: 10 shared pool; creates `bench_*`/`hitl_*` rows)
docker run -d --name fa-pg -e POSTGRES_PASSWORD=fastagent -p 55432:5432 postgres:18
npm run bench:always-on -- --postgres postgres://postgres:fastagent@127.0.0.1:55432/postgres
docker rm -f fa-pg
```

Pass `--json` or `--out report.json` to export machine-readable JSON (used for charts and cost calculators).

---

## Reference environment

- **FastAgent:** `0.43.1` (`dist/` Rolldown code-split ESM build)
- **Runtime:** Node.js `v26.14.0` (`darwin/arm64`, Apple Silicon)
- **Database:** Docker `postgres:18` (shared pool `max: 10`) and built-in `node:sqlite` WAL
- **Scope:** Measures **FastAgent runtime overhead only** (excluding upstream LLM time-to-first-token and token spend, which are identical across runtimes).

---

## 1. Wake-up latency (event -> ready)

| Path | Median Latency | Settled RSS | What it measures |
| --- | ---: | ---: | --- |
| Cold container wake (pre-warmed read-only `NODE_COMPILE_CACHE`) | **82.8–87.1 ms** | **56.3 MB** | Fresh Node process: `import` -> `openAgent()` -> `serve()` -> `GET /v1/agent` `200` |
| Cold process wake (no compile cache) | **119.8–127.4 ms** | **68.0 MB** | Same cold path with `NODE_DISABLE_COMPILE_CACHE=1` |
| Warm-pool tenant mount (`openAgent()`, SQLite) | **3.2 ms** (P95: 7.6 ms) | — | Mounting a new tenant inside an already running host |
| Warm-pool tenant mount (`openAgent()`, PostgreSQL) | **16.9 ms** (P95: 21.9 ms) | — | Acquiring single-writer Postgres lease & opening tenant |

---

## 2. 9:00 AM wake storm & 500-tenant density (real PostgreSQL 18)

A single Node.js process mounting **1 -> 500 independent Always-On Agent tenants** over one shared `openPostgresDatabase(url, { max: 10 })` connection pool (rootless, zero local disk):

| Active Tenants | Total RSS | Marginal RSS / Tenant | V8 Heap | Marginal Heap / Tenant | PG Pool Connections |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 59.6 MB | baseline | 17.9 MB | baseline | 1 / 10 |
| 10 | 68.6 MB | 1.00 MB | 21.8 MB | 0.44 MB | 1 / 10 |
| 100 | 118.3 MB | 0.59 MB | 42.0 MB | 0.24 MB | 1 / 10 |
| 250 | 173.9 MB | 0.46 MB | 74.4 MB | 0.23 MB | 1 / 10 |
| **500** | **238.0 MB** | **0.36 MB** | **128.5 MB** | **0.22 MB** | **1 / 10** (idle) |

A single **512 MB** container holds **500 active Always-On tenants** with more than 270 MB of RAM headroom.

### Concurrent 9:00 AM storm telemetry (100 simultaneous runs, 500 ms simulated LLM wait)

Includes 10 groups of **3x concurrent duplicate webhook retries** (same `idempotencyKey`) and 10 pairs of **same-tenant double-texting** (`whenBusy: "queue"`):

| Metric | PostgreSQL 18 (`max: 10`) | SQLite WAL |
| --- | ---: | ---: |
| Event loop lag (P95 / P99) | **11.2 ms / 12.7 ms** | 12.9 ms / 30.7 ms |
| 100-way storm runtime overhead (P50 / P95)\* | 1,421.5 ms / 1,431.1 ms | 456.6 ms / 551.3 ms |
| Peak PostgreSQL connections | **10 / 10** (strictly bounded) | n/a |
| Idle batched lease-renewal load (all 500 tenants) | **3.33 tx/s total** | 0 (local lock) |
| Duplicate executions under 10x3 webhook retries | **0** | **0** |
| 100-cycle tenant churn (`open -> turn -> close`) post-GC heap delta | **+0.97 MB** (flat) | **+2.11 MB** (flat) |

*\* Under 100 simultaneous tool-calling turns sharing 10 PostgreSQL connections, each `pi-durable` turn currently commits ~45 fine-grained transactions for crash safety; coalescing those checkpoints further is tracked in [issue #1293](https://github.com/fastagent-sh/fastagent/issues/1293).*

---

## 3. Deferred approval (HITL) park & cold resume

Parking **100 sessions** in `awaiting_approval` state, shutting down the process completely, then cold-waking a fresh process to run `verifyApproval` and resume the paused tool call to completion:

| Metric | PostgreSQL 18 | SQLite WAL |
| --- | ---: | ---: |
| Resident compute RAM while 100 approvals wait (hours/days) | **0 MB** | **0 MB** |
| Cold process wake + `verifyApproval` + tool resume | **321.9 ms** (71.1 MB RSS, cold PG connect + 100-session DB) | **110.4 ms** (66.7 MB RSS) |
| Lost or duplicated tool calls across restart | **0** | **0** |

---

## 4. Transparent "Brain vs. Hands" monthly cost model

Monthly infrastructure estimates (30-day month, USD) generated directly by `scripts/bench-always-on.mjs`. Upstream LLM token spend is excluded because it is identical across hosting architectures.

**Important scope note:** Most customer-support and internal SaaS agent teams already multiplex stateless APIs on a few web servers rather than launching one container per user. The cost gap below is largest for **stateful, sandboxed, or per-session microVM agents** where teams otherwise hold a container or microVM while waiting on LLM replies and human approvals. For SaaS teams already on shared web servers, the primary win is **zero extra queue/Redis/workflow infrastructure** alongside bounded Postgres connections and ~100 ms cold starts.

| Always-On Workload Preset | FastAgent Open-Source Brain + Postgres + On-Demand Sandbox | Per-Session Serverless MicroVM (1 GB, 15m idle keepalive/session) | Combined Brain+Hands Container per Tenant (256 MB always-on) |
| --- | --- | ---: | ---: |
| **Customer Support & Refund Agent**<br>1,000 merchants · 20 turns/day (5 turns/session) · 10% refund approval (4h) · 0% sandbox | **$38 / mo**<br>*(2x HA brain $13 + Postgres $25 + sandbox $0)* | $517 / mo | $2,190 / mo |
| **Scheduled Research & Reporting Agent**<br>2,000 teams · 4 turns/day (2 turns/session, 9:00 AM cron) · 20% approval (12h) · 10% × 10s sandbox | **$90 / mo**<br>*(2x HA brain $26 + Postgres $60 + sandbox $4.44)* | $512 / mo | $4,380 / mo |
| **On-Call Incident & PR Teammate**<br>200 repos/teams · 15 wakes/day (5 turns/session) · 25% merge/ops approval (6h) · 50% × 20s sandbox | **$49 / mo**<br>*(2x HA brain $7 + Postgres $25 + sandbox $16.65)* | $79 / mo | $438 / mo |

### Public pricing sources (captured 2026-12)
- **Container compute (HA brain & per-tenant baseline):** [Fly.io Resource Pricing](https://docs.fly.io/about/pricing) (`shared-cpu-1x` 256 MB `$2.19/mo`, 512 MB `$3.50/mo`, 1 GB `$6.50/mo`; FastAgent column includes **2 replicas** for HA rolling deploys).
- **Per-session microVM baseline:** [AWS Bedrock AgentCore Pricing](https://aws.amazon.com/bedrock/agentcore/pricing/) (v2 consumption: `$0.1276/vCPU-hr` active CPU + `$0.0169/GB-hr` memory held during active LLM waits plus one 15-minute idle keepalive timeout per session).
- **On-demand code sandbox:** [E2B Sandbox Pricing](https://docs.e2b.dev/faq/calculate-sandbox-price) (`$0.000014/vCPU-s + $0.0000045/GiB-s`, `$0` when paused/killed).
- **Managed PostgreSQL:** Conservative `$25/mo` (≤1,000 tenants) / `$60/mo` (>1,000 tenants) included explicitly in FastAgent totals.

---

## Tradeoffs & when not to use this pattern

- **If your agent runs untrusted code on every turn without sharing a control plane:** Pair FastAgent with a cloud `SandboxProvider` (`e2b`, `modal`, `vercel`, `cloudflare`) so the trusted control plane stays multiplexed while every shell/file action executes in an isolated VM.
- **If you only need a single stateless LLM call inside an existing endpoint:** Calling the provider SDK directly has less surface area than a durable agent runtime. FastAgent pays off once you need multi-step durability, cross-day HITL pauses, resumable SSE, webhook idempotency, or multi-tenant isolation.
