import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { expect, it } from "vitest";

const TEST_ROOT = new URL("../", import.meta.url).pathname;
const REPO_ROOT = new URL("../../", import.meta.url).pathname;

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".tmp-")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTs(full));
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

const files = walkTs(TEST_ROOT);
const lines = files.flatMap((file) => {
  const rel = relative(TEST_ROOT, file);
  return readFileSync(file, "utf8")
    .split("\n")
    .map((line, i) => ({ file: rel, at: `${rel}:${i + 1}: ${line.trim()}`, line }));
});
const vitestLines = lines.filter(({ file }) => !file.startsWith("smoke/"));

/** How long something took (the clock read minus a start). */
const ELAPSED = /\b(?:Date|performance)\.now\(\)\s*-\s*[A-Za-z_$]/;
/** A lower bound: that the code waited. Load only lengthens a wait, so it cannot fail one. */
const LOWER_BOUND = /\.toBeGreaterThan(?:OrEqual)?\(/;
/** A fixed name beside a temp directory: in the machine's temp directory, which every test process and run shares. */
const SHARED_TEMP = /join\([A-Za-z_$.]+, "\.\.", (?:"[^"]*"|'[^']*'|`[^`$]*`)\)/;
/** A thrown error asserted without saying which: it passes for any error, the wrong one included. */
const ANY_ERROR = /(?<!\.not)\.toThrow(?:Error)?\(\)/;

const VIRTUAL_FIXTURE_TESTS = new Set(["batches.test.ts", "lookup.test.ts", "weather.test.ts"]);

it('no test bounds how long something took (AGENTS.md, "Tests")', () => {
  expect(vitestLines.filter(({ line }) => ELAPSED.test(line) && !LOWER_BOUND.test(line)).map(({ at }) => at)).toEqual(
    [],
  );
});

it("no test writes a fixed name beside its temp directory, where other tests and runs write it too (besideAgent)", () => {
  expect(vitestLines.filter(({ line }) => SHARED_TEMP.test(line)).map(({ at }) => at)).toEqual([]);
});

it('no test asserts that something fails without saying how (AGENTS.md, "Tests")', () => {
  expect(vitestLines.filter(({ line }) => ANY_ERROR.test(line)).map(({ at }) => at)).toEqual([]);
});

it("every shared *-double.ts and cli-run.ts has a parity integration test", () => {
  const doubles = readdirSync(join(TEST_ROOT, "doubles"))
    .filter((file) => file.endsWith("-double.ts"))
    .map((file) => ({
      double: `test/doubles/${file}`,
      parity: join(TEST_ROOT, "integration", "double-parity", file.replace(/\.ts$/, ".integration.test.ts")),
    }));
  doubles.push({
    double: "test/doubles/cli-run.ts",
    parity: join(TEST_ROOT, "integration", "double-parity", "cli-run-parity.integration.test.ts"),
  });
  const missing = doubles
    .filter(({ parity }) => !existsSync(parity))
    .map(({ double, parity }) => `${double} → ${relative(REPO_ROOT, parity)}`);
  expect(missing).toEqual([]);
});

it("no comment or test references a deleted *.test.ts file", () => {
  const present = new Set(files.map((file) => basename(file)));
  const ghosts: string[] = [];
  for (const { at, line } of lines) {
    for (const match of line.matchAll(/(?<![.\w-])([a-z0-9][a-z0-9-]*(?:\.integration)?\.test\.ts)\b/g)) {
      const name = match[1] as string;
      if (!present.has(name) && !VIRTUAL_FIXTURE_TESTS.has(name)) ghosts.push(`${at} (${name})`);
    }
  }
  expect(ghosts).toEqual([]);
});

it("every top-level CLI command in packages/fastagent/src/cli/program.ts and core subcommands have CLI tests", () => {
  const program = readFileSync(join(REPO_ROOT, "packages/fastagent/src/cli/program.ts"), "utf8");
  const list = /const specs: readonly CommandSpec\[] = \[([\s\S]*?)];/.exec(program)?.[1] ?? "";
  const commands = list
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  expect(commands.length).toBeGreaterThanOrEqual(8);

  const testCorpus = files
    .filter((file) => file.endsWith(".test.ts"))
    .map((file) => readFileSync(file, "utf8"))
    .join("\n");
  const uncovered = commands.filter(
    (cmd) =>
      !new RegExp(
        `(?:runInProcess|run|spawnCli|whileRunning|cliInit|cli)\\(\\s*\\[\\s*(?:"-C"\\s*,\\s*[^,\\]]+,\\s*)?"${cmd}"`,
      ).test(testCorpus),
  );
  expect(uncovered).toEqual([]);

  const subcommands: Array<[string, string]> = [
    ["deploy", "init"],
    ["deploy", "check"],
    ["remote", "list"],
    ["remote", "add"],
    ["remote", "remove"],
    ["remote", "default"],
    ["session", "list"],
    ["session", "export"],
    ["interrupt", "list"],
    ["interrupt", "approve"],
    ["interrupt", "deny"],
    ["interrupt", "submit"],
  ];
  const uncoveredSubs = subcommands.filter(
    ([group, sub]) =>
      !new RegExp(
        `(?:runInProcess|run|spawnCli|whileRunning)\\(\\s*\\[\\s*(?:"-C"\\s*,\\s*[^,\\]]+,\\s*)?"${group}"\\s*,\\s*"${sub}"`,
      ).test(testCorpus),
  );
  expect(uncoveredSubs).toEqual([]);
});

it("test suite never imports retired @earendil-works/pi-schema", () => {
  const offenders = lines
    .filter(({ file, line }) => !file.startsWith("guards/") && line.includes("@earendil-works/pi-schema"))
    .map(({ at }) => at);
  expect(offenders).toEqual([]);
});

it("unit tests never import from test/integration/ (shared fixtures belong in test/fixtures/)", () => {
  const offenders = lines
    .filter(({ file, line }) => file.startsWith("unit/") && /from\s+["'][^"']*\/integration\//.test(line))
    .map(({ at }) => at);
  expect(offenders).toEqual([]);
});

it("CLI unit tests use runInProcess instead of manually spying on process.cwd or console.log", () => {
  const offenders = lines
    .filter(
      ({ file, line }) =>
        file.startsWith("unit/cli/") &&
        /vi\.spyOn\(\s*(?:process\s*,\s*["']cwd["']|console\s*,\s*["']log["'])\s*\)/.test(line),
    )
    .map(({ at }) => at);
  expect(offenders).toEqual([]);
});

const APPROVED_PROCESS_ENV_FILES = new Set(["packages/fastagent/src/process-env.ts"]);

function stripTsComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " ")).replace(/(?<!:)\/\/[^\n]*/g, "");
}

function walkPackageSources(): string[] {
  const packagesDir = join(REPO_ROOT, "packages");
  const out: string[] = [];
  for (const pkg of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!pkg.isDirectory()) continue;
    const srcDir = join(packagesDir, pkg.name, "src");
    if (!existsSync(srcDir)) continue;
    for (const file of walkTs(srcDir)) {
      if (file.includes("/scaffold/templates/")) continue;
      out.push(file);
    }
  }
  return out;
}

const packageSources = walkPackageSources().map((file) => {
  const raw = readFileSync(file, "utf8");
  return {
    rel: relative(REPO_ROOT, file),
    raw,
    code: stripTsComments(raw),
  };
});

it("direct process.env access is restricted to approved boundary decoders", () => {
  const offenders = packageSources.flatMap(({ rel, code }) => {
    if (APPROVED_PROCESS_ENV_FILES.has(rel)) return [];
    return code
      .split("\n")
      .flatMap((line, i) => (/\bprocess\.env\b/.test(line) ? [`${rel}:${i + 1}: ${line.trim()}`] : []));
  });
  expect(offenders).toEqual([]);
});

it("runtime harness and sandbox modules never call event-loop-blocking spawnSync", () => {
  const guardedPrefixes = ["packages/fastagent/src/harnesses/", "packages/harness-dsh/src/"];
  const offenders = packageSources
    .filter(({ rel }) => guardedPrefixes.some((prefix) => rel.startsWith(prefix)))
    .flatMap(({ rel, code }) =>
      code.split("\n").flatMap((line, i) => (/\bspawnSync\b/.test(line) ? [`${rel}:${i + 1}: ${line.trim()}`] : [])),
    );
  expect(offenders).toEqual([]);
});

it("source files contain no silent empty catch blocks", () => {
  const offenders = packageSources.flatMap(({ rel, raw }) =>
    [...raw.matchAll(/\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/g)].map((match) => {
      const lineNo = raw.slice(0, match.index ?? 0).split("\n").length;
      return `${rel}:${lineNo}: ${match[0]}`;
    }),
  );
  expect(offenders).toEqual([]);
});

it("source files never read host ~/.pi/agent state", () => {
  const offenders = packageSources.flatMap(({ rel, code }) =>
    code.split("\n").flatMap((line, i) => (/\.pi\/agent\b/.test(line) ? [`${rel}:${i + 1}: ${line.trim()}`] : [])),
  );
  expect(offenders).toEqual([]);
});

it("CLI modules never import blocking readline prompts", () => {
  const offenders = packageSources
    .filter(({ rel }) => rel.startsWith("packages/fastagent/src/cli/"))
    .flatMap(({ rel, code }) =>
      code
        .split("\n")
        .flatMap((line, i) => (/["'](?:node:)?readline(?:\/promises)?["']/.test(line) ? [`${rel}:${i + 1}`] : [])),
    );
  expect(offenders).toEqual([]);
});

it("Effect finalizers never invoke Effect.orDie (finalizer defects mask body errors in Effect 4)", () => {
  const offenders = packageSources.flatMap(({ rel, code }) => {
    const hits: string[] = [];
    for (const match of code.matchAll(/\bEffect\.(?:addFinalizer|acquireRelease)\s*\(/g)) {
      const start = match.index ?? 0;
      const snippet = code.slice(start, start + 600);
      if (/\bEffect\.orDie\b/.test(snippet)) {
        const lineNo = code.slice(0, start).split("\n").length;
        hits.push(`${rel}:${lineNo}`);
      }
    }
    return hits;
  });
  expect(offenders).toEqual([]);
});

it("test files never deep-import effect/internal/*", () => {
  const offenders = lines
    .filter(({ file, line }) => !file.startsWith("guards/") && /["']effect\/internal\//.test(line))
    .map(({ at }) => at);
  expect(offenders).toEqual([]);
});

it("docs/, docs/zh-CN/, and docs/ja/ stay in exact mirror parity and every guide is indexed in README.md", () => {
  const docsDir = join(REPO_ROOT, "docs");
  const enFiles = readdirSync(docsDir)
    .filter((name) => name.endsWith(".md"))
    .toSorted();
  const enIndex = readFileSync(join(docsDir, "README.md"), "utf8");
  const unindexedEn = enFiles.filter((name) => name !== "README.md" && !enIndex.includes(`(${name})`));
  expect(unindexedEn).toEqual([]);

  for (const locale of ["zh-CN", "ja"] as const) {
    const localeDir = join(docsDir, locale);
    const localeFiles = readdirSync(localeDir)
      .filter((name) => name.endsWith(".md"))
      .toSorted();
    expect(localeFiles, `docs/${locale}`).toEqual(enFiles);

    const localeIndex = readFileSync(join(localeDir, "README.md"), "utf8");
    const unindexed = localeFiles.filter((name) => name !== "README.md" && !localeIndex.includes(`(${name})`));
    expect(unindexed, `docs/${locale}/README.md`).toEqual([]);
  }

  const llmsTxt = readFileSync(join(REPO_ROOT, "llms.txt"), "utf8");
  const missingInLlms = enFiles.filter((name) => name !== "README.md" && !llmsTxt.includes(`docs/${name}`));
  expect(missingInLlms, "llms.txt").toEqual([]);

  const missingLangSwitch: string[] = [];
  const overlongDescriptions: string[] = [];
  for (const dir of [docsDir, join(docsDir, "zh-CN"), join(docsDir, "ja")]) {
    for (const name of enFiles) {
      const full = join(dir, name);
      const rel = relative(REPO_ROOT, full);
      const content = readFileSync(full, "utf8");
      if (!content.includes("English") || !content.includes("简体中文") || !content.includes("日本語")) {
        missingLangSwitch.push(rel);
      }
      const fm = /^---\n([\s\S]*?)\n---/.exec(content)?.[1] ?? "";
      const desc = /^description:\s*"?(.+?)"?$/m.exec(fm)?.[1] ?? "";
      if (desc.length === 0 || desc.length > 160) {
        overlongDescriptions.push(`${rel} (${desc.length} chars)`);
      }
    }
  }
  expect(missingLangSwitch, "trilingual language switcher").toEqual([]);
  expect(overlongDescriptions, "frontmatter description <= 160 chars").toEqual([]);
});

it("every public package.json#exports subpath is documented in docs/api-reference.md, docs/zh-CN/api-reference.md, and docs/ja/api-reference.md", () => {
  const internalSubpaths = new Set(["./package.json", "./internal", "./run-cli", "./provider"]);
  const publicSpecs = ["client", "fastagent", "create-fastagent", "harness-dsh"].flatMap((dir) => {
    const manifest = JSON.parse(readFileSync(join(REPO_ROOT, "packages", dir, "package.json"), "utf8")) as {
      name: string;
      exports?: Record<string, unknown>;
    };
    const keys = Object.keys(manifest.exports ?? {});
    if (keys.length === 0) return [manifest.name];
    return keys
      .filter((key) => !internalSubpaths.has(key) && !key.includes("*"))
      .map((key) => (key === "." ? manifest.name : `${manifest.name}/${key.slice(2)}`));
  });

  for (const docPath of ["docs/api-reference.md", "docs/zh-CN/api-reference.md", "docs/ja/api-reference.md"]) {
    const content = readFileSync(join(REPO_ROOT, docPath), "utf8");
    const missing = publicSpecs.filter((spec) => !content.includes(`\`${spec}\``));
    expect(missing, docPath).toEqual([]);
  }
});

it("unit tests reuse test/doubles/scripted-agent.ts instead of casting hand-rolled Agent mocks", () => {
  const handRolledAgentCast =
    /\bas\s+(?:unknown|any)\s+as\s+(?:(?:Protocol|Remote|Local)?Agent\b|Parameters<\s*typeof\s+(?:a2a|agUi|uiMessageStream)Handler\s*>)/;
  const offenders = lines
    .filter(({ file, line }) => file.startsWith("unit/") && handRolledAgentCast.test(line))
    .map(({ at }) => at);
  expect(offenders).toEqual([]);
});

const GRANDFATHERED_SMALL_UNIT_FILES = new Set([
  "unit/agent-api/durable-agent.test.ts",
  "unit/agent-api/http.test.ts",
  "unit/agent-api/invoke-stream.test.ts",
  "unit/agent-api/protocols.test.ts",
  "unit/agentcore/agentcore.test.ts",
  "unit/cli/cli-auth-login.test.ts",
  "unit/cli/cli-deploy.test.ts",
  "unit/cli/cli-kernel.test.ts",
  "unit/definition/env.test.ts",
  "unit/definition/init.test.ts",
  "unit/definition/instance-location.test.ts",
  "unit/deploy/deploy-container.test.ts",
  "unit/deploy/deploy-preflight.test.ts",
  "unit/embedding/built-package.test.ts",
  "unit/embedding/embedding.test.ts",
  "unit/security/auth.test.ts",
  "unit/security/mcp-client.test.ts",
  "unit/security/mcp-config.test.ts",
  "unit/security/proxy.test.ts",
]);

it("new unit test files contain at least 8 tests (append smaller additions to existing domain files to avoid fork cold-import cost)", () => {
  const offenders = files
    .map((file) => relative(TEST_ROOT, file))
    .filter((rel) => rel.startsWith("unit/") && rel.endsWith(".test.ts") && !GRANDFATHERED_SMALL_UNIT_FILES.has(rel))
    .flatMap((rel) => {
      const content = readFileSync(join(TEST_ROOT, rel), "utf8");
      const count = (content.match(/\b(?:it|test)(?:\.(?:effect|live|prop|each|scoped))?\s*\(/g) ?? []).length;
      return count < 8 ? [`${rel} (${count} tests; append to an existing domain file unless >= 8 tests)`] : [];
    });
  expect(offenders).toEqual([]);
});

it("repository contains no committed process artifacts (*_PLAN.md, HANDOFF*.md, PROGRESS*.md, SCRATCH*.md)", () => {
  const processArtifact = /(?:^|[_-])(?:PLAN|HANDOFF|PROGRESS|SCRATCH)\.md$/i;
  const walkMarkdown = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walkMarkdown(full));
      else if (entry.name.endsWith(".md") && processArtifact.test(entry.name)) out.push(relative(REPO_ROOT, full));
    }
    return out;
  };
  expect(walkMarkdown(REPO_ROOT)).toEqual([]);
});

it("benchmark DEFINITION_FORMAT matches definition.ts and cost model presets stay synced with localized docs", async () => {
  const defSource = readFileSync(join(REPO_ROOT, "packages/fastagent/src/definition/definition.ts"), "utf8");
  const expectedFormat = Number(/export const DEFINITION_FORMAT = (\d+);/.exec(defSource)?.[1]);
  const sharedBench = (await import(join(REPO_ROOT, "scripts/bench-shared.mjs"))) as { DEFINITION_FORMAT: number };
  expect(sharedBench.DEFINITION_FORMAT).toBe(expectedFormat);

  const benchMod = (await import(join(REPO_ROOT, "scripts/bench-always-on.mjs"))) as {
    computeBrainVsHandsCostModel: (
      measured?: { marginalRssMB?: number; baseProcessMB?: number },
      options?: { agentCoreInteractiveKeepAliveMinutes?: number },
    ) => {
      presets: readonly {
        id: string;
        monthlyCostUSD: {
          perTenantAlwaysOnContainer: number | null;
          perSessionMicroVM: number;
          fastagentBrainPlusHands: { total: number };
        };
      }[];
    };
  };

  const defaults = benchMod.computeBrainVsHandsCostModel();
  const shortKeepAlive = benchMod.computeBrainVsHandsCostModel(undefined, { agentCoreInteractiveKeepAliveMinutes: 1 });
  expect(shortKeepAlive.presets[0]!.monthlyCostUSD.perSessionMicroVM).toBeLessThan(
    defaults.presets[0]!.monthlyCostUSD.perSessionMicroVM,
  );

  const enDoc = readFileSync(join(REPO_ROOT, "docs/benchmarks.md"), "utf8");
  const zhDoc = readFileSync(join(REPO_ROOT, "docs/zh-CN/benchmarks.md"), "utf8");
  const jaDoc = readFileSync(join(REPO_ROOT, "docs/ja/benchmarks.md"), "utf8");
  for (const preset of defaults.presets) {
    const fa = Math.round(preset.monthlyCostUSD.fastagentBrainPlusHands.total);
    const vm = Math.round(preset.monthlyCostUSD.perSessionMicroVM);
    expect(enDoc).toContain(`**$${fa} / mo**`);
    expect(enDoc).toContain(`**$${vm} / mo**`);
    expect(zhDoc).toContain(`**$${fa} / 月**`);
    expect(zhDoc).toContain(`**$${vm} / 月**`);
    expect(jaDoc).toContain(`**$${fa} / 月**`);
    expect(jaDoc).toContain(`**$${vm} / 月**`);
  }
});
