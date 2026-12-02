import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

/**
 * How to install and run an agent: its own `package.json` and lockfile decide.
 */
export interface AgentRuntime {
  /** The JS runtime the agent targets — drives generated Dockerfiles and package-manager hints. */
  readonly runtime: "node" | "bun";
  /** The package manager the agent uses (`npm`, `pnpm`, `yarn`, or `bun`). */
  readonly packageManager: PackageManager;
  /** For `runtime: "bun"`, the version from `packageManager: "bun@x"` (undefined when detected by lockfile alone). */
  readonly bunVersion?: string;
  /** For `packageManager: "yarn"`, true for Yarn Berry (>=2 / `.yarnrc.yml`), false for Yarn 1 Classic. */
  readonly yarnBerry?: boolean;
  /** Whether the selected package manager's lockfile is present. */
  readonly hasLockfile: boolean;
}

/** Parse the invoking package manager and optional major version from `npm_config_user_agent`. */
function packageManagerFromUserAgent(
  userAgent: string | undefined,
): { readonly name: PackageManager; readonly major?: number } | undefined {
  if (!userAgent) return undefined;
  const firstToken = userAgent.trim().split(/\s+/)[0];
  if (!firstToken) return undefined;
  const [rawName, rawVersion] = firstToken.split("/");
  const lead = rawName?.toLowerCase();
  if (lead === "pnpm" || lead === "yarn" || lead === "bun" || lead === "npm") {
    const majorMatch = /^(\d+)/.exec(rawVersion ?? "");
    const major = majorMatch === null ? undefined : Number(majorMatch[1]);
    return { name: lead, ...(major === undefined ? {} : { major }) };
  }
  return undefined;
}

/**
 * Detect which JS runtime and package manager an agent targets from `package.json`'s `packageManager`,
 * lockfiles (`bun.lock`, `pnpm-lock.yaml`, `yarn.lock`, `package-lock.json`), or optional `userAgent`.
 */
export function detectRuntime(
  dir: string,
  pkg: { readonly packageManager?: unknown } = {},
  userAgent?: string,
): AgentRuntime {
  const pm = typeof pkg.packageManager === "string" ? pkg.packageManager : "";
  const bunLock = existsSync(join(dir, "bun.lock")) || existsSync(join(dir, "bun.lockb"));
  const pnpmLock = existsSync(join(dir, "pnpm-lock.yaml"));
  const yarnLock = existsSync(join(dir, "yarn.lock"));
  const hasYarnRc = existsSync(join(dir, ".yarnrc.yml"));
  const npmLock = existsSync(join(dir, "package-lock.json"));

  if (pm.startsWith("bun@")) {
    // corepack pins as `bun@1.4.4+sha256.<hash>`; accept only a concrete semver Docker tag before `+`.
    const bunVersion = /^bun@(\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?)(?:\+|$)/.exec(pm)?.[1];
    return {
      runtime: "bun",
      packageManager: "bun",
      ...(bunVersion === undefined ? {} : { bunVersion }),
      hasLockfile: bunLock,
    };
  }
  if (pm.startsWith("pnpm@")) {
    return { runtime: "node", packageManager: "pnpm", hasLockfile: pnpmLock };
  }
  if (pm.startsWith("yarn@")) {
    const majorMatch = /^yarn@(\d+)/.exec(pm);
    const yarnBerry = majorMatch === null ? hasYarnRc : Number(majorMatch[1]) >= 2;
    return { runtime: "node", packageManager: "yarn", yarnBerry, hasLockfile: yarnLock };
  }
  if (pm.startsWith("npm@")) {
    return { runtime: "node", packageManager: "npm", hasLockfile: npmLock };
  }

  if (bunLock) return { runtime: "bun", packageManager: "bun", hasLockfile: true };
  if (pnpmLock) return { runtime: "node", packageManager: "pnpm", hasLockfile: true };
  if (yarnLock) return { runtime: "node", packageManager: "yarn", yarnBerry: hasYarnRc, hasLockfile: true };
  if (npmLock) return { runtime: "node", packageManager: "npm", hasLockfile: true };

  const ua = packageManagerFromUserAgent(userAgent);
  if (ua?.name === "bun") return { runtime: "bun", packageManager: "bun", hasLockfile: false };
  if (ua?.name === "pnpm") return { runtime: "node", packageManager: "pnpm", hasLockfile: false };
  if (ua?.name === "yarn") {
    const yarnBerry = ua.major === undefined ? hasYarnRc : ua.major >= 2;
    return { runtime: "node", packageManager: "yarn", yarnBerry, hasLockfile: false };
  }

  return { runtime: "node", packageManager: "npm", hasLockfile: false };
}

const PROJECT_ROOT_MARKERS = [
  "package.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
] as const;

/** Format a package-add command for `packageManager` (`npm install <pkg>` vs `pnpm|yarn|bun add <pkg>`). */
export function formatAddPackageCommand(packageManager: PackageManager, pkgArgs: string): string {
  return packageManager === "npm" ? `npm install ${pkgArgs}` : `${packageManager} add ${pkgArgs}`;
}

function findNearestProjectRoot(searchRoots: readonly string[]): string | undefined {
  for (const root of searchRoots) {
    let cur = resolve(root);
    while (true) {
      if (PROJECT_ROOT_MARKERS.some((marker) => existsSync(join(cur, marker)))) return cur;
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return searchRoots[0];
}

/** Detect the nearest project's package manager from `searchRoots` and format its package-add command. */
export async function formatProjectInstallHint(
  searchRoots: string | readonly string[],
  pkgArgs: string,
): Promise<string> {
  const roots = typeof searchRoots === "string" ? [searchRoots] : searchRoots;
  const projectRoot = findNearestProjectRoot(roots);
  if (projectRoot !== undefined) {
    const pkg = await readPackageJson(projectRoot).catch(() => ({}));
    return formatAddPackageCommand(detectRuntime(projectRoot, pkg).packageManager, pkgArgs);
  }
  return formatAddPackageCommand(isBunRuntime() ? "bun" : "npm", pkgArgs);
}

/** Whether the current process is running under Bun (`process.versions.bun` is set only there). */
export function isBunRuntime(versions: { readonly node: string; readonly bun?: string } = process.versions): boolean {
  return typeof versions.bun === "string";
}

function packageNameOf(specifier: string): string {
  return specifier.startsWith("@")
    ? specifier.split("/").slice(0, 2).join("/")
    : (specifier.split("/")[0] ?? specifier);
}

function hasInstalledPackage(dir: string, pkgName: string): boolean {
  let cur = resolve(dir);
  while (true) {
    if (existsSync(join(cur, "node_modules", pkgName))) return true;
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

/**
 * Resolve a bare package `specifier` installed under `dir` (or an ancestor workspace), or `undefined` when absent.
 *
 * Under Bun, `createRequire().resolve()` falls back to Bun's global auto-install cache (`~/.bun/install/cache`) when
 * a package is missing from `node_modules`, which would silently fetch from npm or delegate to an unrelated cached
 * install. Pre-checking `node_modules` prevents auto-install while preserving `exports` map resolution.
 */
export function resolveFromProject(dir: string, specifier: string): string | undefined {
  if (isBunRuntime() && !hasInstalledPackage(dir, packageNameOf(specifier))) return undefined;
  try {
    return createRequire(join(dir, "package.json")).resolve(specifier);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND" || code === "ERR_PACKAGE_PATH_NOT_EXPORTED") {
      return undefined;
    }
    throw error;
  }
}

/**
 * Minimum supported server runtimes: Node 22.22.0 LTS (satisfies chokidar 6 / pi-* / undici engine floors, ES2024 +
 * Set/Iterator helpers, unflagged TS execution, and lazy built-in `node:sqlite`) and Bun 1.4.4 (which reliably releases
 * `PRAGMA locking_mode = EXCLUSIVE` SQLite locks on `DatabaseSync.close()`).
 */
export const RUNTIME_FLOOR = { node: "22.22.0", bun: "1.4.4" } as const;

/** Whether `version` (`1.3.13`, `24.4`) is older than `floor`; false for one that names no version (`canary`). */
export function belowFloor(version: string, floor: string): boolean {
  const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(version);
  if (match === null) return false;
  const given = [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
  const least = floor.split(".").map(Number);
  const differs = given.findIndex((part, i) => part !== least[i]);
  return differs !== -1 && (given[differs] as number) < (least[differs] as number);
}

/** Why this process's runtime cannot run fastagent, or undefined when it can. Bun reports a Node version too. */
export function unsupportedRuntime(
  versions: { readonly node: string; readonly bun?: string } = process.versions,
): string | undefined {
  const [name, version, floor] =
    versions.bun === undefined ? ["Node", versions.node, RUNTIME_FLOOR.node] : ["Bun", versions.bun, RUNTIME_FLOOR.bun];
  return belowFloor(version, floor) ? `fastagent needs ${name} ${floor} or later; this is ${version}` : undefined;
}

/** Whether a manifest declares `name` in dependencies or devDependencies. */
export function listsPackage(
  pkg: {
    dependencies?: Record<string, unknown>;
    devDependencies?: Record<string, unknown>;
  },
  name: string,
): boolean {
  return name in { ...pkg.dependencies, ...pkg.devDependencies };
}

/**
 * Whether a manifest lists FastAgent, which the image of an agent with a `package.json` runs from its own
 * `node_modules`: without it, the container cannot start.
 */
export function listsFastagent(pkg: {
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
}): boolean {
  return listsPackage(pkg, "@fastagent-sh/fastagent");
}

/**
 * Parse `<dir>/package.json`, or `{}` when there is none (a markdown-only agent). A file that does not parse throws,
 * naming itself: read as `{}` it became "does not list @fastagent-sh/fastagent" and an npm-based image, both wrong.
 */
export async function readPackageJson(dir: string): Promise<{
  packageManager?: unknown;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  optionalDependencies?: Record<string, unknown>;
}> {
  const path = join(dir, "package.json");
  const raw = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (raw === undefined) return {};
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${(error as Error).message}`);
  }
}
