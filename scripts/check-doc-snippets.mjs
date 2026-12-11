#!/usr/bin/env node
/**
 * Extract fenced ```ts blocks importing `@fastagent-sh/*` from Markdown docs and type-check them
 * against the workspace source declarations using `effect-tsgo` so doc code examples cannot drift
 * from the real TypeScript API contracts.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, relative, resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "..");

function collectMarkdownFiles(entry) {
  const full = resolve(repoRoot, entry);
  const info = statSync(full, { throwIfNoEntry: false });
  if (!info) return [];
  if (info.isFile()) return extname(full) === ".md" ? [full] : [];
  const out = [];
  for (const dirent of readdirSync(full, { withFileTypes: true })) {
    if (dirent.name === "node_modules" || dirent.name === "dist") continue;
    const child = join(full, dirent.name);
    if (dirent.isDirectory()) out.push(...collectMarkdownFiles(child));
    else if (dirent.isFile() && extname(dirent.name) === ".md") out.push(child);
  }
  return out.sort();
}

function collectPackageReadmes() {
  const packagesDir = resolve(repoRoot, "packages");
  const out = [];
  for (const dirent of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!dirent.isDirectory() || dirent.name === "fastagent") continue;
    const candidate = join(packagesDir, dirent.name, "README.md");
    if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) out.push(candidate);
  }
  return out.sort();
}

/** Extract fenced ```ts / ```typescript blocks from a Markdown file with 1-based start line numbers. */
function extractTsBlocks(markdown) {
  const lines = markdown.split("\n");
  const blocks = [];
  let active = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!active) {
      const open = /^(\s*)(`{3,})(ts|typescript)\b/.exec(line);
      if (open) {
        active = { indent: open[1].length, fence: open[2], startLine: i + 2, lines: [] };
      }
      continue;
    }
    const close = new RegExp(`^\\s*\`{${active.fence.length},}\\s*$`);
    if (close.test(line)) {
      const dedented = active.lines
        .map((l) => (active.indent > 0 && l.startsWith(" ".repeat(active.indent)) ? l.slice(active.indent) : l))
        .join("\n");
      blocks.push({ startLine: active.startLine, code: dedented });
      active = null;
    } else {
      active.lines.push(line);
    }
  }
  return blocks;
}

const files = [
  ...new Set([
    ...collectMarkdownFiles("README.md"),
    ...collectMarkdownFiles("README.zh-CN.md"),
    ...collectMarkdownFiles("README.ja.md"),
    ...collectMarkdownFiles("docs"),
    ...collectPackageReadmes(),
  ]),
].sort();

const snippets = [];
for (const file of files) {
  const rel = relative(repoRoot, file);
  const md = readFileSync(file, "utf8");
  for (const block of extractTsBlocks(md)) {
    // Only check blocks that import `@fastagent-sh/*` (the public API surface we guarantee compiles).
    if (!/from\s+["']@fastagent-sh\//.test(block.code)) continue;
    snippets.push({ file: rel, startLine: block.startLine, code: block.code });
  }
}

const workDir = mkdtempSync(join(tmpdir(), "fa-doc-snippets-"));
try {
  // Place snippets two levels deep (`a/b/`) so relative doc imports (`./`, `../`, `../../`) resolve inside `workDir`.
  const snippetsDir = join(workDir, "a", "b");
  mkdirSync(join(snippetsDir, "dist"), { recursive: true });
  mkdirSync(join(workDir, "lib"), { recursive: true });
  mkdirSync(join(workDir, "a", "lib"), { recursive: true });
  mkdirSync(join(workDir, "a", "src", "tools"), { recursive: true });
  writeFileSync(join(workDir, "package.json"), JSON.stringify({ name: "doc-snippets", private: true, type: "module" }));

  const defStub =
    'import type { AgentDefinition } from "@fastagent-sh/fastagent";\ndeclare const def: AgentDefinition;\nexport default def;\n';
  const batchesStub = "export function batchCount(items: number, size: number): number { return Math.ceil(items / size); }\n";
  const toolStub =
    'import type { PortableTool } from "@fastagent-sh/fastagent";\ndeclare const tool: PortableTool;\nexport default tool;\n';
  const factoryStub =
    'import type { Needs, PortableTool } from "@fastagent-sh/fastagent";\ndeclare const factory: Needs<PortableTool>;\nexport default factory;\n';
  writeFileSync(join(snippetsDir, "dist", "index.d.ts"), defStub);
  writeFileSync(join(workDir, "lib", "batches.ts"), batchesStub);
  writeFileSync(join(workDir, "a", "lib", "batches.ts"), batchesStub);
  writeFileSync(join(workDir, "a", "src", "tools", "plan-batches.ts"), toolStub);
  writeFileSync(join(snippetsDir, "workspace-metrics.ts"), factoryStub);

  // Ambient globals & fictional bare-specifier module stubs (no top-level import/export so `declare module` is ambient).
  const ambientDts = `
declare const vault: { read(key: string): string };
declare const sharedPg: import("@fastagent-sh/fastagent").SharedPostgresDatabase;
declare const session: import("@fastagent-sh/fastagent/harness").SandboxSession;
declare const definition: import("@fastagent-sh/fastagent").AgentDefinition;
declare const agent: import("@fastagent-sh/fastagent").LocalAgent;
declare const iam: { getRoles(responder: string): Promise<Set<string>> };
declare const freezeWindow: { isActive(): Promise<boolean> };
declare const webhookEventId: string;
declare const tenantSecrets: { anthropic: string };
declare const key: string;
declare const s3SyncDown: (remote: string, local: string) => Promise<void>;
declare const s3SyncUp: (local: string, remote: string) => Promise<void>;
declare const fetchIssues: (apiKey: string, team: string) => Promise<string>;
declare const authenticateUser: (req: Request) => Promise<{ id: string }>;
interface Env {
  SANDBOX_GATEWAY_TOKEN: string;
  SANDBOX_DO: {
    idFromName(name: string): string;
    get(id: string): import("@fastagent-sh/fastagent/sandboxes/cloudflare").CloudflareContainerLike;
  };
}

declare module "@acme/*" {
  const def: import("@fastagent-sh/fastagent").AgentDefinition;
  export default def;
}
declare module "vitest" {
  export function it(name: string, fn: () => unknown): void;
  export function expect(actual: unknown): {
    toBeUndefined(): void;
    toMatchObject(expected: unknown): void;
  };
}
`;
  writeFileSync(join(workDir, "ambient.d.ts"), ambientDts);

  const metaByName = new Map();
  snippets.forEach((snippet, idx) => {
    const name = `snippet-${String(idx).padStart(3, "0")}.ts`;
    metaByName.set(name, snippet);
    writeFileSync(join(snippetsDir, name), `${snippet.code}\n`);
  });

  const tsconfig = {
    compilerOptions: {
      target: "ES2025",
      module: "NodeNext",
      moduleResolution: "NodeNext",
      customConditions: ["@fastagent-sh/source"],
      strict: true,
      noEmit: true,
      allowImportingTsExtensions: true,
      verbatimModuleSyntax: true,
      erasableSyntaxOnly: true,
      skipLibCheck: true,
      types: ["node"],
      typeRoots: [join(repoRoot, "node_modules/@types")],
      paths: {
        "@fastagent-sh/fastagent": [join(repoRoot, "packages/fastagent/src/index.ts")],
        "@fastagent-sh/fastagent/harness": [join(repoRoot, "packages/fastagent/src/harness.ts")],
        "@fastagent-sh/fastagent/agentcore": [join(repoRoot, "packages/fastagent/src/agentcore.ts")],
        "@fastagent-sh/fastagent/sandboxes/*": [join(repoRoot, "packages/fastagent/src/sandboxes/*.ts")],
        "@fastagent-sh/client": [join(repoRoot, "packages/client/src/index.ts")],
        "@fastagent-sh/client/auth": [join(repoRoot, "packages/client/src/auth.ts")],
        "@fastagent-sh/client/agent-api": [join(repoRoot, "packages/client/src/agent-api.ts")],
        "@fastagent-sh/client/http/contract": [join(repoRoot, "packages/client/src/http/contract.ts")],
        "@fastagent-sh/client/stream": [join(repoRoot, "packages/client/src/stream.ts")],
        "@fastagent-sh/client/ui-stream": [join(repoRoot, "packages/client/src/ui-stream.ts")],
        "@fastagent-sh/client/ag-ui": [join(repoRoot, "packages/client/src/ag-ui.ts")],
        "@fastagent-sh/client/a2a": [join(repoRoot, "packages/client/src/a2a.ts")],
        "@fastagent-sh/client/agentcore": [join(repoRoot, "packages/client/src/agentcore.ts")],
        "@fastagent-sh/harness-dsh": [join(repoRoot, "packages/harness-dsh/src/index.ts")],
      },
    },
    include: ["ambient.d.ts", "a/b/snippet-*.ts"],
  };
  writeFileSync(join(workDir, "tsconfig.json"), JSON.stringify(tsconfig, null, 2));

  const tsgoBin = join(
    repoRoot,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "effect-tsgo.cmd" : "effect-tsgo",
  );
  try {
    execFileSync(tsgoBin, ["tsc", "--noEmit", "-p", join(workDir, "tsconfig.json")], {
      cwd: repoRoot,
      encoding: "utf8",
      shell: process.platform === "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    console.log(`Checked ${snippets.length} TypeScript documentation snippets.`);
  } catch (error) {
    const rawOut = `${error.stdout ?? ""}\n${error.stderr ?? ""}`.trim();
    if (!rawOut) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    } else {
      const mapped = rawOut
        .split("\n")
        .map((line) => {
          const match = /a[\\/]b[\\/](snippet-\d+\.ts)\((\d+),(\d+)\):\s*(.*)$/.exec(line);
          if (!match) return line;
          const meta = metaByName.get(match[1]);
          if (!meta) return line;
          const realLine = meta.startLine + Number(match[2]) - 1;
          return `${meta.file}:${realLine}:${match[3]}: ${match[4]}`;
        })
        .join("\n");
      console.error(mapped);
      process.exitCode = 1;
    }
  }
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
