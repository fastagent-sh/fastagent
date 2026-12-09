#!/usr/bin/env node
/**
 * Repeatable cold-start, memory, and multi-agent density benchmark for `@fastagent-sh/fastagent`.
 * Runs hermetically with a zero-dependency local faux model provider (zero external network).
 *
 * Usage:
 *   node scripts/bench.mjs [--json] [--out <file>] [--compare <baseline.json>] [--budget]
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEFINITION_FORMAT,
  FASTAGENT_DIST,
  FASTAGENT_INTERNAL,
  FASTAGENT_PKG,
  REPO,
  createBenchProvider,
  requireValue,
  roundMs,
  settledMemory,
} from "./bench-shared.mjs";

/** Tight regression budgets calibrated for bundled dist/ with CI runner headroom. */
const DEFAULT_BUDGETS = {
  importMs: 300,
  importRssMB: 65,
  coldOpenMs: 900,
  coldOpenRssMB: 150,
  burst20HeapDeltaMB: 25,
  perInstanceHeapMB: 5,
};

function parseArgs(argv) {
  const opts = { json: false, budget: false, out: undefined, compare: undefined, child: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") opts.json = true;
    else if (arg === "--budget") opts.budget = true;
    else if (arg === "--out") opts.out = requireValue(argv, ++i, arg);
    else if (arg === "--compare") opts.compare = requireValue(argv, ++i, arg);
    else if (arg === "--child") opts.child = requireValue(argv, ++i, arg);
    else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return opts;
}

function createBenchDefinition(defineDefinition, dir) {
  let seq = 0;
  const provider = createBenchProvider(async (context) => {
    const last = context.messages.at(-1);
    if (last?.role === "toolResult") return { text: "done" };
    seq += 1;
    return { toolCall: { id: `tc_${seq}`, name: "echo", args: { value: "ok" } } };
  });

  return defineDefinition({
    format: DEFINITION_FORMAT,
    builtWith: FASTAGENT_PKG.version,
    name: "bench-agent",
    version: "0.0.0",
    dir,
    config: {
      model: "bench/bench-1",
      codingTools: false,
      providers: [provider],
    },
    registry: {
      tools: [
        {
          file: "src/tools/echo.mjs",
          name: "echo",
          value: {
            name: "echo",
            description: "Echo a payload",
            parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
            async execute(args) {
              return { output: [{ type: "text", text: `echo:${String(args.value ?? "")}` }] };
            },
          },
        },
      ],
    },
  });
}

async function runImportProbe() {
  const t0 = performance.now();
  await import(pathToFileURL(FASTAGENT_DIST).href);
  const elapsed = performance.now() - t0;
  const mem = settledMemory();
  return { ms: roundMs(elapsed), ...mem };
}

async function runLifecycleProbe() {
  const base = mkdtempSync(join(tmpdir(), "fa-bench-"));
  try {
    const agentDir = join(base, "agent");
    const root = join(base, "root-0");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(root, { recursive: true });
    writeFileSync(join(agentDir, "SYSTEM.md"), "You are a benchmark agent.\n");

    const t0 = performance.now();
    const [{ openAgent }, { defineDefinition }] = await Promise.all([
      import(pathToFileURL(FASTAGENT_DIST).href),
      import(pathToFileURL(FASTAGENT_INTERNAL).href),
    ]);
    const definition = createBenchDefinition(defineDefinition, agentDir);
    const agent = await openAgent(definition, { root });
    const service = await agent.serve({ apiKeys: ["bench-key"] });
    const infoRes = await service.fetch(
      new Request("http://127.0.0.1/v1/agent", { headers: { authorization: "Bearer bench-key" } }),
    );
    if (infoRes.status !== 200) throw new Error(`GET /v1/agent returned ${infoRes.status}`);
    const coldOpenMs = roundMs(performance.now() - t0);
    const idleMem = settledMemory();

    // Single streamed turn (1 tool round + final answer).
    const session = await agent.sessions.create();
    const tTurn0 = performance.now();
    for await (const _ev of agent.messages.stream({ sessionId: session.id, content: "turn-0" })) {
      // consume stream
    }
    const singleTurnMs = roundMs(performance.now() - tTurn0);
    const afterSingleMem = settledMemory();

    // 20-turn tool burst in the same session.
    const tBurst0 = performance.now();
    for (let i = 1; i <= 20; i++) {
      const msg = await agent.messages.send({ sessionId: session.id, content: `burst-${i}` }, { wait: 30 });
      if (msg.status !== "completed") throw new Error(`Burst turn ${i} ended with ${msg.status}`);
    }
    const burst20Ms = roundMs(performance.now() - tBurst0);
    const afterBurstMem = settledMemory();

    await service.close();
    await agent.close();

    // Multi-agent host density: 10 independent tenant instances sharing one compiled definition in one Node process.
    const beforeDensityMem = settledMemory();
    const tDensity0 = performance.now();
    const agents = [];
    for (let i = 1; i <= 10; i++) {
      const instRoot = join(base, `root-${i}`);
      mkdirSync(instRoot, { recursive: true });
      agents.push(await openAgent(definition, { name: `tenant-${i}`, root: instRoot }));
    }
    const densityOpenMs = roundMs(performance.now() - tDensity0);
    const afterDensityMem = settledMemory();
    for (const a of agents) await a.close();

    return {
      coldOpen: { ms: coldOpenMs, ...idleMem },
      singleTurn: { ms: singleTurnMs, ...afterSingleMem },
      burst20: {
        ms: burst20Ms,
        ...afterBurstMem,
        heapDeltaMB: Number((afterBurstMem.heapUsedMB - afterSingleMem.heapUsedMB).toFixed(2)),
      },
      density10: {
        ms: densityOpenMs,
        ...afterDensityMem,
        perInstanceHeapMB: Number(((afterDensityMem.heapUsedMB - beforeDensityMem.heapUsedMB) / 10).toFixed(2)),
        perInstanceRssMB: Number(((afterDensityMem.rssMB - beforeDensityMem.rssMB) / 10).toFixed(2)),
      },
    };
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

function runSubprocess(mode) {
  const scriptPath = fileURLToPath(import.meta.url);
  const stdout = execFileSync(process.execPath, ["--expose-gc", scriptPath, "--child", mode], {
    cwd: REPO,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  return JSON.parse(stdout.trim());
}

function evaluateBudgets(report) {
  const checks = [
    ["import.ms", report.import.ms, DEFAULT_BUDGETS.importMs, "ms"],
    ["import.rssMB", report.import.rssMB, DEFAULT_BUDGETS.importRssMB, "MB"],
    ["coldOpen.ms", report.coldOpen.ms, DEFAULT_BUDGETS.coldOpenMs, "ms"],
    ["coldOpen.rssMB", report.coldOpen.rssMB, DEFAULT_BUDGETS.coldOpenRssMB, "MB"],
    ["burst20.heapDeltaMB", report.burst20.heapDeltaMB, DEFAULT_BUDGETS.burst20HeapDeltaMB, "MB"],
    ["density10.perInstanceHeapMB", report.density10.perInstanceHeapMB, DEFAULT_BUDGETS.perInstanceHeapMB, "MB"],
  ];
  const failures = checks
    .filter(([, actual, limit]) => actual > limit)
    .map(([metric, actual, limit, unit]) => `${metric}: ${actual}${unit} > budget ${limit}${unit}`);
  return { ok: failures.length === 0, failures };
}

function formatComparison(current, base) {
  const pairs = [
    ["import.ms", current.import.ms, base.import?.ms, "ms"],
    ["import.rssMB", current.import.rssMB, base.import?.rssMB, "MB"],
    ["coldOpen.ms", current.coldOpen.ms, base.coldOpen?.ms, "ms"],
    ["coldOpen.rssMB", current.coldOpen.rssMB, base.coldOpen?.rssMB, "MB"],
    ["singleTurn.ms", current.singleTurn.ms, base.singleTurn?.ms, "ms"],
    ["burst20.ms", current.burst20.ms, base.burst20?.ms, "ms"],
    ["burst20.heapDeltaMB", current.burst20.heapDeltaMB, base.burst20?.heapDeltaMB, "MB"],
    ["density10.ms", current.density10.ms, base.density10?.ms, "ms"],
    ["density10.perInstanceHeapMB", current.density10.perInstanceHeapMB, base.density10?.perInstanceHeapMB, "MB"],
  ];
  return pairs.map(([metric, cur, prev, unit]) => {
    if (typeof prev !== "number") return { metric, current: cur, baseline: null, delta: null, unit };
    const delta = Number((cur - prev).toFixed(2));
    return { metric, current: cur, baseline: prev, delta, unit };
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.child === "import") {
    console.log(JSON.stringify(await runImportProbe()));
    return;
  }
  if (opts.child === "lifecycle") {
    console.log(JSON.stringify(await runLifecycleProbe()));
    return;
  }

  const importResult = runSubprocess("import");
  const lifecycle = runSubprocess("lifecycle");
  const report = {
    nodeVersion: process.version,
    platform: `${process.platform}/${process.arch}`,
    timestamp: new Date().toISOString(),
    import: importResult,
    ...lifecycle,
  };

  const budgetResult = opts.budget ? evaluateBudgets(report) : undefined;
  const comparison = opts.compare
    ? formatComparison(report, JSON.parse(readFileSync(resolve(opts.compare), "utf8")))
    : undefined;

  if (opts.out) {
    writeFileSync(resolve(opts.out), `${JSON.stringify(report, null, 2)}\n`);
  }

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          ...report,
          ...(comparison === undefined ? {} : { comparison }),
          ...(budgetResult === undefined ? {} : { budget: budgetResult }),
        },
        null,
        2,
      ),
    );
  } else {
    console.log(`FastAgent Benchmark (${report.nodeVersion}, ${report.platform})`);
    console.log(
      `  import       : ${report.import.ms} ms | RSS ${report.import.rssMB} MB | Heap ${report.import.heapUsedMB} MB`,
    );
    console.log(
      `  coldOpen     : ${report.coldOpen.ms} ms | RSS ${report.coldOpen.rssMB} MB | Heap ${report.coldOpen.heapUsedMB} MB`,
    );
    console.log(
      `  singleTurn   : ${report.singleTurn.ms} ms | RSS ${report.singleTurn.rssMB} MB | Heap ${report.singleTurn.heapUsedMB} MB`,
    );
    console.log(
      `  burst20      : ${report.burst20.ms} ms | RSS ${report.burst20.rssMB} MB | Heap ${report.burst20.heapUsedMB} MB (delta ${report.burst20.heapDeltaMB} MB)`,
    );
    console.log(
      `  density10    : ${report.density10.ms} ms | RSS ${report.density10.rssMB} MB (${report.density10.perInstanceRssMB} MB/inst) | Heap ${report.density10.heapUsedMB} MB (${report.density10.perInstanceHeapMB} MB/inst)`,
    );
    if (comparison !== undefined) {
      console.log("\nComparison vs baseline:");
      for (const row of comparison) {
        const sign = row.delta !== null && row.delta > 0 ? "+" : "";
        console.log(
          `  ${row.metric.padEnd(28)} ${row.current}${row.unit} (base: ${row.baseline ?? "n/a"}, delta: ${row.delta === null ? "n/a" : `${sign}${row.delta}${row.unit}`})`,
        );
      }
    }
    if (budgetResult !== undefined) {
      if (budgetResult.ok) console.log("\nBudget check: PASSED");
      else {
        console.error("\nBudget check: FAILED");
        for (const f of budgetResult.failures) console.error(`  - ${f}`);
      }
    }
  }

  if (budgetResult !== undefined && !budgetResult.ok) {
    process.exit(1);
  }
}

await main();
