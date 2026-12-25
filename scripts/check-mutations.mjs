#!/usr/bin/env node
/**
 * Targeted mutation check runner for FastAgent's highest-risk security and durability invariants.
 * Applies one focused single-line mutant at a time, runs its targeted unit test, verifies the mutant is killed
 * (test exits non-zero), and unconditionally restores the original file even on signal interruption.
 *
 * Usage:
 *   node scripts/check-mutations.mjs [--json]
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VITEST_BIN = resolve(REPO, "node_modules/.bin/vitest");

const MUTANTS = [
  {
    id: "lease-fence-flush",
    description: "Single-writer lease loss fence prevents zombie workspace flushes",
    file: "packages/fastagent/src/harnesses/instance-lifecycle.ts",
    find: "      leaseFenceBroken = true;\n      log.error(`[fastagent] ${error.message}: stopping its runs`);",
    replace: "      leaseFenceBroken = false;\n      log.error(`[fastagent] ${error.message}: stopping its runs`);",
    testFile: "test/unit/embedding/embedding-host.test.ts",
    testName: "skips flush on lease loss",
  },
  {
    id: "sandbox-secret-env-exclude",
    description: "Remote sandbox workspace staging excludes .env* secret files",
    file: "packages/fastagent/src/harnesses/sandbox.ts",
    find: '  return (name === ".env" || name.startsWith(".env.") || name.endsWith(".env")) && name !== ".env.example";',
    replace: "  return false;",
    testFile: "test/unit/security/sandbox-provider.test.ts",
    testName: "collectStageableFiles",
  },
  {
    id: "child-env-isolation",
    description: "Child subprocesses receive only explicitly declared secrets, never undeclared instance secrets",
    file: "packages/fastagent/src/child-env.ts",
    find: "  const declared = Object.fromEntries(\n    inputs.declared.flatMap((name) => (Object.hasOwn(held, name) ? [[name, held[name]]] : [])),\n  );",
    replace: "  const declared = held;",
    testFile: "test/unit/security/boundaries.test.ts",
    testName: "processEnvironment",
  },
  {
    id: "invoke-idempotency",
    description: "POST /v1/invoke deduplicates retries by idempotencyKey",
    file: "packages/fastagent/src/conversations.ts",
    find: "    if (request.idempotencyKey !== undefined) {",
    replace: "    if (false && request.idempotencyKey !== undefined) {",
    testFile: "test/unit/agent-api/http-api.test.ts",
    testName: "invoke",
  },
  {
    id: "approval-wake-reverify",
    description: "messages.resolve re-verifies normalized args, policy/summary, and responder authority before wake",
    file: "packages/fastagent/src/interrupts/coordinator.ts",
    find: '              if (isApprovalItem(targetItem) && resolution.action === "approve") {',
    replace: '              if (false && isApprovalItem(targetItem) && resolution.action === "approve") {',
    testFile: "test/unit/embedding/embedding-host.test.ts",
    testName: "re-verifies normalized args",
  },
  {
    id: "codemode-approval-gate",
    description: "program bindings refuse tools that require approval",
    file: "packages/fastagent/src/harnesses/assembly.ts",
    find: 'if (tool.requiresApproval !== undefined) throw new Error',
    replace: 'if (false) throw new Error',
    testFile: "test/unit/embedding/embedding-host.test.ts",
    testName: "refuses ambiguous program settings",
  },
  {
    id: "codemode-session-allowlist",
    description: "DSH checks the actual program binding against the session tool list",
    file: "packages/harness-dsh/src/tools.ts",
    find: "      checkTool(tool.name);",
    replace: "      if (!exec.parent) checkTool(tool.name);",
    testFile: "test/integration/process-and-locks/native-programs.integration.test.ts",
    testName: "to dsh programs",
  },
];

let activeRestore = undefined;
const restoreActive = () => {
  if (activeRestore !== undefined) {
    const fn = activeRestore;
    activeRestore = undefined;
    fn();
  }
};
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    restoreActive();
    process.exit(130);
  });
}

function runMutant(mutant) {
  const fullPath = resolve(REPO, mutant.file);
  const original = readFileSync(fullPath, "utf8");
  const occurrences = original.split(mutant.find).length - 1;
  if (occurrences !== 1) {
    return {
      id: mutant.id,
      status: "invalid",
      detail: `expected 1 match for mutation target in ${mutant.file}, found ${occurrences}`,
      durationMs: 0,
    };
  }

  const mutated = original.replace(mutant.find, mutant.replace);
  const t0 = performance.now();
  const reportDir = mkdtempSync(join(tmpdir(), "fa-mut-"));
  const reportFile = join(reportDir, "report.json");
  activeRestore = () => writeFileSync(fullPath, original, "utf8");
  try {
    writeFileSync(fullPath, mutated, "utf8");
    const project = mutant.testFile.startsWith("test/integration/") ? "integration" : "unit";
    const args = ["run", "--project", project, "--reporter=json", `--outputFile=${reportFile}`, mutant.testFile];
    if (mutant.testName) args.push("-t", mutant.testName);
    const res = spawnSync(VITEST_BIN, args, {
      cwd: REPO,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const durationMs = Math.round(performance.now() - t0);
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(reportFile, "utf8"));
    } catch {
      parsed = undefined;
    }
    const passedTests = typeof parsed?.numPassedTests === "number" ? parsed.numPassedTests : 0;
    const failedTests = typeof parsed?.numFailedTests === "number" ? parsed.numFailedTests : 0;
    const executedTests = passedTests + failedTests;
    if (executedTests === 0) {
      return {
        id: mutant.id,
        status: "invalid",
        detail: `executed 0 tests in ${mutant.testFile} (filter: ${mutant.testName ?? "none"})`,
        durationMs,
      };
    }
    if (res.status === 0 || failedTests === 0) {
      return {
        id: mutant.id,
        status: "survived",
        detail: `SURVIVED: ${mutant.testFile} (${mutant.testName ?? "all"}) passed (${executedTests} executed) despite removing guard`,
        durationMs,
      };
    }
    return {
      id: mutant.id,
      status: "killed",
      detail: `${mutant.description} (${failedTests}/${executedTests} executed failed)`,
      durationMs,
    };
  } finally {
    restoreActive();
    rmSync(reportDir, { recursive: true, force: true });
  }
}

const json = process.argv.includes("--json");
const results = MUTANTS.map(runMutant);
const ok = results.every((r) => r.status === "killed");

if (json) {
  console.log(JSON.stringify({ ok, killed: results.filter((r) => r.status === "killed").length, total: results.length, results }, null, 2));
} else {
  console.log(`FastAgent Targeted Mutation Checks (${results.length} invariants)`);
  for (const r of results) {
    const icon = r.status === "killed" ? "PASS (killed)" : `FAIL (${r.status})`;
    console.log(`  [${icon}] ${r.id} (${r.durationMs} ms) — ${r.detail}`);
  }
}

if (!ok) process.exit(1);
