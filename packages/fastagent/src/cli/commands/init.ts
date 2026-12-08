/** `fastagent init [dir]`: create or initialize an agent directory and safely resume dependency installation. */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { writeFileAtomic } from "../../atomic-write.ts";
import { INSTANCES_DIRNAME, displayPath, exists } from "../../paths.ts";
import { readPackageManagerUserAgent } from "../../process-env.ts";
import { detectRuntime, isBunRuntime, type PackageManager, readPackageJson } from "../../runtime.ts";
import { assertCompatibleDepSpec, assertSafeWriteTarget, initRepository, scaffoldAgent } from "../../scaffold/init.ts";
import { expectedManifestDeps, optionalManifestDevDeps } from "../../scaffold/templates.ts";
import { fastagentBuild } from "../../version.ts";
import { failStartup } from "../fail.ts";

export interface InitOptions {
  /** false ⇔ `--no-install`. */
  install: boolean;
}

const PENDING_MARKER = join(INSTANCES_DIRNAME, "install-pending");

function retryHint(dirArg: string, installCmd: string): string {
  const invoked = process.argv[1] ?? "";
  if (invoked.includes("create-fastagent")) {
    return dirArg === "." ? installCmd : `cd ${dirArg} && ${installCmd}`;
  }
  return dirArg === "." ? "fastagent init" : `fastagent init ${dirArg}`;
}

function execCommand(pm: PackageManager, subcommand: string): string {
  switch (pm) {
    case "bun":
      return `bunx @fastagent-sh/fastagent ${subcommand}`;
    case "pnpm":
      return `pnpm exec fastagent ${subcommand}`;
    case "yarn":
      return `yarn fastagent ${subcommand}`;
    default:
      return `npx @fastagent-sh/fastagent ${subcommand}`;
  }
}

export async function runInit(dirArg = ".", opts: InitOptions = { install: true }): Promise<void> {
  const dir = resolve(dirArg);
  const result = await scaffoldAgent(dir).catch(failStartup);
  const build = await fastagentBuild();
  const deps = expectedManifestDeps(build);
  const requiredSpecs: Record<string, string> = { ...deps.dependencies, ...deps.devDependencies };
  const optionalDevNames = Object.keys(optionalManifestDevDeps(build));
  const pendingPath = join(dir, PENDING_MARKER);
  const hadPending = await exists(pendingPath);

  // Initialize git for fresh standalone scaffolds before installing deps so a failed install still preserves the initial commit on retry.
  const repository = result.mode === "fresh" ? await initRepository(dir, { mode: "fresh" }) : undefined;
  const pkg = await readPackageJson(dir).catch(failStartup);
  const detected = detectRuntime(dir, pkg, readPackageManagerUserAgent());
  const pm: PackageManager = detected.packageManager === "npm" && isBunRuntime() ? "bun" : detected.packageManager;
  const installCmd = `${pm} install`;

  let installState: "installed" | "skipped" | "satisfied" = "skipped";
  if (opts.install) {
    const needInstall =
      hadPending ||
      result.dependenciesChanged ||
      !(await areDependenciesInstalled(dir, requiredSpecs, optionalDevNames, pm));
    if (needInstall) {
      await assertSafeWriteTarget(dir, PENDING_MARKER, hadPending ? "update" : "create").catch(failStartup);
      writeFileAtomic(pendingPath, "pending\n");
      console.error(`[fastagent] installing dependencies (${installCmd})…`);
      const code = await runPackageInstall(dir, pm);
      if (code !== 0) {
        if (repository !== undefined) console.error(`[fastagent] git: ${repository}`);
        reportTrackedSecrets(result.trackedSecrets);
        console.error(
          `[fastagent] Error: ${installCmd} failed (exit ${code}) — scaffold kept in ${dir}; fix the issue and re-run \`${retryHint(dirArg, installCmd)}\``,
        );
        process.exit(1);
      }
      await rm(pendingPath, { force: true });
      installState = "installed";
    } else {
      installState = "satisfied";
    }
  }

  if (result.created.length === 0 && result.updated.length === 0 && installState === "satisfied") {
    console.error(`[fastagent] ${dir} is already ready (no changes)`);
    reportTrackedSecrets(result.trackedSecrets);
    return;
  }

  const heading = result.mode === "fresh" ? "created" : "initialized";
  console.error(`[fastagent] ${heading} ${dir}`);
  if (result.created.length > 0) console.error(`  created: ${result.created.join(", ")}`);
  if (result.updated.length > 0) console.error(`  updated: ${result.updated.join(", ")}`);
  if (result.preserved.length > 0) console.error(`  preserved: ${result.preserved.join(", ")}`);
  if (repository !== undefined) console.error(`[fastagent] git: ${repository}`);
  if (installState === "skipped") {
    console.error(
      `[fastagent] dependencies: skipped (--no-install) — run \`${installCmd}\` or re-run \`fastagent init\``,
    );
  }
  reportTrackedSecrets(result.trackedSecrets);

  console.error("  next steps:");
  const cdTarget = displayPath(process.cwd(), dir);
  if (cdTarget) console.error(`    cd ${cdTarget}`);
  if (installState === "skipped") console.error(`    ${installCmd}`);
  if (result.mode === "existing") {
    console.error(`    ${execCommand(pm, "info --json")}   # verify your skills and setup`);
  } else {
    console.error(`    ${execCommand(pm, "login")}   # sign in once (or set an API key in .env)`);
    console.error("    # then uncomment `model` in fastagent.config.ts (or pass `--model provider/modelId`)");
  }
  console.error(
    pm === "bun"
      ? "    bun run --bun dev   # serve locally and iterate"
      : pm === "pnpm"
        ? "    pnpm dev   # serve locally and iterate"
        : pm === "yarn"
          ? "    yarn dev   # serve locally and iterate"
          : "    npm run dev   # serve locally and iterate",
  );
}

function reportTrackedSecrets(trackedSecrets: readonly string[]): void {
  if (trackedSecrets.length === 0) return;
  console.error(
    `[fastagent] warn: already tracked in git (not protected by .gitignore): ${trackedSecrets.join(", ")} — untrack with \`git rm --cached ${trackedSecrets.join(" ")}\``,
  );
}

function findEnclosingWorkspaceRoot(targetRealPath: string): string | undefined {
  let current = dirname(targetRealPath);
  for (;;) {
    try {
      const parsed = JSON.parse(readFileSync(join(current, "package.json"), "utf8")) as { workspaces?: unknown };
      if (parsed.workspaces !== undefined) return current;
    } catch {
      // Keep walking upward until filesystem root.
    }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** Check whether every required and declared optional package is installed and workspace-linked without spawning `npm ls`. */
async function areDependenciesInstalled(
  dir: string,
  requiredSpecs: Readonly<Record<string, string>>,
  optionalNames: readonly string[],
  pm: PackageManager,
): Promise<boolean> {
  let targetName: string | undefined;
  let targetRealPath: string;
  let declaredDeps: Record<string, unknown> | undefined;
  let declaredDevDeps: Record<string, unknown> | undefined;
  try {
    const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8")) as {
      name?: unknown;
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
    };
    if (typeof pkg.name === "string" && pkg.name.trim() !== "") targetName = pkg.name;
    declaredDeps = pkg.dependencies;
    declaredDevDeps = pkg.devDependencies;
    targetRealPath = realpathSync(dir);
  } catch {
    return false;
  }

  const workspaceRoot = findEnclosingWorkspaceRoot(targetRealPath);
  const candidateRoots = [targetRealPath, ...(workspaceRoot === undefined ? [] : [workspaceRoot])];

  for (const [pkgName, required] of Object.entries(requiredSpecs)) {
    const manifestPath = candidateRoots
      .map((root) => join(root, "node_modules", pkgName, "package.json"))
      .find((candidate) => existsSync(candidate));
    if (manifestPath === undefined) return false;
    try {
      const installed = JSON.parse(readFileSync(manifestPath, "utf8")) as { version?: unknown };
      if (typeof installed.version !== "string") return false;
      assertCompatibleDepSpec(pkgName, `^${installed.version}`, required);
    } catch {
      return false;
    }
  }

  for (const pkgName of optionalNames) {
    if (declaredDevDeps?.[pkgName] === undefined && declaredDeps?.[pkgName] === undefined) continue;
    const manifestPath = candidateRoots
      .map((root) => join(root, "node_modules", pkgName, "package.json"))
      .find((candidate) => existsSync(candidate));
    if (manifestPath === undefined) return false;
  }

  if (pm === "npm" && targetName !== undefined) {
    if (workspaceRoot !== undefined) {
      try {
        const linked = realpathSync(join(workspaceRoot, "node_modules", targetName));
        if (linked !== targetRealPath) return false;
      } catch {
        return false;
      }
    }
  }

  return true;
}

/** Run `<pm> install` in `cwd`, keeping progress output on stderr so stdout stays clean. */
function runPackageInstall(cwd: string, pm: PackageManager): Promise<number> {
  const command = pm === "bun" && isBunRuntime() ? process.execPath : pm;
  // pnpm 12 defaults strict-dep-builds=true and exits 1 on transitive postinstall scripts (e.g. protobufjs).
  const args = pm === "pnpm" ? ["install", "--config.strict-dep-builds=false"] : ["install"];
  return new Promise((resolveCode) => {
    const child = spawn(command, args, { cwd, stdio: ["inherit", "pipe", "pipe"] });
    child.stdout?.on("data", (chunk: Buffer) => process.stderr.write(chunk));
    child.stderr?.on("data", (chunk: Buffer) => process.stderr.write(chunk));
    child.on("close", (code) => resolveCode(code ?? 1));
    child.on("error", () => resolveCode(1));
  });
}
