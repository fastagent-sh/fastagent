/**
 * Shared runtime shell for remote cloud `SandboxProvider` adapters (`./e2b`, `./vercel`, and future microVM adapters).
 * Isolates vendor-neutral concerns — optional peer lazy-loading with project fallback and package-manager-aware install
 * hints, workspace + `extraReadableRoots` staging, byte slicing, exec abort/timeout forwarding, and idempotent close —
 * without importing any vendor SDK or adapter-specific logic.
 */
import { existsSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_WORKSPACE_STAGE_EXCLUDES,
  type RemoteExtraRootMapping,
  type RemotePathRouter,
  SandboxError,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxOpenContext,
  type StagedFile,
  collectStageableFiles,
  createRemotePathRouter,
} from "../harness.ts";
import { detectRuntime, readPackageJson, resolveFromProject } from "../runtime.ts";

const PROJECT_ROOT_MARKERS = [
  "package.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
] as const;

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

async function formatPeerInstallHint(searchRoots: readonly string[], packageName: string): Promise<string> {
  const projectRoot = findNearestProjectRoot(searchRoots);
  if (projectRoot !== undefined) {
    const pkg = await readPackageJson(projectRoot).catch(() => ({}));
    const { packageManager } = detectRuntime(projectRoot, pkg);
    switch (packageManager) {
      case "bun":
        return `bun add ${packageName}`;
      case "pnpm":
        return `pnpm add ${packageName}`;
      case "yarn":
        return `yarn add ${packageName}`;
      case "npm":
        return `npm install ${packageName}`;
    }
  }
  return `npm install ${packageName}`;
}

/**
 * Lazily import an optional cloud sandbox vendor SDK, falling back to resolving from `searchRoots`
 * (e.g. `[ctx.workdir, ...(ctx.extraReadableRoots ?? [])]`) so global CLI / `npx` / rootless hosts find project peers.
 */
export async function loadOptionalSandboxPeer<TModule>(
  packageName: string,
  providerLabel: string,
  searchRoots: readonly string[] = [],
): Promise<TModule> {
  let lastError: unknown;
  try {
    return (await import(packageName)) as TModule;
  } catch (error) {
    lastError = error;
    for (const root of searchRoots) {
      const resolved = resolveFromProject(root, packageName);
      if (resolved === undefined) continue;
      try {
        return (await import(pathToFileURL(resolved).href)) as TModule;
      } catch (projectError) {
        lastError = projectError;
      }
    }
  }
  const installHint = await formatPeerInstallHint(searchRoots, packageName);
  throw new SandboxError(
    "unavailable",
    `${providerLabel} requires the "${packageName}" peer dependency. Install it with: ${installHint}`,
    { cause: lastError },
  );
}

/** Validate that `ctx.mode` is one of FastAgent's allowed sandbox modes. */
export function assertValidSandboxMode(mode: SandboxOpenContext["mode"]): void {
  if (mode !== "off" && mode !== "workspace" && mode !== "read-only") {
    throw new SandboxError("invalid", `Invalid sandbox mode: ${String(mode)}`);
  }
}

/** Slice `bytes` according to `SandboxSession.readBytes` offset/length semantics without unnecessary copying. */
export function sliceReadBytes(bytes: Uint8Array, offset = 0, length?: number): Uint8Array {
  if (offset >= bytes.byteLength) return new Uint8Array(0);
  const end = length === undefined ? bytes.byteLength : Math.min(bytes.byteLength, offset + Math.max(0, length));
  return offset === 0 && end === bytes.byteLength ? bytes : bytes.subarray(offset, end);
}

/**
 * Stage `ctx.workdir` (when `syncWorkspace` is true) and read-only `ctx.extraReadableRoots` into a freshly created
 * remote microVM, then return the configured `RemotePathRouter`.
 */
export async function stageRemoteWorkspace(options: {
  readonly ctx: SandboxOpenContext;
  readonly remoteWorkdir: string;
  readonly extraStageRoot: string;
  readonly syncWorkspace: boolean;
  readonly makeDir: (remotePath: string) => Promise<void>;
  readonly uploadFiles: (files: readonly StagedFile[]) => Promise<void>;
}): Promise<RemotePathRouter> {
  const { ctx, remoteWorkdir, extraStageRoot, syncWorkspace, makeDir, uploadFiles } = options;
  await makeDir(remoteWorkdir);

  if (syncWorkspace) {
    const workspaceFiles = await collectStageableFiles(ctx.workdir, remoteWorkdir, {
      excludeNames: DEFAULT_WORKSPACE_STAGE_EXCLUDES,
    });
    if (workspaceFiles.length > 0) {
      await uploadFiles(workspaceFiles);
    }
  }

  const extraRootMappings: RemoteExtraRootMapping[] = [];
  for (const [index, hostExtra] of (ctx.extraReadableRoots ?? []).entries()) {
    const remoteSlot = posix.join(extraStageRoot, `root-${index}`);
    const staged = await collectStageableFiles(hostExtra, remoteSlot);
    if (staged.length > 0) {
      await makeDir(remoteSlot);
      await uploadFiles(staged);
    }
    extraRootMappings.push({ hostRoot: hostExtra, remoteRoot: remoteSlot });
  }

  return createRemotePathRouter({
    hostWorkdir: ctx.workdir,
    remoteWorkdir,
    mode: ctx.mode,
    ...(ctx.protectedPaths === undefined ? {} : { hostProtectedPaths: ctx.protectedPaths }),
    extraRootMappings,
  });
}

export interface RemoteSessionLifecycle {
  ensureOpen(signal?: AbortSignal, path?: string): void;
  runExec(
    request: SandboxExecRequest,
    execute: (signal: AbortSignal) => Promise<SandboxExecResult>,
    onError: (error: unknown) => SandboxExecResult | never,
  ): Promise<SandboxExecResult>;
  close(): Promise<void>;
}

/**
 * Shared session lifecycle controller: tracks open/closed state, shares one teardown promise across concurrent
 * `close()` calls, aborts active `exec` runs on close, and forwards caller `AbortSignal` + `timeoutMs`.
 */
export function createRemoteSessionLifecycle(teardown: (() => Promise<unknown>) | undefined): RemoteSessionLifecycle {
  let closed = false;
  let closePromise: Promise<void> | undefined;
  const activeAborts = new Set<AbortController>();

  const ensureOpen = (signal?: AbortSignal, path?: string): void => {
    if (signal?.aborted) {
      throw new SandboxError("aborted", "Operation aborted", path === undefined ? undefined : { path });
    }
    if (closed) {
      throw new SandboxError("unavailable", "Sandbox session is closed", path === undefined ? undefined : { path });
    }
  };

  const runExec = async (
    request: SandboxExecRequest,
    execute: (signal: AbortSignal) => Promise<SandboxExecResult>,
    onError: (error: unknown) => SandboxExecResult | never,
  ): Promise<SandboxExecResult> => {
    const execController = new AbortController();
    activeAborts.add(execController);
    const forwardAbort = () => execController.abort();
    request.signal?.addEventListener("abort", forwardAbort, { once: true });
    if (request.signal?.aborted) execController.abort();

    let timedOut = false;
    const timer =
      request.timeoutMs !== undefined && request.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            execController.abort();
          }, request.timeoutMs)
        : undefined;

    try {
      return await execute(execController.signal);
    } catch (error) {
      if (timedOut) {
        throw new SandboxError("timeout", `Command timed out after ${String(request.timeoutMs)}ms`, { cause: error });
      }
      if (execController.signal.aborted || request.signal?.aborted) {
        throw new SandboxError("aborted", "Command aborted", { cause: error });
      }
      return onError(error);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      request.signal?.removeEventListener("abort", forwardAbort);
      activeAborts.delete(execController);
    }
  };

  const close = (): Promise<void> => {
    if (closePromise !== undefined) return closePromise;
    closed = true;
    for (const controller of activeAborts) controller.abort();
    activeAborts.clear();
    closePromise =
      teardown !== undefined
        ? teardown().then(
            () => undefined,
            () => undefined,
          )
        : Promise.resolve();
    return closePromise;
  };

  return { ensureOpen, runExec, close };
}
