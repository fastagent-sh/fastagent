#!/usr/bin/env node
/**
 * Reproducible Always-On / Persistent Agent benchmark suite & Brain-vs-Hands TCO cost model.
 *
 * Scenarios (zero external network; runs against SQLite by default or an isolated temporary schema
 * in real PostgreSQL via --postgres):
 *   1. Wake-Up Latency          — cold in-process (`openAgent` + `service.fetch`) and full TCP HTTP
 *                                 (`service.listen` + `fetch`), both uncached and with `fastagent build`
 *                                 pre-warmed read-only `NODE_COMPILE_CACHE`, plus warm-pool tenant mount.
 *   2. 9:00 AM Wake Storm       — multi-tenant density (1 -> N tenants sharing one compiled definition
 *                                 and bounded PG pool), concurrent active runs with split async LLM waits,
 *                                 idempotent webhook retries, same-tenant double-texting, Event Loop Lag,
 *                                 unforced-GC storm peak RSS, true multi-tick PG idle lease heartbeat,
 *                                 and churn leak check.
 *   3. Deferred Approval (HITL) — park M sessions in awaiting_approval (asserting 0 tool executions),
 *                                 close process (0 B resident RAM), cold-wake fresh processes across
 *                                 median-of-3 resumes with `verifyApproval` and idempotent resolve replay.
 *   4. Brain vs. Hands TCO      — transparent, dated, source-linked monthly infrastructure cost model
 *                                 (honestly including 2x HA replicas, equal managed Postgres, and
 *                                 per-second cloud sandbox fees).
 *
 * Usage:
 *   node scripts/bench-always-on.mjs [--postgres <url>] [--tenants 500] [--concurrency 100] [--park 100]
 *                                    [--churn 100] [--llm-wait-ms 500] [--pool-max 10] [--quick]
 *                                    [--json] [--out <file>]
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { cpus, tmpdir, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEFINITION_FORMAT,
  FASTAGENT_CLI,
  FASTAGENT_DIST,
  FASTAGENT_INTERNAL,
  FASTAGENT_PKG,
  REPO,
  createBenchProvider,
  currentMemory,
  parseIntFlag,
  percentile,
  requireValue,
  roundMs,
  roundUsd,
  settledMemory,
  sleep,
  toMB,
} from "./bench-shared.mjs";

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

/**
 * Deterministic +/-10% wait split across both LLM rounds of a 1-tool turn so 100 concurrent turns
 * do not wake in artificial lockstep while preserving exact per-turn simulated wait accounting.
 */
function simulatedWaitForTurn(baseWaitMs, seed) {
  if (baseWaitMs <= 0) return { round1: 0, round2: 0, total: 0 };
  const jitterFactor = 0.9 + ((seed * 37) % 21) / 100; // [0.90, 1.10]
  const total = Math.round(baseWaitMs * jitterFactor);
  const round1 = Math.floor(total / 2);
  const round2 = total - round1;
  return { round1, round2, total };
}

function textLengthOf(content) {
  if (typeof content === "string") return content.length;
  if (Array.isArray(content)) {
    return content.reduce((sum, part) => sum + (typeof part?.text === "string" ? part.text.length : 0), 0);
  }
  return 0;
}

function seedFromMessages(messages, fallback) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") return textLengthOf(messages[i].content);
  }
  return fallback;
}

function createSharedDefinition(defineDefinition, dir, name, options = {}) {
  const { llmWaitMs = 0, approvalTool = false, onToolExecute } = options;
  let callSeq = 0;

  const provider = createBenchProvider(async (context) => {
    const last = context.messages.at(-1);
    const seedHint = seedFromMessages(context.messages, callSeq);
    const wait = simulatedWaitForTurn(llmWaitMs, seedHint);
    if (last?.role === "toolResult") {
      if (wait.round2 > 0) await sleep(wait.round2);
      return { text: "completed" };
    }
    if (wait.round1 > 0) await sleep(wait.round1);
    callSeq += 1;
    const toolName = approvalTool ? "approve_action" : "echo";
    const argKey = approvalTool ? "target" : "value";
    return { toolCall: { id: `tc_${callSeq}`, name: toolName, args: { [argKey]: `item-${callSeq}` } } };
  });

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
      model: "bench/bench-1",
      codingTools: false,
      providers: [provider],
    },
    registry: { tools },
  });
}

function withPostgresSchema(baseUrl, schemaName) {
  const parsed = new URL(baseUrl);
  const existingOptions = parsed.searchParams.get("options");
  const searchPathOpt = `-c search_path=${schemaName}`;
  parsed.searchParams.set("options", existingOptions ? `${existingOptions} ${searchPathOpt}` : searchPathOpt);
  parsed.searchParams.set("application_name", "fa-bench-pool");
  return parsed.toString();
}

async function withDisposablePgSchema(baseUrl, fn) {
  const pg = createRequire(resolve(REPO, "packages/fastagent/package.json"))("pg");
  const schema = `fa_bench_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const setup = new pg.Pool({ connectionString: baseUrl, max: 1 });
  await setup.query(`CREATE SCHEMA "${schema}"`);
  await setup.end();
  try {
    return await fn(withPostgresSchema(baseUrl, schema), schema);
  } finally {
    const cleanup = new pg.Pool({ connectionString: baseUrl, max: 1 });
    await cleanup.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
    await cleanup.end().catch(() => undefined);
  }
}

// --- Child Probe 1: Cold Wake-Up (no --expose-gc so real NODE_COMPILE_CACHE matches production flags) ---
async function runColdWakeChild(cfg = {}) {
  const listenTcp = Boolean(cfg.listenTcp);
  const base = mkdtempSync(join(tmpdir(), "fa-wake-"));
  try {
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
    const def = createSharedDefinition(defineDefinition, agentDir, "wake-agent");
    const agent = await openAgent(def, { root });
    const service = await agent.serve({ apiKeys: ["bench-key"] });
    if (listenTcp) {
      const port = await service.listen(0, "127.0.0.1");
      const res = await fetch(`http://127.0.0.1:${port}/v1/agent`, {
        headers: { authorization: "Bearer bench-key" },
      });
      if (res.status !== 200) throw new Error(`GET /v1/agent over TCP returned ${res.status}`);
    } else {
      const res = await service.fetch(
        new Request("http://127.0.0.1/v1/agent", { headers: { authorization: "Bearer bench-key" } }),
      );
      if (res.status !== 200) throw new Error(`GET /v1/agent returned ${res.status}`);
    }
    const wakeMs = roundMs(performance.now() - t0);
    const mem = currentMemory();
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
  let stormSampleTimer;
  let restorePgQuery;
  try {
    const [{ openAgent, openPostgresDatabase }, { defineDefinition }] = await Promise.all([
      import(pathToFileURL(FASTAGENT_DIST).href),
      import(pathToFileURL(FASTAGENT_INTERNAL).href),
    ]);

    const sharedAgentDir = join(base, "shared-def");
    mkdirSync(sharedAgentDir, { recursive: true });
    writeFileSync(join(sharedAgentDir, "SYSTEM.md"), "You are a multi-tenant always-on agent.\n");

    let toolExecutions = 0;
    // Share ONE compiled definition across all N tenants (mirroring production multi-tenant embedding).
    const sharedDef = createSharedDefinition(defineDefinition, sharedAgentDir, "multi-tenant-agent", {
      llmWaitMs: cfg.llmWaitMs,
      onToolExecute: () => {
        toolExecutions += 1;
      },
    });
    const churnDef = createSharedDefinition(defineDefinition, sharedAgentDir, "churn-agent", { llmWaitMs: 0 });

    let pgIdleCounting = false;
    let pgIdleQueryCount = 0;
    if (usePg) {
      const pg = createRequire(resolve(REPO, "packages/fastagent/package.json"))("pg");
      const origClientQuery = pg.Client.prototype.query;
      pg.Client.prototype.query = function countedQuery(...args) {
        if (pgIdleCounting) pgIdleQueryCount += 1;
        return origClientQuery.apply(this, args);
      };
      restorePgQuery = () => {
        pg.Client.prototype.query = origClientQuery;
      };
      sharedDb = openPostgresDatabase({ url: cfg.postgres }, { max: cfg.poolMax });
      const adminUrl = new URL(cfg.postgres);
      adminUrl.searchParams.set("application_name", "fa-bench-admin");
      adminPool = new pg.Pool({ connectionString: adminUrl.toString(), max: 1 });
    }

    const getPgStats = async () => {
      if (!adminPool) return undefined;
      const [row] = (
        await adminPool.query(
          `SELECT
            (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'fa-bench-pool') AS total,
            (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'fa-bench-pool' AND state = 'active') AS active,
            (SELECT (xact_commit + xact_rollback)::bigint FROM pg_stat_database WHERE datname = current_database()) AS xacts,
            (SELECT coalesce(sum(n_tup_upd), 0)::bigint FROM pg_stat_user_tables WHERE schemaname = current_schema() AND relname = 'durable_leases') AS lease_updates`,
        )
      ).rows;
      return {
        connectionsTotal: Number(row.total),
        connectionsActive: Number(row.active),
        xacts: Number(row.xacts),
        leaseUpdates: Number(row.lease_updates),
      };
    };

    const milestones = [1, 10, 100, 250, 500, 1000].filter((n) => n < cfg.tenants);
    milestones.push(cfg.tenants);

    const baselineMem = settledMemory();
    const mountLatencies = [];
    const densityCurve = [];

    let firstTenantMem;
    // 1. Scale up to N active tenants on a single Node process.
    const tMountAll = performance.now();
    for (let i = 1; i <= cfg.tenants; i++) {
      const name = `${prefix}_t${i}`;
      const tOne = performance.now();
      let agent;
      if (usePg) {
        agent = await openAgent(sharedDef, { name, database: sharedDb });
      } else {
        const instRoot = join(base, `root-${i}`);
        mkdirSync(instRoot, { recursive: true });
        agent = await openAgent(sharedDef, { name, root: instRoot });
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

    // 2. 9:00 AM Wake Storm: concurrent active turns + duplicate webhook retries + double-texting.
    elMonitor = monitorEventLoopDelay({ resolution: 10 });
    elMonitor.enable();
    const pgBeforeStorm = await getPgStats();
    let pgPeakConnections = pgBeforeStorm?.connectionsTotal ?? 0;
    let stormPeakRssBytes = process.memoryUsage().rss;
    let stormPeakHeapBytes = process.memoryUsage().heapUsed;

    // Sample unforced-GC live RSS and PG connections every 100ms during the active storm.
    stormSampleTimer = setInterval(() => {
      const m = process.memoryUsage();
      if (m.rss > stormPeakRssBytes) stormPeakRssBytes = m.rss;
      if (m.heapUsed > stormPeakHeapBytes) stormPeakHeapBytes = m.heapUsed;
      if (adminPool) {
        void getPgStats()
          .then((s) => {
            if (s && s.connectionsTotal > pgPeakConnections) pgPeakConnections = s.connectionsTotal;
          })
          .catch(() => undefined);
      }
    }, 100);

    const overheadLatencies = [];
    const stormCount = cfg.concurrency;
    const retryPairs = Math.min(10, Math.floor(stormCount / 3));
    const doubleTextCount = Math.min(10, Math.floor(stormCount / 3));
    const toolExecBeforeStorm = toolExecutions;

    const tStorm0 = performance.now();
    const tasks = [];

    for (let i = 0; i < stormCount; i++) {
      const { agent, name } = agents[i];
      if (i < retryPairs) {
        // Duplicate webhook retry: 3 concurrent invokes sharing the same idempotencyKey must execute the tool ONCE.
        const idemKey = `webhook-${name}-evt1`;
        const content = `wake-webhook-${i}`;
        const expectedWait = simulatedWaitForTurn(cfg.llmWaitMs, content.length).total;
        tasks.push(
          (async () => {
            const t0 = performance.now();
            const results = await Promise.all([
              agent.invoke({ conversation: "inbox", content, idempotencyKey: idemKey }, { wait: 30 }),
              agent.invoke({ conversation: "inbox", content, idempotencyKey: idemKey }, { wait: 30 }),
              agent.invoke({ conversation: "inbox", content, idempotencyKey: idemKey }, { wait: 30 }),
            ]);
            const wall = performance.now() - t0;
            const ids = new Set(results.map((r) => r.id));
            if (ids.size !== 1) throw new Error(`Idempotency failed for ${name}: got ${ids.size} distinct messages`);
            overheadLatencies.push(Math.max(0, wall - expectedWait));
          })(),
        );
      } else if (i < retryPairs + doubleTextCount) {
        // Same-tenant double-texting: two back-to-back messages queued cleanly on the same conversation.
        tasks.push(
          (async () => {
            const first = agent.invoke({ conversation: "chat", content: `msg-1-${i}`, whenBusy: "queue" }, { wait: 30 });
            await sleep(25);
            const second = agent.invoke({ conversation: "chat", content: `msg-2-${i}`, whenBusy: "queue" }, { wait: 30 });
            const [r1, r2] = await Promise.all([first, second]);
            if (r1.status !== "completed" || r2.status !== "completed") {
              throw new Error(`Double-texting failed for ${name}: ${r1.status}, ${r2.status}`);
            }
          })(),
        );
      } else {
        const content = `daily-brief-${i}`;
        const expectedWait = simulatedWaitForTurn(cfg.llmWaitMs, content.length).total;
        tasks.push(
          (async () => {
            const t0 = performance.now();
            const msg = await agent.invoke({ conversation: "cron-9am", content }, { wait: 30 });
            const wall = performance.now() - t0;
            if (msg.status !== "completed") throw new Error(`Cron wake failed for ${name}: ${msg.status}`);
            overheadLatencies.push(Math.max(0, wall - expectedWait));
          })(),
        );
      }
    }

    await Promise.all(tasks);
    const stormWallMs = roundMs(performance.now() - tStorm0);
    if (stormSampleTimer) {
      clearInterval(stormSampleTimer);
      stormSampleTimer = undefined;
    }
    elMonitor.disable();

    const liveEnd = process.memoryUsage();
    if (liveEnd.rss > stormPeakRssBytes) stormPeakRssBytes = liveEnd.rss;
    if (liveEnd.heapUsed > stormPeakHeapBytes) stormPeakHeapBytes = liveEnd.heapUsed;

    const pgAfterStorm = await getPgStats();
    const stormSettledMem = settledMemory();
    const expectedExecutions = stormCount + doubleTextCount;
    const actualExecutions = toolExecutions - toolExecBeforeStorm;
    if (actualExecutions !== expectedExecutions) {
      throw new Error(`Expected ${expectedExecutions} tool executions (0 duplicates), got ${actualExecutions}`);
    }

    // Measure idle batched lease-renewal heartbeat load across >= 1 full 7.5s renewal tick.
    // Counts exact SQL queries emitted by FastAgent's pool and verifies server-side lease row renewals.
    let pgIdleHeartbeatQueriesPerSec;
    let pgIdleHeartbeatQueries;
    let pgIdleLeaseRowsRenewed;
    let pgIdleSampleSeconds;
    if (adminPool && usePg) {
      pgIdleSampleSeconds = cfg.quick ? 9 : 16; // 16s spans 2 full 7.5s lease renewal ticks
      const s0 = await getPgStats();
      pgIdleQueryCount = 0;
      pgIdleCounting = true;
      await sleep(pgIdleSampleSeconds * 1000);
      pgIdleCounting = false;
      const s1 = await getPgStats();
      pgIdleHeartbeatQueries = pgIdleQueryCount;
      pgIdleHeartbeatQueriesPerSec = Number((pgIdleQueryCount / pgIdleSampleSeconds).toFixed(2));
      if (s0 && s1) {
        pgIdleLeaseRowsRenewed = Math.max(0, s1.leaseUpdates - s0.leaseUpdates);
      }
    }

    // Close all mounted tenants before churn leak test.
    await Promise.all(agents.map(({ agent }) => agent.close()));

    // 3. Tenant Churn Soak (open -> 1 turn -> close x K cycles) to prove flat post-GC heap.
    const churnBefore = settledMemory();
    const tChurn0 = performance.now();
    for (let i = 1; i <= cfg.churn; i++) {
      const name = `${prefix}_churn_${i}`;
      let agent;
      if (usePg) {
        agent = await openAgent(churnDef, { name, database: sharedDb });
      } else {
        const instRoot = join(base, `churn-${i}`);
        mkdirSync(instRoot, { recursive: true });
        agent = await openAgent(churnDef, { name, root: instRoot });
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
          samples: overheadLatencies.length,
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
        livePeakMemory: {
          rssMB: toMB(stormPeakRssBytes),
          heapUsedMB: toMB(stormPeakHeapBytes),
        },
        settledMemoryAfterStorm: stormSettledMem,
        ...(usePg
          ? {
              pgPeakConnections,
              pgStormTransactions: pgBeforeStorm && pgAfterStorm ? pgAfterStorm.xacts - pgBeforeStorm.xacts : undefined,
              pgIdleHeartbeatQueries,
              pgIdleHeartbeatQueriesPerSec,
              pgIdleLeaseRowsRenewed,
              pgIdleSampleSeconds,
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
    if (stormSampleTimer) clearInterval(stormSampleTimer);
    restorePgQuery?.();
    elMonitor?.disable();
    await Promise.allSettled(agents.map(({ agent }) => agent.close()));
    await sharedDb?.close().catch(() => undefined);
    await adminPool?.end().catch(() => undefined);
    rmSync(base, { recursive: true, force: true });
  }
}

// --- Child Probe 3A: Park M Deferred Approvals (HITL) and exit cleanly ---
async function runHitlParkChild(cfg) {
  const [{ openAgent, openPostgresDatabase }, { defineDefinition }] = await Promise.all([
    import(pathToFileURL(FASTAGENT_DIST).href),
    import(pathToFileURL(FASTAGENT_INTERNAL).href),
  ]);
  const sharedDb = cfg.postgres ? openPostgresDatabase({ url: cfg.postgres }, { max: cfg.poolMax }) : undefined;
  let toolExecutionsWhileParking = 0;
  try {
    const def = createSharedDefinition(defineDefinition, cfg.agentDir, cfg.instanceName, {
      llmWaitMs: 0,
      approvalTool: true,
      onToolExecute: () => {
        toolExecutionsWhileParking += 1;
      },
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
    if (toolExecutionsWhileParking !== 0) {
      throw new Error(`Expected 0 tool executions while parking HITL, got ${toolExecutionsWhileParking}`);
    }
    return {
      parkedCount: parked.length,
      parkMs,
      toolExecutionsWhileParking,
      samples: parked.slice(0, Math.min(3, parked.length)),
    };
  } finally {
    await sharedDb?.close().catch(() => undefined);
  }
}

// --- Child Probe 3B: Cold-Wake fresh process & resume one parked HITL with verifyApproval + idempotent replay ---
async function runHitlResumeChild(cfg) {
  const t0 = performance.now();
  const [{ openAgent, openPostgresDatabase }, { defineDefinition }] = await Promise.all([
    import(pathToFileURL(FASTAGENT_DIST).href),
    import(pathToFileURL(FASTAGENT_INTERNAL).href),
  ]);
  const sharedDb = cfg.postgres ? openPostgresDatabase({ url: cfg.postgres }, { max: cfg.poolMax }) : undefined;
  let verifiedCount = 0;
  let toolExecutions = 0;
  try {
    const def = createSharedDefinition(defineDefinition, cfg.agentDir, cfg.instanceName, {
      llmWaitMs: 0,
      approvalTool: true,
      onToolExecute: () => {
        toolExecutions += 1;
      },
    });
    const verifyApproval = async () => {
      verifiedCount += 1;
      return { ok: true };
    };
    const agent = cfg.postgres
      ? await openAgent(def, { name: cfg.instanceName, database: sharedDb, verifyApproval })
      : await openAgent(def, { name: cfg.instanceName, root: cfg.root, verifyApproval });

    const idemKey = `cold-resume-approve-${cfg.sampleIndex}`;
    const resumed = await agent.messages.resolve(
      {
        sessionId: cfg.sample.sessionId,
        interruptId: cfg.sample.interruptId,
        resolution: { action: "approve" },
        idempotencyKey: idemKey,
      },
      { wait: 15 },
    );
    if (resumed.status !== "completed") throw new Error(`Resume ended with ${resumed.status}`);
    const coldResumeMs = roundMs(performance.now() - t0);
    const mem = currentMemory();

    // Replay the exact same resolve request to verify idempotent approval recovery executes the tool once.
    const replayed = await agent.messages.resolve(
      {
        sessionId: cfg.sample.sessionId,
        interruptId: cfg.sample.interruptId,
        resolution: { action: "approve" },
        idempotencyKey: idemKey,
      },
      { wait: 15 },
    );
    if (replayed.id !== resumed.id || replayed.status !== "completed") {
      throw new Error(`Idempotent HITL replay mismatch: expected ${resumed.id}, got ${replayed.id} (${replayed.status})`);
    }
    if (toolExecutions !== 1) {
      throw new Error(`Expected exactly 1 tool execution across HITL resume + replay, got ${toolExecutions}`);
    }

    await agent.close();
    return {
      coldResumeMs,
      verifiedCount,
      toolExecutions,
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
export function computeBrainVsHandsCostModel(measured = {}, options = {}) {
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
      modalSandboxVcpuPerSec: 0.1419 / 2 / 3600,
      modalSandboxGiBPerSec: 0.024 / 3600,
      // Realistic managed PostgreSQL tiers sized by monthly turn / write volume (incl. storage & backups)
      managedPostgresSmallMonthly: 35, // <= 100K turns/mo
      managedPostgresMediumMonthly: 75, // 100K - 300K turns/mo
      managedPostgresLargeMonthly: 150, // > 300K turns/mo
    },
  };

  const marginalMB = Math.max(0.3, measured?.marginalRssMB ?? 0.364);
  const baseProcessMB = measured?.baseProcessMB ?? 53.0;
  const interactiveKeepAliveOverride = options?.agentCoreInteractiveKeepAliveMinutes;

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
      // Interactive personal assistant keeps session warm between messages (AWS AgentCore default 900s = 15m).
      agentCoreSessionKeepAliveMinutes: interactiveKeepAliveOverride ?? 15,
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
      // Interactive support chat keeps session warm between user replies.
      agentCoreSessionKeepAliveMinutes: interactiveKeepAliveOverride ?? 15,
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
      // Interactive Slack incident / PR thread keeps session warm between engineer follow-ups.
      agentCoreSessionKeepAliveMinutes: interactiveKeepAliveOverride ?? 15,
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

    const perTenantAlwaysOnMonthly = p.comparePerTenantContainer
      ? roundUsd(p.tenants * pricing.rates.flyShared1x256MBMonthly)
      : null;

    const postgresMonthly =
      totalTurns <= 100_000
        ? pricing.rates.managedPostgresSmallMonthly
        : totalTurns <= 300_000
          ? pricing.rates.managedPostgresMediumMonthly
          : pricing.rates.managedPostgresLargeMonthly;

    const activeCpuHours = (totalTurns * p.cpuSecPerTurn + sandboxSeconds) / 3600;
    const activeMemHours = (totalTurns * (p.llmWaitSecPerTurn + p.cpuSecPerTurn) + sandboxSeconds) / 3600;
    const sessionKeepAliveHours = (totalSessions * p.agentCoreSessionKeepAliveMinutes * 60) / 3600;
    const agentCoreMemGBHours = (activeMemHours + sessionKeepAliveHours) * 1; // 1 GB microVM
    const microVmComputeMonthly = roundUsd(
      activeCpuHours * pricing.rates.agentCoreVcpuPerHour + agentCoreMemGBHours * pricing.rates.agentCoreMemPerGBHour,
    );
    const perSessionMicroVmMonthly = roundUsd(microVmComputeMonthly + postgresMonthly);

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

function medianRun(runs) {
  return runs.toSorted((a, b) => a.ms - b.ms)[Math.floor(runs.length / 2)];
}

function measureColdWakeSuite(samples = 5) {
  const uncachedInProcess = [];
  const uncachedTcpHttp = [];
  for (let i = 0; i < samples; i++) {
    uncachedInProcess.push(
      runSubprocess("cold-wake", { listenTcp: false }, [], { NODE_COMPILE_CACHE: "", NODE_DISABLE_COMPILE_CACHE: "1" }),
    );
    uncachedTcpHttp.push(
      runSubprocess("cold-wake", { listenTcp: true }, [], { NODE_COMPILE_CACHE: "", NODE_DISABLE_COMPILE_CACHE: "1" }),
    );
  }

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
    chmodSync(cacheDir, 0o555);

    const warmedInProcess = [];
    const warmedTcpHttp = [];
    for (let i = 0; i < samples; i++) {
      warmedInProcess.push(runSubprocess("cold-wake", { listenTcp: false }, [], { NODE_COMPILE_CACHE: cacheDir }));
      warmedTcpHttp.push(runSubprocess("cold-wake", { listenTcp: true }, [], { NODE_COMPILE_CACHE: cacheDir }));
    }
    return {
      samples,
      uncachedInProcess: medianRun(uncachedInProcess),
      uncachedTcpHttp: medianRun(uncachedTcpHttp),
      buildPrewarmedInProcess: medianRun(warmedInProcess),
      buildPrewarmedTcpHttp: medianRun(warmedTcpHttp),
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

function measureHitlParkResume(opts, postgresUrl) {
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
      { agentDir, root, instanceName, park: opts.park, postgres: postgresUrl, poolMax: opts.poolMax },
      ["--expose-gc"],
    );
    // Process has exited cleanly -> 0 bytes resident compute RAM during hours/days of human wait.
    const resumes = parked.samples.map((sample, sampleIndex) =>
      runSubprocess(
        "hitl-resume",
        {
          agentDir,
          root,
          instanceName,
          sample,
          sampleIndex,
          postgres: postgresUrl,
          poolMax: opts.poolMax,
        },
        [],
      ),
    );
    const medianResume = resumes.toSorted((a, b) => a.coldResumeMs - b.coldResumeMs)[Math.floor(resumes.length / 2)];
    const totalToolExecutions = resumes.reduce((sum, r) => sum + r.toolExecutions, 0);
    return {
      parkedSessions: parked.parkedCount,
      parkWallMs: parked.parkMs,
      toolExecutionsWhileWaiting: parked.toolExecutionsWhileParking,
      residentMemoryWhileWaitingMB: 0,
      resumedSamples: resumes.length,
      coldResumeWithVerifyMs: medianResume.coldResumeMs,
      verifyApprovalInvocationsPerResume: medianResume.verifiedCount,
      toolExecutionsAcrossResumesAndReplays: totalToolExecutions,
      lostOrDuplicatedToolCalls: Math.abs(totalToolExecutions - resumes.length),
      resumeRssMB: medianResume.rssMB,
    };
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

async function runSuite(opts, postgresUrl) {
  const wake = measureColdWakeSuite(opts.quick ? 3 : 5);
  const storm = runSubprocess(
    "storm",
    {
      postgres: postgresUrl,
      tenants: opts.tenants,
      concurrency: opts.concurrency,
      churn: opts.churn,
      llmWaitMs: opts.llmWaitMs,
      poolMax: opts.poolMax,
      quick: opts.quick,
    },
    ["--expose-gc"],
  );
  const hitl = measureHitlParkResume(opts, postgresUrl);

  const lastDensity = storm.densityCurve.at(-1);
  const costModel = computeBrainVsHandsCostModel({
    marginalRssMB: lastDensity?.marginalRssMB ?? 0.36,
    baseProcessMB: wake.buildPrewarmedTcpHttp.rssMB,
  });

  return {
    meta: {
      fastagentVersion: FASTAGENT_PKG.version,
      nodeVersion: process.version,
      platform: `${process.platform}/${process.arch}`,
      cpuModel: cpus()[0]?.model ?? "unknown",
      cpuCount: cpus().length,
      totalMemoryGB: Number((totalmem() / 1_073_741_824).toFixed(1)),
      storage: postgresUrl ? "postgres" : "sqlite",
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
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.child === "cold-wake") {
    console.log(JSON.stringify(await runColdWakeChild(opts.childConfig ? JSON.parse(opts.childConfig) : {})));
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

  const report = opts.postgres
    ? await withDisposablePgSchema(opts.postgres, (scopedUrl) => runSuite(opts, scopedUrl))
    : await runSuite(opts, undefined);

  if (opts.out) {
    writeFileSync(resolve(opts.out), `${JSON.stringify(report, null, 2)}\n`);
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const wake = report.scenario1WakeUp;
  const storm = report.scenario2WakeStorm;
  const hitl = report.scenario3DeferredApproval;
  const costModel = report.scenario4BrainVsHandsCostModel;

  console.log(
    `FastAgent Always-On Benchmark (${report.meta.nodeVersion}, ${report.meta.platform}, storage=${report.meta.storage})`,
  );
  console.log(`\n[1] Wake-Up Latency (runtime only, median of ${wake.samples} runs, excludes LLM TTFT)`);
  console.log(
    `  Cold in-process (build RO cache) : ${wake.buildPrewarmedInProcess.ms} ms | RSS ${wake.buildPrewarmedInProcess.rssMB} MB`,
  );
  console.log(
    `  Cold TCP HTTP   (build RO cache) : ${wake.buildPrewarmedTcpHttp.ms} ms | RSS ${wake.buildPrewarmedTcpHttp.rssMB} MB`,
  );
  console.log(
    `  Cold in-process (uncached)       : ${wake.uncachedInProcess.ms} ms | RSS ${wake.uncachedInProcess.rssMB} MB`,
  );
  console.log(
    `  Cold TCP HTTP   (uncached)       : ${wake.uncachedTcpHttp.ms} ms | RSS ${wake.uncachedTcpHttp.rssMB} MB`,
  );
  console.log(
    `  Warm-pool tenant mount           : P50 ${storm.warmTenantMountMs.p50} ms | P95 ${storm.warmTenantMountMs.p95} ms`,
  );

  console.log(
    `\n[2] 9:00 AM Wake Storm & Density (${storm.tenants} tenants, ${storm.wakeStorm.concurrentTenants} concurrent runs)`,
  );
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
    `  Storm live peak RSS (no GC)      : ${ws.livePeakMemory.rssMB} MB (heap ${ws.livePeakMemory.heapUsedMB} MB) | post-GC settled ${ws.settledMemoryAfterStorm.rssMB} MB`,
  );
  console.log(
    `  Idempotency & Double-Texting     : ${ws.duplicateWebhookGroups}x3 retries + ${ws.doubleTextPairs} queued pairs -> ${ws.duplicateExecutions} duplicate executions`,
  );
  if (ws.pgPeakConnections !== undefined) {
    console.log(
      `  PostgreSQL pool                  : peak ${ws.pgPeakConnections}/${storm.poolMax} conns | storm xacts ${ws.pgStormTransactions} | idle heartbeat ${ws.pgIdleHeartbeatQueriesPerSec} queries/s (${ws.pgIdleHeartbeatQueries} queries / ${ws.pgIdleLeaseRowsRenewed} lease rows renewed over ${ws.pgIdleSampleSeconds}s, ${storm.tenants} tenants)`,
    );
  }
  console.log(
    `  Churn soak (${storm.churn.cycles} open->turn->close): heap delta ${storm.churn.heapDeltaMB >= 0 ? "+" : ""}${storm.churn.heapDeltaMB} MB (${storm.churn.heapBeforeMB} -> ${storm.churn.heapAfterMB} MB)`,
  );

  console.log("\n[3] Deferred Approval (HITL) Park & Cold Resume");
  console.log(
    `  Parked ${hitl.parkedSessions} awaiting_approval sessions in ${hitl.parkWallMs} ms | Tool execs while parked: ${hitl.toolExecutionsWhileWaiting} | Resident RAM: 0 MB`,
  );
  console.log(
    `  Cold process wake + verifyApproval + resume (median of ${hitl.resumedSamples}): ${hitl.coldResumeWithVerifyMs} ms | RSS ${hitl.resumeRssMB} MB | Lost/dup calls: ${hitl.lostOrDuplicatedToolCalls}`,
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
