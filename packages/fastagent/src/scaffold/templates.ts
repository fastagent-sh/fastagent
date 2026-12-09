/**
 * Scaffold template ACCESS (data, not logic): readers for the real files `init` writes into an agent dir, plus the
 * parametric pieces.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TEMPLATES_DIR = existsSync(fileURLToPath(new URL("./templates", import.meta.url)))
  ? new URL("./templates/", import.meta.url)
  : new URL("./scaffold/templates/", import.meta.url);

/** Read a base agent template (src/scaffold/templates/<name>). */
export const baseTemplate = (name: string): string => readFileSync(new URL(name, TEMPLATES_DIR), "utf8");

export const DEFAULT_SCRIPTS = {
  dev: "fastagent dev",
  build: "fastagent build",
  start: "fastagent build && fastagent start",
} as const;

/** Convenience scripts filled on fresh scaffolds and when missing during in-place adoption (never overwriting existing). */
export const OPTIONAL_SCRIPTS = {
  typecheck: "tsc --noEmit",
  test: "node --test test/*.test.ts",
} as const;

export function expectedManifestDeps(build: { version: string; typescript: string }): {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
} {
  return {
    dependencies: { "@fastagent-sh/fastagent": `^${build.version}` },
    devDependencies: { typescript: build.typescript },
  };
}

/** Dev dependencies added on fresh scaffolds and when absent on adoption without rejecting older Node majors. */
export function optionalManifestDevDeps(build: { nodeTypes: string }): Record<string, string> {
  return { "@types/node": build.nodeTypes };
}

/**
 * `package.json` for a scaffolded agent: `@fastagent-sh/fastagent` at this build's version, the TypeScript version
 * `fastagent build` compiles with, and `@types/node` for editor typechecking and `node:test` unit tests.
 */
export function packageJson(name: string, build: { version: string; typescript: string; nodeTypes: string }): string {
  const { dependencies, devDependencies } = expectedManifestDeps(build);
  return `${JSON.stringify(
    {
      name,
      private: true,
      type: "module",
      scripts: { ...DEFAULT_SCRIPTS, ...OPTIONAL_SCRIPTS },
      dependencies,
      devDependencies: { ...optionalManifestDevDeps(build), ...devDependencies },
    },
    null,
    2,
  )}\n`;
}

/** Sanitize a directory basename into a valid npm package name (lowercase, safe chars). */
export function toPackageName(dir: string): string {
  const base = basename(resolve(dir))
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "-")
    .replace(/^[._-]+/, "");
  return base || "agent";
}
