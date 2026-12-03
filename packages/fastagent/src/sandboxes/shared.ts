/**
 * Shared runtime shell for remote cloud `SandboxProvider` adapters (`./e2b`, `./vercel`, `./modal`, `./opensandbox`,
 * `./cloudflare`). Isolates vendor-neutral concerns — optional peer lazy-loading, POSIX path validation, common
 * `SandboxError` classification, workspace + `extraReadableRoots` staging, byte slicing, confined `SandboxSession`
 * method routing, exec abort/timeout forwarding, and idempotent close — without importing any vendor SDK.
 */
import { posix } from "node:path";
import { pathToFileURL } from "node:url";
import { log } from "../log.ts";
import {
  DEFAULT_WORKSPACE_STAGE_EXCLUDES,
  type RemoteExtraRootMapping,
  type RemotePathRouter,
  SandboxError,
  type SandboxErrorCode,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxFileInfo,
  type SandboxFileKind,
  type SandboxOpenContext,
  type SandboxSession,
  type StagedFile,
  collectStageableFiles,
  createRemotePathRouter,
} from "../harness.ts";
import { formatProjectInstallHint, resolveFromProject } from "../runtime.ts";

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
  const installHint = await formatProjectInstallHint(searchRoots, packageName);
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

/** Validate that a remote POSIX path option (e.g. `workdir`, `extraStageRoot`) is absolute. */
export function assertRemotePosixPath(providerLabel: string, field: string, value: string): void {
  if (!posix.isAbsolute(value)) {
    throw new SandboxError("invalid", `${providerLabel} ${field} must be an absolute POSIX path: ${value}`);
  }
}

/** Normalize vendor file-type strings (`"dir"` / `"directory"`, `"symlink"`, fallback `"file"`). */
export function mapRemoteFileKind(type: string | undefined): SandboxFileKind {
  if (type === "directory" || type === "dir") return "directory";
  if (type === "symlink") return "symlink";
  return "file";
}

/** Check whether `error` represents a standard POSIX / HTTP 404 not-found failure. */
export function isCommonNotFoundError(error: unknown, extraNames?: ReadonlySet<string>): boolean {
  if (!(error instanceof Error)) return false;
  const candidate = error as { code?: unknown; status?: unknown; statusCode?: unknown };
  if (candidate.code === "ENOENT" || candidate.status === 404 || candidate.statusCode === 404) return true;
  if (extraNames?.has(error.name)) return true;
  return /\bENOENT\b|\bnot found\b|no such file/i.test(error.message);
}

export interface VendorSandboxErrorRules {
  readonly isTimeout?: (err: Error) => boolean;
  readonly isNotFound?: (err: Error) => boolean;
  readonly isDirectory?: (err: Error) => boolean;
  readonly isNotDirectory?: (err: Error) => boolean;
  readonly isPermissionDenied?: (err: Error) => boolean;
  readonly isInvalid?: (err: Error) => boolean;
  readonly isUnavailable?: (err: Error) => boolean;
}

/**
 * Classify a vendor SDK / remote FS error into a `SandboxError` using shared POSIX/HTTP rules plus
 * optional vendor-specific predicates, preserving already-classified `SandboxError` instances unchanged.
 */
export function classifyCommonSandboxError(
  error: unknown,
  path?: string,
  vendor?: VendorSandboxErrorRules,
): SandboxError {
  if (error instanceof SandboxError) return error;
  const err = error instanceof Error ? error : new Error(String(error));
  const code = (err as { code?: unknown }).code;
  let mapped: SandboxErrorCode = "unknown";
  if (err.name === "AbortError" || code === "ABORT_ERR") {
    mapped = "aborted";
  } else if (err.name === "TimeoutError" || vendor?.isTimeout?.(err) || /timed?\s*out/i.test(err.message)) {
    mapped = "timeout";
  } else if (vendor?.isNotFound ? vendor.isNotFound(err) : isCommonNotFoundError(err)) {
    mapped = "not_found";
  } else if (code === "EISDIR" || vendor?.isDirectory?.(err) || /is a directory/i.test(err.message)) {
    mapped = "is_directory";
  } else if (code === "ENOTDIR" || vendor?.isNotDirectory?.(err) || /not a directory/i.test(err.message)) {
    mapped = "not_directory";
  } else if (
    code === "EACCES" ||
    code === "EPERM" ||
    code === "EROFS" ||
    vendor?.isPermissionDenied?.(err) ||
    /permission denied/i.test(err.message)
  ) {
    mapped = "permission_denied";
  } else if (code === "EINVAL" || vendor?.isInvalid?.(err)) {
    mapped = "invalid";
  } else if (vendor?.isUnavailable?.(err)) {
    mapped = "unavailable";
  }
  return new SandboxError(mapped, err.message, {
    ...(path === undefined ? {} : { path }),
    cause: err,
  });
}

/** Slice `bytes` according to `SandboxSession.readBytes` offset/length semantics without unnecessary copying. */
function sliceReadBytes(bytes: Uint8Array, offset = 0, length?: number): Uint8Array {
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

/** Run a remote sandbox teardown step best-effort, warning visibly if cloud cleanup fails (prevents silent VM leaks). */
export async function runSandboxTeardown(label: string, step: () => unknown): Promise<void> {
  try {
    await Promise.resolve(step());
  } catch (error) {
    log.warn(`[fastagent] ${label} teardown failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Shared session lifecycle controller: tracks open/closed state, shares one teardown promise across concurrent
 * `close()` calls, aborts active `exec` runs on close, and forwards caller `AbortSignal` + `timeoutMs`.
 */
export function createRemoteSessionLifecycle(
  teardown: (() => Promise<unknown>) | undefined,
  label = "remote sandbox",
): RemoteSessionLifecycle {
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
    closePromise = teardown !== undefined ? runSandboxTeardown(label, teardown) : Promise.resolve();
    return closePromise;
  };

  return { ensureOpen, runExec, close };
}

export interface RemoteStatInfo {
  readonly kind: SandboxFileKind;
  readonly size: number;
  readonly mtimeMs: number;
}

export interface RemoteDirEntry extends RemoteStatInfo {
  readonly name: string;
}

interface RemoteExecInput {
  readonly command: string | readonly string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly timeoutMs?: number;
  readonly signal: AbortSignal;
  readonly onOutput?: SandboxExecRequest["onOutput"];
}

export interface RemoteSandboxDriver {
  readonly id: string;
  /** Whether `readBytes` should pre-stat to enforce `not_found` / `is_directory` before reading. Default: `true`. */
  readonly statBeforeRead?: boolean;
  stat(remotePath: string, signal?: AbortSignal): Promise<RemoteStatInfo | undefined>;
  readBytes(remotePath: string, signal?: AbortSignal): Promise<Uint8Array>;
  writeBytes(remotePath: string, content: string | Uint8Array, signal?: AbortSignal): Promise<void>;
  listDir(remotePath: string, signal?: AbortSignal): Promise<readonly RemoteDirEntry[]>;
  mkdir(remotePath: string, recursive: boolean, signal?: AbortSignal): Promise<void>;
  remove(remotePath: string, recursive: boolean, force: boolean, signal?: AbortSignal): Promise<void>;
  rename(sourcePath: string, destinationPath: string, signal?: AbortSignal): Promise<void>;
  exec(request: RemoteExecInput): Promise<SandboxExecResult>;
  /** Optional hook mapping vendor command-exit errors into `{ exitCode }` instead of throwing. */
  readonly recoverExecError?: (error: unknown) => SandboxExecResult | undefined;
}

/**
 * Wrap a vendor `RemoteSandboxDriver` in FastAgent's confined `SandboxSession` shell: enforces open/abort checks,
 * POSIX path routing (`read`, `write`, `cwd`), `read-only` exec refusal, `readBytes` stat/slice checks,
 * deterministic `listDir` sorting, `exec` timeout/abort lifecycle, and uniform `SandboxError` classification.
 */
export function createRemoteSandboxSession(options: {
  readonly id: string;
  readonly mode: SandboxOpenContext["mode"];
  readonly router: RemotePathRouter;
  readonly lifecycle: RemoteSessionLifecycle;
  readonly driver: RemoteSandboxDriver;
  readonly classifyError: (error: unknown, path?: string) => SandboxError;
}): SandboxSession {
  const { id, mode, router, lifecycle, driver, classifyError } = options;
  const statBeforeRead = driver.statBeforeRead !== false;

  const mapCallerError = (error: unknown, callerPath: string, remotePath: string): SandboxError => {
    if (error instanceof SandboxError && (error.path === undefined || error.path === remotePath)) {
      const message = remotePath !== callerPath ? error.message.replaceAll(remotePath, callerPath) : error.message;
      return new SandboxError(error.code, message, { path: callerPath, cause: error.cause ?? error });
    }
    return classifyError(error, callerPath);
  };

  return {
    id,
    workdir: router.workdir,
    mode,

    resolvePath(path: string, access: "read" | "write" = "read"): string {
      return access === "write" ? router.resolveWrite(path).virtualPath : router.resolveRead(path).virtualPath;
    },

    async stat(path: string, signal?: AbortSignal): Promise<SandboxFileInfo | undefined> {
      lifecycle.ensureOpen(signal, path);
      const { virtualPath, remotePath } = router.resolveRead(path);
      try {
        const st = await driver.stat(remotePath, signal);
        if (st === undefined) return undefined;
        return {
          name: posix.basename(virtualPath),
          path: virtualPath,
          kind: st.kind,
          size: st.size,
          mtimeMs: st.mtimeMs,
        };
      } catch (error) {
        throw mapCallerError(error, path, remotePath);
      }
    },

    async readBytes(
      path: string,
      readOpts?: { readonly offset?: number; readonly length?: number; readonly signal?: AbortSignal },
    ): Promise<Uint8Array> {
      lifecycle.ensureOpen(readOpts?.signal, path);
      const { remotePath } = router.resolveRead(path);
      try {
        if (statBeforeRead) {
          const st = await driver.stat(remotePath, readOpts?.signal);
          if (st === undefined) {
            throw new SandboxError("not_found", `File not found: ${path}`, { path });
          }
          if (st.kind === "directory") {
            throw new SandboxError("is_directory", `Cannot read directory: ${path}`, { path });
          }
        }
        const bytes = await driver.readBytes(remotePath, readOpts?.signal);
        return sliceReadBytes(bytes, readOpts?.offset, readOpts?.length);
      } catch (error) {
        throw mapCallerError(error, path, remotePath);
      }
    },

    async writeBytes(path: string, content: string | Uint8Array, signal?: AbortSignal): Promise<void> {
      lifecycle.ensureOpen(signal, path);
      const { remotePath } = router.resolveWrite(path, "Write");
      try {
        await driver.writeBytes(remotePath, content, signal);
      } catch (error) {
        throw mapCallerError(error, path, remotePath);
      }
    },

    async listDir(path: string, signal?: AbortSignal): Promise<readonly SandboxFileInfo[]> {
      lifecycle.ensureOpen(signal, path);
      const { virtualPath, remotePath } = router.resolveRead(path);
      try {
        const entries = await driver.listDir(remotePath, signal);
        return entries
          .map((entry) => ({
            name: entry.name,
            path: posix.join(virtualPath, entry.name),
            kind: entry.kind,
            size: entry.size,
            mtimeMs: entry.mtimeMs,
          }))
          .toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      } catch (error) {
        throw mapCallerError(error, path, remotePath);
      }
    },

    async mkdir(
      path: string,
      mkdirOpts?: { readonly recursive?: boolean; readonly signal?: AbortSignal },
    ): Promise<void> {
      lifecycle.ensureOpen(mkdirOpts?.signal, path);
      const { remotePath } = router.resolveWrite(path, "Create directory");
      try {
        await driver.mkdir(remotePath, mkdirOpts?.recursive ?? true, mkdirOpts?.signal);
      } catch (error) {
        throw mapCallerError(error, path, remotePath);
      }
    },

    async remove(
      path: string,
      rmOpts?: { readonly recursive?: boolean; readonly force?: boolean; readonly signal?: AbortSignal },
    ): Promise<void> {
      lifecycle.ensureOpen(rmOpts?.signal, path);
      const { remotePath } = router.resolveWrite(path, "Remove");
      try {
        await driver.remove(remotePath, rmOpts?.recursive === true, rmOpts?.force === true, rmOpts?.signal);
      } catch (error) {
        throw mapCallerError(error, path, remotePath);
      }
    },

    async rename(sourcePath: string, destinationPath: string, signal?: AbortSignal): Promise<void> {
      lifecycle.ensureOpen(signal, sourcePath);
      const src = router.resolveWrite(sourcePath, "Rename");
      const dest = router.resolveWrite(destinationPath, "Rename");
      try {
        await driver.rename(src.remotePath, dest.remotePath, signal);
      } catch (error) {
        throw mapCallerError(error, sourcePath, src.remotePath);
      }
    },

    async exec(request: SandboxExecRequest): Promise<SandboxExecResult> {
      lifecycle.ensureOpen(request.signal);
      if (mode === "read-only") {
        throw new SandboxError("permission_denied", "Command execution denied: sandbox is in read-only mode");
      }
      const execCwd = router.resolveCwd(request.cwd);
      const env: Record<string, string> = request.env === undefined ? {} : { ...request.env };
      return lifecycle.runExec(
        request,
        (signal) =>
          driver.exec({
            command: request.command,
            cwd: execCwd,
            env,
            signal,
            ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
            ...(request.onOutput === undefined ? {} : { onOutput: request.onOutput }),
          }),
        (error) => {
          const recovered = driver.recoverExecError?.(error);
          if (recovered !== undefined) return recovered;
          throw classifyError(error);
        },
      );
    },

    close: () => lifecycle.close(),
  };
}
