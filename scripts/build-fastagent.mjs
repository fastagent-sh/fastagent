#!/usr/bin/env node
/**
 * Bundle `@fastagent-sh/fastagent` public entries and CLI into code-split ESM chunks under `dist/`.
 *
 * Inlines high-file-count pure-ESM runtime dependencies (`effect`, `@effect/platform-node`,
 * `@fastagent-sh/client`, `@earendil-works/pi-ai`, `@earendil-works/pi-durable`, `@earendil-works/chord`)
 * into on-demand chunks aligned with our dynamic `import()` boundaries while keeping optional, native,
 * CLI-only, provider-SDK, and peer dependencies external.
 *
 * Note: those inlined packages remain in `packages/fastagent/package.json#dependencies` for `.d.ts`
 * type resolution and `test/guards/package-boundary.test.ts`; security/bug fixes in them therefore
 * require republishing `@fastagent-sh/fastagent` rather than relying on downstream lockfile overrides.
 *
 * Run from `packages/fastagent` after `tsc -p tsconfig.build.json --emitDeclarationOnly`.
 */
import { resolve } from "node:path";
import { build } from "rolldown";

const PKG_DIR = process.cwd();
const SRC_DIR = resolve(PKG_DIR, "src");
const DIST_DIR = resolve(PKG_DIR, "dist");

const ENTRIES = {
  index: resolve(SRC_DIR, "index.ts"),
  harness: resolve(SRC_DIR, "harness.ts"),
  agentcore: resolve(SRC_DIR, "agentcore.ts"),
  "sandboxes/e2b": resolve(SRC_DIR, "sandboxes/e2b.ts"),
  "sandboxes/vercel": resolve(SRC_DIR, "sandboxes/vercel.ts"),
  "sandboxes/modal": resolve(SRC_DIR, "sandboxes/modal.ts"),
  "sandboxes/opensandbox": resolve(SRC_DIR, "sandboxes/opensandbox.ts"),
  "sandboxes/cloudflare": resolve(SRC_DIR, "sandboxes/cloudflare.ts"),
  internal: resolve(SRC_DIR, "internal.ts"),
  "run-cli": resolve(SRC_DIR, "run-cli.ts"),
  cli: resolve(SRC_DIR, "cli.ts"),
  // Internal entry used by `scripts/bench.mjs` to measure source-directory cold open.
  "harnesses/assembly": resolve(SRC_DIR, "harnesses/assembly.ts"),
};

/**
 * Optional, heavy, CJS, native, provider-SDK, and peer dependencies that stay external so they are
 * never eagerly bundled or duplicated and remain lazily resolved from `node_modules`.
 */
const EXTERNAL = [
  /^node:/,
  "pg",
  "pg-connection-string",
  "@modelcontextprotocol/client",
  /^@modelcontextprotocol\/client\//,
  "@earendil-works/pi-telemetry",
  /^@earendil-works\/pi-telemetry\//,
  "@earendil-works/pi-codemode",
  /^@earendil-works\/pi-codemode\//,
  "@earendil-works/pi-durable/images/pi-images/node",
  "chokidar",
  "commander",
  "@clack/prompts",
  "yaml",
  "proper-lockfile",
  "undici",
  "ignore",
  // Provider SDKs lazily imported by `@earendil-works/pi-ai` on first model call.
  "@anthropic-ai/sdk",
  /^@anthropic-ai\/sdk\//,
  "openai",
  /^openai\//,
  "@google/genai",
  /^@google\/genai\//,
  /^@aws-sdk\//,
  /^@smithy\//,
  "http-proxy-agent",
  "https-proxy-agent",
  // Optional cloud sandbox peerDependencies.
  "e2b",
  "@vercel/sandbox",
  "modal",
  "@alibaba-group/opensandbox",
  "@cloudflare/sandbox",
];

await build({
  input: ENTRIES,
  platform: "node",
  external: EXTERNAL,
  output: {
    dir: DIST_DIR,
    format: "esm",
    entryFileNames: "[name].js",
    // Keep shared chunks at dist/ root so `new URL("../package.json", import.meta.url)` stays valid.
    chunkFileNames: "[name]-[hash].js",
    minify: true,
  },
});
