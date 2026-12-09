#!/usr/bin/env node
/**
 * Reproducible Always-On / Persistent Agent benchmark suite & Brain-vs-Hands TCO cost model.
 *
 * Scenarios (zero external network; runs against SQLite by default or real PostgreSQL via --postgres):
 *   1. Wake-Up Latency          — cold process (uncached vs pre-warmed read-only NODE_COMPILE_CACHE) & warm-pool tenant mount.
 *   2. 9:00 AM Wake Storm       — multi-tenant density (1 -> N tenants on a single process / bounded PG pool),
 *                                 concurrent active runs with realistic async LLM waits, idempotent webhook retries,
 *                                 same-tenant double-texting, Event Loop Lag, PG pool stats, and churn leak check.
 *   3. Deferred Approval (HITL) — park M sessions in awaiting_approval, close process (0 B resident RAM), cold-wake
 *                                 a fresh process, verifyApproval + resume to completion.
 *   4. Brain vs. Hands TCO      — transparent, dated, source-linked monthly infrastructure cost comparison across
 *                                 3 realistic Always-On Agent business presets (honestly including HA replicas,
 *                                 managed Postgres, and per-second cloud sandbox fees).
 *
 * Usage:
 *   node scripts/bench-always-on.mjs [--postgres <url>] [--tenants 500] [--concurrency 100] [--park 100]
 *                                    [--churn 100] [--llm-wait-ms 500] [--pool-max 10] [--quick]
 *                                    [--json] [--out <file>]
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { cpus, tmpdir, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FASTAGENT_DIST = resolve(REPO, "packages/fastagent/dist/index.js");
const FASTAGENT_INTERNAL = resolve(REPO, "packages/fastagent/dist/internal.js");
const FASTAGENT_CLI = resolve(REPO, "packages/fastagent/dist/cli.js");
const FASTAGENT_PKG = JSON.parse(readFileSync(resolve(REPO, "packages/fastagent/package.json"), "utf8"));
const PI_AI_URL = pathToFileURL(resolve(REPO, "node_modules/@earendil-works/pi-ai/dist/index.js")).href;
/** Must stay in sync with `DEFINITION_FORMAT` in `packages/fastagent/src/definition/definition.ts`. */
const DEFINITION_FORMAT = 3;

const toMB = (bytes) => Number((bytes / 1_048_576).toFixed(2));
const roundMs = (ms) => Number(ms.toFixed(1));
const roundUsd = (usd) => Number(usd.toFixed(2));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return roundMs(sorted[idx]);
}

function settledMemory() {
  if (typeof globalThis.gc === "function") {
    globalThis.gc();
    globalThis.gc();
  }
  const m = process.memoryUsage();
  return { rssMB: toMB(m.rss), heapUsedMB: toMB(m.heapUsed) };
}

function requireValue(argv, index, flag) {
  const value = argv[index];
  if (value === undefined || value.trim() === "" || value.startsWith("-")) {
    console.error(`Missing value for ${flag}`);
    process.exit(2);
  }
  return value;
}

function parseIntFlag(raw, flag, min = 1) {
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < min) {
    console.error(`Invalid integer for ${flag}: ${raw}`);
    process.exit(2);
  }
  return n;
}

function parseArgs(argv) {
  const opts = {
    postgres: process.env.FASTAGENT_TEST_POSTGRES_URL || undefined,
    tenants: 500,
    concurrency: 100,
    park: 100,
    churn: 100,
    llmWaitMs: 500,
    poolMax: 10,
    quick: false,
    json: false,
    out: undefined,
    child: undefined,
    childConfig: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--quick") {
      opts.quick = true;
      opts.tenants = 100;
      opts.concurrency = 25;
      opts.park = 25;
      opts.churn = 40;
      opts.llmWaitMs = 200;
    } else if (arg === "--json") opts.json = true;
    else if (arg === "--postgres") opts.postgres = requireValue(argv, ++i, arg);
    else if (arg === "--tenants") opts.tenants = parseIntFlag(requireValue(argv, ++i, arg), arg, 10);
    else if (arg === "--concurrency") opts.concurrency = parseIntFlag(requireValue(argv, ++i, arg), arg, 1);
    else if (arg === "--park") opts.park = parseIntFlag(requireValue(argv, ++i, arg), arg, 1);
    else if (arg === "--churn") opts.churn = parseIntFlag(requireValue(argv, ++i, arg), arg, 1);
    else if (arg === "--llm-wait-ms") opts.llmWaitMs = parseIntFlag(requireValue(argv, ++i, arg), arg, 0);
    else if (arg === "--pool-max") opts.poolMax = parseIntFlag(requireValue(argv, ++i, arg), arg, 1);
    else if (arg === "--out") opts.out = requireValue(argv, ++i, arg);
    else if (arg === "--child") opts.child = requireValue(argv, ++i, arg);
    else if (arg === "--child-config") opts.childConfig = requireValue(argv, ++i, arg);
    else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  opts.concurrency = Math.min(opts.concurrency, opts.tenants);
  return opts;
}

function createAgentDefinition(defineDefinition, piAi, dir, name, options = {}) {
  const { llmWaitMs = 0, approvalTool = false, onToolExecute } = options;
  const core = piAi.createFauxCore({ provider: "bench", api: "bench" });
  const stream = (model, context, streamOpts) => {
    const last = context.messages.at(-1);
    if (last?.role === "toolResult") {
      core.appendResponses([piAi.fauxAssistantMessage("completed")]);
    } else {
      core.appendResponses([
        async () => {
          if (llmWaitMs > 0) await sleep(llmWaitMs);
          return approvalTool
            ? piAi.fauxAssistantMessage([piAi.fauxToolCall("approve_action", { target: name })], {
                stopReason: "toolUse",
              })
            : piAi.fauxAssistantMessage([piAi.fauxToolCall("echo", { value: name })], {
                stopReason: "toolUse",
              });
        },
      ]);
    }
    return core.streamSimple(model, context, streamOpts);
  };

  const tools = approvalTool
    ? [
        {
          file: "src/tools/approve-action.mjs",
          name: "approve_action",
          value: {
            name: "approve_action",
            description: "Run an approval-gated action",
            parameters: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
            requiresApproval: (args) => ({
              summary: `Approve action for ${String(args.target)}`,
              includeArgs: true,
              policy: { ruleId: "always-on-hitl", ruleVersion: "v1" },
            }),
            async execute(args) {
              onToolExecute?.(args);
              return { output: [{ type: "text", text: `approved:${String(args.target)}` }] };
            },
          },
        },
      ]
    : [
        {
          file: "src/tools/echo.mjs",
          name: "echo",
          value: {
            name: "echo",
            description: "Echo a payload",
            parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
            async execute(args) {
              onToolExecute?.(args);
              return { output: [{ type: "text", text: `echo:${String(args.value ?? "")}` }] };
            },
          },
        },
      ];

  return defineDefinition({
    format: DEFINITION_FORMAT,
    builtWith: FASTAGENT_PKG.version,
    name,
    version: "0.0.0",
    dir,
    config: {
      model: `bench/${core.getModel().id}`,
      codingTools: false,
      providers: [
        piAi.createProvider({
          id: "bench",
          auth: { apiKey: { name: "BENCH", resolve: async () => ({ auth: {} }) } },
          models: core.models,
          api: { stream, streamSimple: stream },
        }),
      ],
    },
    registry: { tools },
  });
}

// --- Child Probe 1: Cold Wake-Up (no --expose-gc so real NODE_COMPILE_CACHE matches production flags) ---
async function runColdWakeChild() {
  const base = mkdtempSync(join(tmpdir(), "fa-wake-"));
  try {
    const piAi = await import(PI_AI_URL);
    const agentDir = join(base, "agent");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "SYSTEM.md"), "You are an always-on agent.\n");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });

    const t0 = performance.now();
    const [{ openAgent }, { defineDefinition }] = await Promise.all([
      import(pathToFileURL(FASTAGENT_DIST).href),
      import(pathToFileURL(FASTAGENT_INTERNAL).href),
    ]);
    const def = createAgentDefinition(defineDefinition, piAi, agentDir, "wake-agent");
    const agent = await openAgent(def, { root });
    const service = await agent.serve({ apiKeys: ["bench-key"] });
    const res = await service.fetch(
      new Request("http://127.0.0.1/v1/agent", { headers: { authorization: "Bearer bench-key" } }),
    );
    if (res.status !== 200) throw new Error(`GET /v1/agent returned ${res.status}`);
    const wakeMs = roundMs(performance.now() - t0);
    const mem = settledMemory();
    await service.close();
    await agent.close();
    return { ms: wakeMs, ...mem };
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

// --- Child Probe 2: 9:00 AM Wake Storm + Density Scaling + Churn ---
async function runStormChild(cfg) {
  const base = mkdtempSync(join(tmpdir(), "fa-storm-"));
  const prefix = `bench_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const usePg = Boolean(cfg.postgres);
  const agents = [];
  let sharedDb;
  let adminPool;
  let elMonitor;
  let pgSampleTimer;
  try {
    const [{ openAgent, openPostgresDatabase }, { defineDefinition }, piAi] = await Promise.all([
      import(pathToFileURL(FASTAGENT_DIST).href),
      import(pathToFileURL(FASTAGENT_INTERNAL).href),
      import(PI_AI_URL),
    ]);

    const sharedAgentDir = join(base, "shared-def");
    mkdirSync(sharedAgentDir, { recursive: true });
    writeFileSync(join(sharedAgentDir, "SYSTEM.md"), "You are a multi-tenant always-on agent.\n");

    if (usePg) {
      sharedDb = openPostgresDatabase({ url: cfg.postgres }, { max: cfg.poolMax });
      const pg = createRequire(resolve(REPO, "packages/fastagent/package.json"))("pg");
      adminPool = new pg.Pool({ connectionString: cfg.postgres, max: 1 });
    }

    const getPgStats = async () => {
      if (!adminPool) return undefined;
      const [connRow] = (
        await adminPool.query(
          "SELECT count(*)::int AS total, count(*) FILTER (WHERE state = 'active')::int AS active FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()",
        )
      ).rows;
      const [txRow] = (
        await adminPool.query(
          "SELECT (xact_commit + xact_rollback)::bigint AS xacts FROM pg_stat_database WHERE datname = current_database()",
        )
      ).rows;
      return {
        connectionsTotal: Number(connRow.total),
        connectionsActive: Number(connRow.active),
        xacts: Number(txRow.xacts),
      };
    };

    const milestones = [1, 10, 100, 250, 500, 1000].filter((n) => n < cfg.tenants);
    milestones.push(cfg.tenants);

    const baselineMem = settledMemory();
    const mountLatencies = [];
    const densityCurve = [];
    let toolExecutions = 0;

    let firstTenantMem;
    // 1. Scale up to N active tenants on a single Node process.
    const tMountAll = performance.now();
    for (let i = 1; i <= cfg.tenants; i++) {
      const name = `${prefix}_t${i}`;
      const def = createAgentDefinition(defineDefinition, piAi, sharedAgentDir, name, {
        llmWaitMs: cfg.llmWaitMs,
        onToolExecute: () => {
          toolExecutions += 1;
        },
      });
      const tOne = performance.now();
      let agent;
      if (usePg) {
        agent = await openAgent(def, { name, database: sharedDb });
      } else {
        const instRoot = join(base, `root-${i}`);
        mkdirSync(instRoot, { recursive: true });
        agent = await openAgent(def, { name, root: instRoot });
      }
      mountLatencies.push(performance.now() - tOne);
      agents.push({ name, agent });

      if (i === 1) firstTenantMem = settledMemory();
      if (milestones.includes(i)) {
        const mem = i === 1 ? firstTenantMem : settledMemory();
        const pgStats = await getPgStats();
        const deltaTenants = i - 1;
        densityCurve.push({
          tenants: i,
          rssMB: mem.rssMB,
          heapUsedMB: mem.heapUsedMB,
          marginalRssMB:
            deltaTenants > 0 ? Number(((mem.rssMB - firstTenantMem.rssMB) / deltaTenants).toFixed(3)) : null,
          marginalHeapMB:
            deltaTenants > 0 ? Number(((mem.heapUsedMB - firstTenantMem.heapUsedMB) / deltaTenants).toFixed(3)) : null,
          ...(pgStats ? { pgConnections: pgStats.connectionsTotal } : {}),
        });
      }
    }
    const totalMountMs = roundMs(performance.now() - tMountAll);

    // 2. 9:00 AM Wake Storm: concurrent active turns (simulated async LLM wait) + duplicate webhook retries + double-texting.
    elMonitor = monitorEventLoopDelay({ resolution: 10 });
    elMonitor.enable();
    const pgBeforeStorm = await getPgStats();
    let pgPeakConnections = pgBeforeStorm?.connectionsTotal ?? 0;
    if (adminPool) {
      pgSampleTimer = setInterval(() => {
        void getPgStats()
          .then((s) => {
            if (s && s.connectionsTotal > pgPeakConnections) pgPeakConnections = s.connectionsTotal;
          })
          .catch(() => undefined);
      }, 150);
    }

    const overheadLatencies = [];
    const stormCount = cfg.concurrency;
    const retryPairs = Math.min(10, stormCount);
    const doubleTextCount = Math.min(10, Math.max(0, stormCount - retryPairs));
    const toolExecBeforeStorm = toolExecutions;

    const tStorm0 = performance.now();
    const tasks = [];

    for (let i = 0; i < stormCount; i++) {
      const { agent, name } = agents[i];
      if (i < retryPairs) {
        // Duplicate webhook retry: 3 concurrent invokes sharing the same idempotencyKey must execute the tool ONCE.
        const idemKey = `webhook-${name}-evt1`;
        tasks.push(
          Promise.all([
            agent.invoke({ conversation: "inbox", content: "wake-webhook", idempotencyKey: idemKey }, { wait: 30 }),
            agent.invoke({ conversation: "inbox", content: "wake-webhook", idempotencyKey: idemKey }, { wait: 30 }),
            agent.invoke({ conversation: "inbox", content: "wake-webhook", idempotencyKey: idemKey }, { wait: 30 }),
          ]).then((results) => {
            const ids = new Set(results.map((r) => r.id));
            if (ids.size !== 1) throw new Error(`Idempotency failed for ${name}: got ${ids.size} distinct messages`);
          }),
        );
      } else if (i < retryPairs + doubleTextCount) {
        // Same-tenant double-texting: two back-to-back messages queued cleanly on the same conversation.
        tasks.push(
          (async () => {
            const first = agent.invoke({ conversation: "chat", content: "msg-1", whenBusy: "queue" }, { wait: 30 });
            await sleep(25);
            const second = agent.invoke({ conversation: "chat", content: "msg-2", whenBusy: "queue" }, { wait: 30 });
            const [r1, r2] = await Promise.all([first, second]);
            if (r1.status !== "completed" || r2.status !== "completed") {
              throw new Error(`Double-texting failed for ${name}: ${r1.status}, ${r2.status}`);
            }
          })(),
        );
      } else {
        tasks.push(
          (async () => {
            const t0 = performance.now();
            const msg = await agent.invoke({ conversation: "cron-9am", content: "daily-brief" }, { wait: 30 });
            const wall = performance.now() - t0;
            if (msg.status !== "completed") throw new Error(`Cron wake failed for ${name}: ${msg.status}`);
            overheadLatencies.push(Math.max(0, wall - cfg.llmWaitMs));
          })(),
        );
      }
    }

    await Promise.all(tasks);
    const stormWallMs = roundMs(performance.now() - tStorm0);
    if (pgSampleTimer) {
      clearInterval(pgSampleTimer);
      pgSampleTimer = undefined;
    }
    elMonitor.disable();

    const pgAfterStorm = await getPgStats();
    const stormMem = settledMemory();
    const expectedExecutions = stormCount + doubleTextCount;
    const actualExecutions = toolExecutions - toolExecBeforeStorm;
    if (actualExecutions !== expectedExecutions) {
      throw new Error(`Expected ${expectedExecutions} tool executions (0 duplicates), got ${actualExecutions}`);
    }

    // Measure idle lease-renewal heartbeat cost in PG mode over 3 seconds while all N tenants stay mounted.
    let pgIdleHeartbeatXactsPerSec;
    if (adminPool && usePg) {
      const s0 = await getPgStats();
      await sleep(3000);
      const s1 = await getPgStats();
      if (s0 && s1) {
        pgIdleHeartbeatXactsPerSec = Number(((s1.xacts - s0.xacts) / 3).toFixed(2));
      }
    }

    // Close all mounted tenants before churn leak test.
    await Promise.all(agents.map(({ agent }) => agent.close()));

    // 3. Tenant Churn Soak (open -> 1 turn -> close x K cycles) to prove flat post-GC heap.
    const churnBefore = settledMemory();
    const tChurn0 = performance.now();
    for (let i = 1; i <= cfg.churn; i++) {
      const name = `${prefix}_churn_${i}`;
      const def = createAgentDefinition(defineDefinition, piAi, sharedAgentDir, name, { llmWaitMs: 0 });
      let agent;
      if (usePg) {
        agent = await openAgent(def, { name, database: sharedDb });
      } else {
        const instRoot = join(base, `churn-${i}`);
        mkdirSync(instRoot, { recursive: true });
        agent = await openAgent(def, { name, root: instRoot });
      }
      const msg = await agent.invoke({ conversation: "c", content: "ping" }, { wait: 15 });
      if (msg.status !== "completed") throw new Error(`Churn turn ${i} ended ${msg.status}`);
      await agent.close();
    }
    const churnMs = roundMs(performance.now() - tChurn0);
    const churnAfter = settledMemory();

    return {
      storage: usePg ? "postgres" : "sqlite",
      tenants: cfg.tenants,
      poolMax: usePg ? cfg.poolMax : undefined,
      baseline: baselineMem,
      mountAllMs: totalMountMs,
      warmTenantMountMs: {
        p50: percentile(mountLatencies, 50),
        p95: percentile(mountLatencies, 95),
      },
      densityCurve,
      wakeStorm: {
        concurrentTenants: stormCount,
        simulatedLlmWaitMs: cfg.llmWaitMs,
        duplicateWebhookGroups: retryPairs,
        doubleTextPairs: doubleTextCount,
        duplicateExecutions: actualExecutions - expectedExecutions,
        wallMs: stormWallMs,
        runtimeOverheadMs: {
          p50: percentile(overheadLatencies, 50),
          p95: percentile(overheadLatencies, 95),
          p99: percentile(overheadLatencies, 99),
        },
        eventLoopLagMs: {
          p50: roundMs(elMonitor.percentile(50) / 1e6),
          p95: roundMs(elMonitor.percentile(95) / 1e6),
          p99: roundMs(elMonitor.percentile(99) / 1e6),
          max: roundMs(elMonitor.max / 1e6),
        },
        peakMemory: stormMem,
        ...(usePg
          ? {
              pgPeakConnections,
              pgStormTransactions: pgBeforeStorm && pgAfterStorm ? pgAfterStorm.xacts - pgBeforeStorm.xacts : undefined,
              pgIdleHeartbeatXactsPerSec,
            }
          : {}),
      },
      churn: {
        cycles: cfg.churn,
        wallMs: churnMs,
        heapBeforeMB: churnBefore.heapUsedMB,
        heapAfterMB: churnAfter.heapUsedMB,
        heapDeltaMB: Number((churnAfter.heapUsedMB - churnBefore.heapUsedMB).toFixed(2)),
        rssAfterMB: churnAfter.rssMB,
      },
    };
  } finally {
    if (pgSampleTimer) clearInterval(pgSampleTimer);
    elMonitor?.disable();
    await Promise.allSettled(agents.map(({ agent }) => agent.close()));
    await sharedDb?.close().catch(() => undefined);
    await adminPool?.end().catch(() => undefined);
    rmSync(base, { recursive: true, force: true });
  }
}

// --- Child Probe 3A: Park M Deferred Approvals (HITL) and exit cleanly ---
async function runHitlParkChild(cfg) {
  const [{ openAgent, openPostgresDatabase }, { defineDefinition }, piAi] = await Promise.all([
    import(pathToFileURL(FASTAGENT_DIST).href),
    import(pathToFileURL(FASTAGENT_INTERNAL).href),
    import(PI_AI_URL),
  ]);
  const sharedDb = cfg.postgres ? openPostgresDatabase({ url: cfg.postgres }, { max: cfg.poolMax }) : undefined;
  try {
    const def = createAgentDefinition(defineDefinition, piAi, cfg.agentDir, cfg.instanceName, {
      llmWaitMs: 0,
      approvalTool: true,
    });
    const agent = cfg.postgres
      ? await openAgent(def, { name: cfg.instanceName, database: sharedDb })
      : await openAgent(def, { name: cfg.instanceName, root: cfg.root });

    const t0 = performance.now();
    const parked = [];
    for (let i = 0; i < cfg.park; i++) {
      const session = await agent.sessions.create();
      const msg = await agent.messages.send({ sessionId: session.id, content: `approve-${i}` }, { wait: 15 });
      const interrupt = msg.interrupts?.[0];
      if (msg.status !== "awaiting_approval" || !interrupt) {
        throw new Error(`Expected awaiting_approval with interrupt, got ${msg.status}`);
      }
      parked.push({ sessionId: session.id, interruptId: interrupt.id });
    }
    const parkMs = roundMs(performance.now() - t0);
    await agent.close();
    return { parkedCount: parked.length, parkMs, sample: parked[0] };
  } finally {
    await sharedDb?.close().catch(() => undefined);
  }
}

// --- Child Probe 3B: Cold-Wake fresh process & resume parked HITL with verifyApproval ---
async function runHitlResumeChild(cfg) {
  // Load test-double faux provider before timing so coldResumeMs measures FastAgent itself.
  const piAi = await import(PI_AI_URL);
  const t0 = performance.now();
  const [{ openAgent, openPostgresDatabase }, { defineDefinition }] = await Promise.all([
    import(pathToFileURL(FASTAGENT_DIST).href),
    import(pathToFileURL(FASTAGENT_INTERNAL).href),
  ]);
  const sharedDb = cfg.postgres ? openPostgresDatabase({ url: cfg.postgres }, { max: cfg.poolMax }) : undefined;
  let verifiedCount = 0;
  try {
    const def = createAgentDefinition(defineDefinition, piAi, cfg.agentDir, cfg.instanceName, {
      llmWaitMs: 0,
      approvalTool: true,
    });
    const verifyApproval = async () => {
      verifiedCount += 1;
      return { ok: true };
    };
    const agent = cfg.postgres
      ? await openAgent(def, { name: cfg.instanceName, database: sharedDb, verifyApproval })
      : await openAgent(def, { name: cfg.instanceName, root: cfg.root, verifyApproval });

    const resumed = await agent.messages.resolve(
      {
        sessionId: cfg.sample.sessionId,
        interruptId: cfg.sample.interruptId,
        resolution: { action: "approve" },
        idempotencyKey: "cold-resume-approve-1",
      },
      { wait: 15 },
    );
    if (resumed.status !== "completed") throw new Error(`Resume ended with ${resumed.status}`);
    const coldResumeMs = roundMs(performance.now() - t0);
    const mem = settledMemory();
    await agent.close();
    return {
      coldResumeMs,
      verifiedCount,
      ...mem,
    };
  } finally {
    await sharedDb?.close().catch(() => undefined);
  }
}

/**
 * Transparent, source-linked Always-On Agent monthly infrastructure cost model (USD / 30-day month).
 * Covers non-LLM hosting infrastructure only; upstream LLM token spend is identical across hosting
 * architectures and dominates total spend at high turn volumes.
 */
export function computeBrainVsHandsCostModel(measured) {
  const pricing = {
    capturedDate: "2026-12",
    sources: {
      flyMachines: "https://docs.fly.io/about/pricing",
      awsAgentCore: "https://aws.amazon.com/bedrock/agentcore/pricing/",
      modalSandboxes: "https://modal.com/products/sandboxes",
    },
    rates: {
      // Fly.io lowest-region (iad/ewr) exact 30-day list prices (no platform base fee)
      flyShared1x256MBMonthly: 2.19,
      flyShared1x512MBMonthly: 3.69,
      flyShared1x1GBMonthly: 6.7,
      // AWS Bedrock AgentCore Runtime v2 consumption rates (no monthly base fee)
      agentCoreVcpuPerHour: 0.1276,
      agentCoreMemPerGBHour: 0.0169,
      // Modal Sandboxes active-resource pricing ($0/mo Starter base fee; 0.5 physical core = 1 vCPU + 1 GiB RAM)
      // Note: E2B Pro carries a $150/mo base subscription above 10 concurrent sandboxes; Modal Starter has no base fee.
      modalSandboxVcpuPerSec: 0.1419 / 2 / 3600,
      modalSandboxGiBPerSec: 0.024 / 3600,
      // Realistic managed PostgreSQL tiers sized by monthly turn / write volume (incl. storage & backups)
      managedPostgresSmallMonthly: 35, // <= 100K turns/mo
      managedPostgresMediumMonthly: 75, // 100K - 300K turns/mo
      managedPostgresLargeMonthly: 150, // > 300K turns/mo
    },
  };

  const marginalMB = Math.max(0.3, measured.marginalRssMB ?? 0.36);
  const baseProcessMB = measured.baseProcessMB ?? 56.3;

  const presets = [
    {
      id: "personal-always-on-workspace",
      name: "Personal Always-On Workspace Agent",
      tenants: 1000,
      turnsPerTenantPerDay: 10,
      turnsPerSession: 5,
      llmWaitSecPerTurn: 4,
      cpuSecPerTurn: 0.08,
      sandboxTriggerRate: 0.3,
      sandboxSecPerTriggeredTurn: 15,
      hitlTriggerRate: 0.1,
      hitlWaitHours: 8,
      // Interactive personal assistant keeps session warm between messages.
      agentCoreSessionKeepAliveMinutes: 15,
      comparePerTenantContainer: true,
    },
    {
      id: "customer-support-refund",
      name: "Customer Support & Refund Agent",
      tenants: 1000,
      turnsPerTenantPerDay: 20,
      turnsPerSession: 5,
      llmWaitSecPerTurn: 3,
      cpuSecPerTurn: 0.05,
      sandboxTriggerRate: 0,
      sandboxSecPerTriggeredTurn: 0,
      hitlTriggerRate: 0.1,
      hitlWaitHours: 4,
      // Interactive support chat keeps session warm between user replies.
      agentCoreSessionKeepAliveMinutes: 15,
      // Stateless/no-sandbox support agents are not deployed as 1 container per tenant in practice.
      comparePerTenantContainer: false,
    },
    {
      id: "oncall-incident-pr-teammate",
      name: "On-Call Incident & PR Teammate",
      tenants: 200,
      turnsPerTenantPerDay: 15,
      turnsPerSession: 5,
      llmWaitSecPerTurn: 5,
      cpuSecPerTurn: 0.1,
      sandboxTriggerRate: 0.5,
      sandboxSecPerTriggeredTurn: 20,
      hitlTriggerRate: 0.25,
      hitlWaitHours: 6,
      // Interactive Slack incident / PR thread keeps session warm between engineer follow-ups.
      agentCoreSessionKeepAliveMinutes: 15,
      comparePerTenantContainer: true,
    },
    {
      id: "scheduled-research-reporting",
      name: "Scheduled Research & Reporting Agent",
      tenants: 2000,
      turnsPerTenantPerDay: 4,
      turnsPerSession: 2,
      llmWaitSecPerTurn: 4,
      cpuSecPerTurn: 0.05,
      sandboxTriggerRate: 0.1,
      sandboxSecPerTriggeredTurn: 10,
      hitlTriggerRate: 0.2,
      hitlWaitHours: 12,
      // Batch cron runs can explicitly stop microVM sessions immediately when finished (0m idle keepalive).
      agentCoreSessionKeepAliveMinutes: 0,
      comparePerTenantContainer: true,
    },
  ];

  const evaluate = (p) => {
    const days = 30;
    const totalTurns = p.tenants * p.turnsPerTenantPerDay * days;
    const totalSessions = totalTurns / p.turnsPerSession;
    const sandboxSeconds = totalTurns * p.sandboxTriggerRate * p.sandboxSecPerTriggeredTurn;

    // 1. Combined Brain+Hands per-tenant always-on container (256 MB Fly shared-cpu-1x per tenant),
    //    omitted (null) for pure no-sandbox SaaS support where teams would not dedicate a container per tenant.
    const perTenantAlwaysOnMonthly = p.comparePerTenantContainer
      ? roundUsd(p.tenants * pricing.rates.flyShared1x256MBMonthly)
      : null;

    const postgresMonthly =
      totalTurns <= 100_000
        ? pricing.rates.managedPostgresSmallMonthly
        : totalTurns <= 300_000
          ? pricing.rates.managedPostgresMediumMonthly
          : pricing.rates.managedPostgresLargeMonthly;

    // 2. Per-session Serverless microVM (AWS Bedrock AgentCore v2, 1 GB microVM) + same Managed Postgres:
    //    MicroVMs discard memory/disk when stopped, so durable sessions/HITL require external persistence too.
    //    Using the same managed Postgres tier (cheaper than AgentCore Memory event billing) keeps the comparison apples-to-apples.
    const activeCpuHours = (totalTurns * p.cpuSecPerTurn + sandboxSeconds) / 3600;
    const activeMemHours = (totalTurns * (p.llmWaitSecPerTurn + p.cpuSecPerTurn) + sandboxSeconds) / 3600;
    const sessionKeepAliveHours = (totalSessions * p.agentCoreSessionKeepAliveMinutes * 60) / 3600;
    const agentCoreMemGBHours = (activeMemHours + sessionKeepAliveHours) * 1; // 1 GB microVM
    const microVmComputeMonthly = roundUsd(
      activeCpuHours * pricing.rates.agentCoreVcpuPerHour + agentCoreMemGBHours * pricing.rates.agentCoreMemPerGBHour,
    );
    const perSessionMicroVmMonthly = roundUsd(microVmComputeMonthly + postgresMonthly);

    // 3. FastAgent Open-Source Brain (2-replica HA shared pool) + Managed Postgres (sized by write volume)
    //    + On-Demand Modal Sandbox (1 vCPU / 1 GiB, $0 base fee).
    const neededMemMB = baseProcessMB + p.tenants * marginalMB * 1.5; // 1.5x headroom
    const replicaCost =
      neededMemMB <= 420
        ? pricing.rates.flyShared1x512MBMonthly
        : neededMemMB <= 900
          ? pricing.rates.flyShared1x1GBMonthly
          : pricing.rates.flyShared1x1GBMonthly * Math.ceil(neededMemMB / 900);
    const haReplicas = 2;
    const brainComputeMonthly = roundUsd(replicaCost * haReplicas);
    const sandboxMonthly = roundUsd(
      sandboxSeconds * (pricing.rates.modalSandboxVcpuPerSec + pricing.rates.modalSandboxGiBPerSec),
    );
    const fastagentTotalMonthly = roundUsd(brainComputeMonthly + postgresMonthly + sandboxMonthly);

    return {
      ...p,
      monthlyTurns: totalTurns,
      monthlySessions: totalSessions,
      estimatedBrainMemMB: Math.ceil(neededMemMB),
      monthlyCostUSD: {
        perTenantAlwaysOnContainer: perTenantAlwaysOnMonthly,
        perSessionMicroVM: perSessionMicroVmMonthly,
        perSessionMicroVMBreakdown: {
          microVmCompute: microVmComputeMonthly,
          managedPostgres: postgresMonthly,
        },
        fastagentBrainPlusHands: {
          total: fastagentTotalMonthly,
          breakdown: {
            haBrainCompute: brainComputeMonthly,
            managedPostgres: postgresMonthly,
            onDemandSandbox: sandboxMonthly,
            hitlIdleCompute: 0,
          },
        },
      },
      savingsVsPerTenantContainerPct:
        perTenantAlwaysOnMonthly === null
          ? null
          : Number((((perTenantAlwaysOnMonthly - fastagentTotalMonthly) / perTenantAlwaysOnMonthly) * 100).toFixed(1)),
      savingsVsMicroVmPct: Number(
        (((perSessionMicroVmMonthly - fastagentTotalMonthly) / perSessionMicroVmMonthly) * 100).toFixed(1),
      ),
    };
  };

  return {
    pricing,
    measuredInputs: { marginalRssMB: marginalMB, baseProcessMB },
    presets: presets.map(evaluate),
  };
}

function runSubprocess(childMode, config, extraArgs = [], extraEnv = {}) {
  const scriptPath = fileURLToPath(import.meta.url);
  const args = [...extraArgs, scriptPath, "--child", childMode];
  if (config !== undefined) args.push("--child-config", JSON.stringify(config));
  const stdout = execFileSync(process.execPath, args, {
    cwd: REPO,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, FASTAGENT_LOG_LEVEL: "warn", ...extraEnv },
  });
  return JSON.parse(stdout.trim());
}

function measureColdWakeSuite() {
  const uncachedRuns = [];
  for (let i = 0; i < 3; i++) {
    uncachedRuns.push(
      runSubprocess("cold-wake", undefined, [], { NODE_COMPILE_CACHE: "", NODE_DISABLE_COMPILE_CACHE: "1" }),
    );
  }
  uncachedRuns.sort((a, b) => a.ms - b.ms);

  // Pre-warm a read-only NODE_COMPILE_CACHE using real `fastagent build --no-check` (matching generated Dockerfiles).
  const tmp = mkdtempSync(join(tmpdir(), "fa-build-warm-"));
  try {
    const agentDir = join(tmp, "agent");
    const cacheDir = join(tmp, "v8-cache");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(agentDir, "package.json"), JSON.stringify({ name: "warm-agent", type: "module" }));
    writeFileSync(join(agentDir, "SYSTEM.md"), "You are a warmed agent.\n");
    execFileSync(process.execPath, [FASTAGENT_CLI, "build", "--no-check"], {
      cwd: agentDir,
      env: { ...process.env, NODE_COMPILE_CACHE: cacheDir },
      stdio: "ignore",
    });
    // Lock cache dir read-only to mirror non-root production containers.
    chmodSync(cacheDir, 0o555);
    const warmedRuns = [];
    for (let i = 0; i < 3; i++) {
      warmedRuns.push(runSubprocess("cold-wake", undefined, [], { NODE_COMPILE_CACHE: cacheDir }));
    }
    warmedRuns.sort((a, b) => a.ms - b.ms);
    return {
      uncached: uncachedRuns[1],
      buildPrewarmedReadOnlyCache: warmedRuns[1],
    };
  } finally {
    try {
      chmodSync(join(tmp, "v8-cache"), 0o755);
    } catch {
      // Directory may not have been created if setup threw early.
    }
    rmSync(tmp, { recursive: true, force: true });
  }
}

function measureHitlParkResume(opts) {
  const base = mkdtempSync(join(tmpdir(), "fa-hitl-"));
  try {
    const agentDir = join(base, "agent");
    const root = join(base, "root");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(root, { recursive: true });
    writeFileSync(join(agentDir, "SYSTEM.md"), "You are a HITL approval agent.\n");
    const instanceName = `hitl_${Date.now().toString(36)}`;
    const parked = runSubprocess(
      "hitl-park",
      { agentDir, root, instanceName, park: opts.park, postgres: opts.postgres, poolMax: opts.poolMax },
      ["--expose-gc"],
    );
    // Process has exited cleanly -> 0 bytes resident compute RAM during hours/days of human wait.
    const resumed = runSubprocess(
      "hitl-resume",
      {
        agentDir,
        root,
        instanceName,
        sample: parked.sample,
        postgres: opts.postgres,
        poolMax: opts.poolMax,
      },
      [],
    );
    return {
      parkedSessions: parked.parkedCount,
      parkWallMs: parked.parkMs,
      residentMemoryWhileWaitingMB: 0,
      coldResumeWithVerifyMs: resumed.coldResumeMs,
      verifyApprovalInvocations: resumed.verifiedCount,
      resumeRssMB: resumed.rssMB,
    };
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.child === "cold-wake") {
    console.log(JSON.stringify(await runColdWakeChild()));
    return;
  }
  if (opts.child === "storm") {
    console.log(JSON.stringify(await runStormChild(JSON.parse(opts.childConfig))));
    return;
  }
  if (opts.child === "hitl-park") {
    console.log(JSON.stringify(await runHitlParkChild(JSON.parse(opts.childConfig))));
    return;
  }
  if (opts.child === "hitl-resume") {
    console.log(JSON.stringify(await runHitlResumeChild(JSON.parse(opts.childConfig))));
    return;
  }

  const wake = measureColdWakeSuite();
  const storm = runSubprocess(
    "storm",
    {
      postgres: opts.postgres,
      tenants: opts.tenants,
      concurrency: opts.concurrency,
      churn: opts.churn,
      llmWaitMs: opts.llmWaitMs,
      poolMax: opts.poolMax,
    },
    ["--expose-gc"],
  );
  const hitl = measureHitlParkResume(opts);

  const lastDensity = storm.densityCurve.at(-1);
  const costModel = computeBrainVsHandsCostModel({
    marginalRssMB: lastDensity?.marginalRssMB ?? 0.3,
    baseProcessMB: wake.buildPrewarmedReadOnlyCache.rssMB,
  });

  const report = {
    meta: {
      fastagentVersion: FASTAGENT_PKG.version,
      nodeVersion: process.version,
      platform: `${process.platform}/${process.arch}`,
      cpuModel: cpus()[0]?.model ?? "unknown",
      cpuCount: cpus().length,
      totalMemoryGB: Number((totalmem() / 1_073_741_824).toFixed(1)),
      storage: opts.postgres ? "postgres" : "sqlite",
      timestamp: new Date().toISOString(),
    },
    scenario1WakeUp: {
      ...wake,
      warmPoolTenantMountMs: storm.warmTenantMountMs,
    },
    scenario2WakeStorm: storm,
    scenario3DeferredApproval: hitl,
    scenario4BrainVsHandsCostModel: costModel,
  };

  if (opts.out) {
    writeFileSync(resolve(opts.out), `${JSON.stringify(report, null, 2)}\n`);
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(
    `FastAgent Always-On Benchmark (${report.meta.nodeVersion}, ${report.meta.platform}, storage=${report.meta.storage})`,
  );
  console.log("\n[1] Wake-Up Latency (runtime only, excludes LLM TTFT)");
  console.log(
    `  Cold wake (uncached)           : ${wake.uncached.ms} ms | RSS ${wake.uncached.rssMB} MB`,
  );
  console.log(
    `  Cold wake (build pre-warmed RO): ${wake.buildPrewarmedReadOnlyCache.ms} ms | RSS ${wake.buildPrewarmedReadOnlyCache.rssMB} MB`,
  );
  console.log(
    `  Warm-pool tenant mount         : P50 ${storm.warmTenantMountMs.p50} ms | P95 ${storm.warmTenantMountMs.p95} ms`,
  );

  console.log(`\n[2] 9:00 AM Wake Storm & Density (${storm.tenants} tenants, ${storm.wakeStorm.concurrentTenants} concurrent runs)`);
  for (const row of storm.densityCurve) {
    const pg = row.pgConnections !== undefined ? ` | PG conns ${row.pgConnections}/${storm.poolMax}` : "";
    const mRss = row.marginalRssMB === null ? "baseline" : `${row.marginalRssMB} MB/tenant`;
    const mHeap = row.marginalHeapMB === null ? "baseline" : `${row.marginalHeapMB} MB/tenant`;
    console.log(
      `  ${String(row.tenants).padStart(4)} tenants : RSS ${String(row.rssMB).padStart(6)} MB (${mRss}) | Heap ${String(row.heapUsedMB).padStart(6)} MB (${mHeap})${pg}`,
    );
  }
  const ws = storm.wakeStorm;
  console.log(
    `  Storm (${ws.concurrentTenants} concurrent, ${ws.simulatedLlmWaitMs}ms LLM wait): wall ${ws.wallMs} ms | overhead P50 ${ws.runtimeOverheadMs.p50} ms / P95 ${ws.runtimeOverheadMs.p95} ms | EL lag P95 ${ws.eventLoopLagMs.p95} ms / P99 ${ws.eventLoopLagMs.p99} ms`,
  );
  console.log(
    `  Idempotency & Double-Texting   : ${ws.duplicateWebhookGroups}x3 retries + ${ws.doubleTextPairs} queued pairs -> ${ws.duplicateExecutions} duplicate executions`,
  );
  if (ws.pgPeakConnections !== undefined) {
    console.log(
      `  PostgreSQL pool                : peak ${ws.pgPeakConnections}/${storm.poolMax} conns | storm xacts ${ws.pgStormTransactions} | idle heartbeat ${ws.pgIdleHeartbeatXactsPerSec} xacts/s (${storm.tenants} tenants)`,
    );
  }
  console.log(
    `  Churn soak (${storm.churn.cycles} open->turn->close): heap delta ${storm.churn.heapDeltaMB >= 0 ? "+" : ""}${storm.churn.heapDeltaMB} MB (${storm.churn.heapBeforeMB} -> ${storm.churn.heapAfterMB} MB)`,
  );

  console.log("\n[3] Deferred Approval (HITL) Park & Cold Resume");
  console.log(
    `  Parked ${hitl.parkedSessions} awaiting_approval sessions in ${hitl.parkWallMs} ms | Resident RAM while waiting: 0 MB`,
  );
  console.log(
    `  Cold process wake + verifyApproval + resume: ${hitl.coldResumeWithVerifyMs} ms | RSS ${hitl.resumeRssMB} MB`,
  );

  console.log("\n[4] Brain vs. Hands Monthly Infrastructure Cost Reference (USD / 30d, excludes identical LLM token spend)");
  for (const p of costModel.presets) {
    const fa = p.monthlyCostUSD.fastagentBrainPlusHands;
    const containerCol =
      p.monthlyCostUSD.perTenantAlwaysOnContainer === null
        ? "n/a"
        : `$${p.monthlyCostUSD.perTenantAlwaysOnContainer}/mo`;
    console.log(
      `  ${p.name.padEnd(36)} (${String(p.tenants).padStart(4)} tenants): FastAgent $${fa.total}/mo (HA brain $${fa.breakdown.haBrainCompute} + PG $${fa.breakdown.managedPostgres} + sandbox $${fa.breakdown.onDemandSandbox}) vs MicroVM $${p.monthlyCostUSD.perSessionMicroVM}/mo (${p.agentCoreSessionKeepAliveMinutes}m keepalive) vs Container/tenant ${containerCol}`,
    );
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
