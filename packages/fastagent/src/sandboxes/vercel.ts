/**
 * Vercel Sandbox Linux MicroVM `SandboxProvider` adapter (`@fastagent-sh/fastagent/sandboxes/vercel`).
 * Translates FastAgent's harness-neutral `SandboxSession` onto `@vercel/sandbox` v5 (`sandbox.fs`,
 * `sandbox.writeFiles`, `sandbox.runCommand`, `sandbox.stop`), enforcing POSIX workspace confinement,
 * `read-only` refusal, protected `.state`/`.fastagent` paths, `extraReadableRoots` staging,
 * streamed `exec`, timeout/abort cancellation, and zero host secret leakage.
 */
import { posix } from "node:path";
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { resolveFromProject } from "../runtime.ts";
import {
  DEFAULT_WORKSPACE_STAGE_EXCLUDES,
  SandboxError,
  collectStageableFiles,
  createRemotePathRouter,
  type RemoteExtraRootMapping,
  type SandboxErrorCode,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxFileInfo,
  type SandboxFileKind,
  type SandboxOpenContext,
  type SandboxProvider,
  type SandboxSession,
} from "../harness.ts";

const DEFAULT_VERCEL_WORKDIR = "/vercel/sandbox";
const DEFAULT_EXTRA_STAGE_ROOT = "/tmp/fastagent-extra-ro";
const VERCEL_SANDBOX_PACKAGE = "@vercel/sandbox";

interface VercelFsStatsLike {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  readonly size: number;
  readonly mtimeMs: number;
}

interface VercelFsDirentLike {
  readonly name: string;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

interface VercelFileSystemLike {
  readFile(path: string, options?: { readonly signal?: AbortSignal }): Promise<Uint8Array>;
  writeFile(path: string, data: string | Uint8Array, options?: { readonly signal?: AbortSignal }): Promise<void>;
  mkdir(path: string, options?: { readonly recursive?: boolean; readonly signal?: AbortSignal }): Promise<unknown>;
  readdir(
    path: string,
    options: { readonly withFileTypes: true; readonly signal?: AbortSignal },
  ): Promise<readonly VercelFsDirentLike[]>;
  lstat(path: string, options?: { readonly signal?: AbortSignal }): Promise<VercelFsStatsLike>;
  rm(
    path: string,
    options?: { readonly recursive?: boolean; readonly force?: boolean; readonly signal?: AbortSignal },
  ): Promise<void>;
  rename(oldPath: string, newPath: string, options?: { readonly signal?: AbortSignal }): Promise<void>;
}

interface VercelRunCommandParamsLike {
  readonly cmd: string;
  readonly args?: string[];
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly stdout?: Writable;
  readonly stderr?: Writable;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

interface VercelCommandFinishedLike {
  readonly exitCode: number;
}

export interface VercelSandboxLike {
  readonly name: string;
  readonly cwd?: string;
  readonly fs: VercelFileSystemLike;
  writeFiles?(
    files: { readonly path: string; readonly content: Buffer }[],
    opts?: { readonly signal?: AbortSignal },
  ): Promise<void>;
  runCommand(params: VercelRunCommandParamsLike): Promise<VercelCommandFinishedLike>;
  stop(opts?: { readonly signal?: AbortSignal }): Promise<unknown>;
}

interface VercelSandboxCreateParams {
  readonly name?: string;
  readonly image?: string;
  readonly timeout?: number;
  readonly resources?: { readonly vcpus: number };
  readonly networkPolicy?: unknown;
  readonly region?: string;
  readonly ports?: number[];
  readonly env?: Record<string, string>;
  readonly tags?: Record<string, string>;
  readonly persistent?: boolean;
  readonly source?: unknown;
  readonly mounts?: unknown;
  readonly credentials?: unknown;
}

export interface VercelSandboxProviderOptions {
  /** Remote POSIX workspace path inside the microVM. Defaults to `sandbox.cwd` or `"/vercel/sandbox"`. */
  readonly workdir?: string;
  /** Remote POSIX root where read-only `extraReadableRoots` (e.g. `skills/`) are staged. */
  readonly extraStageRoot?: string;
  /** Options forwarded to `Sandbox.create(...)` (host `process.env` is never forwarded automatically). */
  readonly createParams?: Readonly<VercelSandboxCreateParams>;
  /** Seed host `ctx.workdir` files into the remote workspace on open (excluding `.state`/`.fastagent`/`.env*`/`node_modules`). Default: `true`. */
  readonly syncWorkspace?: boolean;
  /** Stop the Vercel Sandbox when the FastAgent session closes. Default: `true`. */
  readonly stopOnClose?: boolean;
  /** Optional factory overriding `Sandbox.create(...)` (useful for custom auth, snapshots, or unit tests). */
  readonly createSandbox?: (ctx: SandboxOpenContext) => Promise<VercelSandboxLike>;
}

interface VercelSandboxModuleLike {
  readonly Sandbox?: {
    create(params?: VercelSandboxCreateParams): Promise<VercelSandboxLike>;
  };
}

async function loadVercelSandboxConstructor(searchRoots: readonly string[] = []): Promise<{
  create(params?: VercelSandboxCreateParams): Promise<VercelSandboxLike>;
}> {
  let mod: VercelSandboxModuleLike | undefined;
  let lastError: unknown;
  try {
    mod = (await import(VERCEL_SANDBOX_PACKAGE)) as VercelSandboxModuleLike;
  } catch (error) {
    lastError = error;
    for (const root of searchRoots) {
      const resolved = resolveFromProject(root, VERCEL_SANDBOX_PACKAGE);
      if (resolved === undefined) continue;
      try {
        mod = (await import(pathToFileURL(resolved).href)) as VercelSandboxModuleLike;
        break;
      } catch (projectError) {
        lastError = projectError;
      }
    }
  }
  if (mod === undefined) {
    throw new SandboxError(
      "unavailable",
      'Vercel SandboxProvider requires the "@vercel/sandbox" peer dependency. Install it with: npm install @vercel/sandbox',
      { cause: lastError },
    );
  }
  if (typeof mod.Sandbox?.create !== "function") {
    throw new SandboxError("unavailable", 'Loaded "@vercel/sandbox" module does not export Sandbox.create()');
  }
  return mod.Sandbox;
}

function isNotFoundError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown; status?: unknown }).code;
  const status = (error as { status?: unknown }).status;
  if (code === "ENOENT" || status === 404) return true;
  return /\bENOENT\b|no such file|not found/i.test(error.message);
}

function classifyVercelError(error: unknown, path?: string): SandboxError {
  if (error instanceof SandboxError) return error;
  const err = error instanceof Error ? error : new Error(String(error));
  const code = (err as { code?: unknown; status?: unknown }).code;
  const status = (err as { status?: unknown }).status;
  let mapped: SandboxErrorCode = "unknown";
  if (err.name === "AbortError" || code === "ABORT_ERR") {
    mapped = "aborted";
  } else if (err.name === "TimeoutError" || /timed?\s*out/i.test(err.message)) {
    mapped = "timeout";
  } else if (isNotFoundError(err)) {
    mapped = "not_found";
  } else if (code === "EISDIR" || /is a directory/i.test(err.message)) {
    mapped = "is_directory";
  } else if (code === "ENOTDIR" || /not a directory/i.test(err.message)) {
    mapped = "not_directory";
  } else if (code === "EACCES" || code === "EPERM" || code === "EROFS" || /permission denied/i.test(err.message)) {
    mapped = "permission_denied";
  } else if (code === "EINVAL" || status === 400) {
    mapped = "invalid";
  } else if (
    status === 401 ||
    status === 403 ||
    status === 503 ||
    err.name === "APIError" ||
    err.name === "StreamError"
  ) {
    mapped = "unavailable";
  }
  return new SandboxError(mapped, err.message, {
    ...(path === undefined ? {} : { path }),
    cause: err,
  });
}

function fileKindOf(stats: {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}): SandboxFileKind | undefined {
  if (stats.isFile()) return "file";
  if (stats.isDirectory()) return "directory";
  if (stats.isSymbolicLink()) return "symlink";
  return undefined;
}

function createChunkWritable(onText: (text: string) => void): Writable {
  const decoder = new TextDecoder("utf-8");
  return new Writable({
    write(chunk, _encoding, callback) {
      const text =
        typeof chunk === "string"
          ? chunk
          : decoder.decode(chunk instanceof Uint8Array ? chunk : Buffer.from(chunk), { stream: true });
      if (text.length > 0) onText(text);
      callback();
    },
    final(callback) {
      const tail = decoder.decode();
      if (tail.length > 0) onText(tail);
      callback();
    },
  });
}

function finishWritable(stream: Writable | undefined): Promise<void> {
  if (stream === undefined || stream.destroyed || stream.writableFinished) return Promise.resolve();
  return new Promise<void>((resolve) => {
    stream.once("error", () => resolve());
    stream.end(() => resolve());
  });
}

async function uploadStagedFiles(
  sandbox: VercelSandboxLike,
  files: readonly { readonly remotePath: string; readonly bytes: Uint8Array }[],
): Promise<void> {
  if (files.length === 0) return;
  const parentDirs = new Set(files.map((file) => posix.dirname(file.remotePath)));
  for (const dir of [...parentDirs].toSorted()) {
    await sandbox.fs.mkdir(dir, { recursive: true });
  }
  if (typeof sandbox.writeFiles === "function") {
    await sandbox.writeFiles(files.map((file) => ({ path: file.remotePath, content: Buffer.from(file.bytes) })));
    return;
  }
  for (const file of files) {
    await sandbox.fs.writeFile(file.remotePath, file.bytes);
  }
}

/** Create a Vercel Sandbox Linux MicroVM `SandboxProvider` compatible with both `pi-durable` and `dsh`. */
export function createVercelSandboxProvider(options: VercelSandboxProviderOptions = {}): SandboxProvider {
  const extraStageRoot = options.extraStageRoot ?? DEFAULT_EXTRA_STAGE_ROOT;
  const syncWorkspace = options.syncWorkspace ?? true;
  const stopOnClose = options.stopOnClose ?? true;

  if (options.workdir !== undefined && !posix.isAbsolute(options.workdir)) {
    throw new SandboxError("invalid", `Vercel Sandbox workdir must be an absolute POSIX path: ${options.workdir}`);
  }
  if (!posix.isAbsolute(extraStageRoot)) {
    throw new SandboxError(
      "invalid",
      `Vercel Sandbox extraStageRoot must be an absolute POSIX path: ${extraStageRoot}`,
    );
  }

  return {
    name: "vercel-sandbox",
    secretNames: ["VERCEL_OIDC_TOKEN", "VERCEL_TOKEN", "VERCEL_TEAM_ID", "VERCEL_PROJECT_ID"],

    async open(ctx: SandboxOpenContext): Promise<SandboxSession> {
      if (ctx.mode !== "off" && ctx.mode !== "workspace" && ctx.mode !== "read-only") {
        throw new SandboxError("invalid", `Invalid sandbox mode: ${String(ctx.mode)}`);
      }

      const sandbox =
        options.createSandbox !== undefined
          ? await options.createSandbox(ctx)
          : await (async () => {
              const SandboxCtor = await loadVercelSandboxConstructor([ctx.workdir, ...(ctx.extraReadableRoots ?? [])]);
              const baseParams = options.createParams ?? {};
              const baseTags = baseParams.tags;
              const tags =
                baseTags === undefined
                  ? { fastagentInstance: ctx.instanceName }
                  : "fastagentInstance" in baseTags || Object.keys(baseTags).length < 5
                    ? { ...baseTags, fastagentInstance: ctx.instanceName }
                    : { ...baseTags };
              const inferredCredentials =
                baseParams.credentials !== undefined
                  ? baseParams.credentials
                  : ctx.secrets?.VERCEL_TOKEN !== undefined &&
                      ctx.secrets.VERCEL_TEAM_ID !== undefined &&
                      ctx.secrets.VERCEL_PROJECT_ID !== undefined
                    ? {
                        token: ctx.secrets.VERCEL_TOKEN,
                        teamId: ctx.secrets.VERCEL_TEAM_ID,
                        projectId: ctx.secrets.VERCEL_PROJECT_ID,
                      }
                    : ctx.secrets?.VERCEL_OIDC_TOKEN !== undefined
                      ? { token: ctx.secrets.VERCEL_OIDC_TOKEN }
                      : undefined;
              const params: VercelSandboxCreateParams = {
                ...baseParams,
                ...(inferredCredentials === undefined ? {} : { credentials: inferredCredentials }),
                ...(baseParams.env === undefined ? {} : { env: { ...baseParams.env } }),
                tags,
              };
              try {
                return await SandboxCtor.create(params);
              } catch (error) {
                throw classifyVercelError(error);
              }
            })();

      try {
        const remoteWorkdir = options.workdir ?? sandbox.cwd ?? DEFAULT_VERCEL_WORKDIR;
        if (!posix.isAbsolute(remoteWorkdir)) {
          throw new SandboxError("invalid", `Vercel Sandbox workdir must be an absolute POSIX path: ${remoteWorkdir}`);
        }
        await sandbox.fs.mkdir(remoteWorkdir, { recursive: true });

        if (syncWorkspace) {
          const workspaceFiles = await collectStageableFiles(ctx.workdir, remoteWorkdir, {
            excludeNames: DEFAULT_WORKSPACE_STAGE_EXCLUDES,
          });
          await uploadStagedFiles(sandbox, workspaceFiles);
        }

        const extraRootMappings: RemoteExtraRootMapping[] = [];
        for (const [index, hostExtra] of (ctx.extraReadableRoots ?? []).entries()) {
          const remoteSlot = posix.join(extraStageRoot, `root-${index}`);
          const staged = await collectStageableFiles(hostExtra, remoteSlot);
          if (staged.length > 0) {
            await sandbox.fs.mkdir(remoteSlot, { recursive: true });
            await uploadStagedFiles(sandbox, staged);
          }
          extraRootMappings.push({ hostRoot: hostExtra, remoteRoot: remoteSlot });
        }

        const router = createRemotePathRouter({
          hostWorkdir: ctx.workdir,
          remoteWorkdir,
          mode: ctx.mode,
          ...(ctx.protectedPaths === undefined ? {} : { hostProtectedPaths: ctx.protectedPaths }),
          extraRootMappings,
        });

        let closed = false;
        let closePromise: Promise<void> | undefined;
        const activeAborts = new Set<AbortController>();

        const ensureOpen = (signal?: AbortSignal, path?: string): void => {
          if (signal?.aborted) {
            throw new SandboxError("aborted", "Operation aborted", path === undefined ? undefined : { path });
          }
          if (closed) {
            throw new SandboxError(
              "unavailable",
              "Sandbox session is closed",
              path === undefined ? undefined : { path },
            );
          }
        };

        return {
          id: `vercel-sandbox:${sandbox.name}`,
          workdir: router.workdir,
          mode: ctx.mode,

          resolvePath(path: string, access: "read" | "write" = "read"): string {
            return access === "write" ? router.resolveWrite(path).virtualPath : router.resolveRead(path).virtualPath;
          },

          async stat(path: string, signal?: AbortSignal): Promise<SandboxFileInfo | undefined> {
            ensureOpen(signal, path);
            const { virtualPath, remotePath } = router.resolveRead(path);
            try {
              const st = await sandbox.fs.lstat(remotePath, signal === undefined ? undefined : { signal });
              const kind = fileKindOf(st);
              if (kind === undefined) {
                throw new SandboxError("invalid", `Unsupported file type: ${path}`, { path });
              }
              return {
                name: posix.basename(virtualPath),
                path: virtualPath,
                kind,
                size: st.size,
                mtimeMs: st.mtimeMs,
              };
            } catch (error) {
              if (isNotFoundError(error)) return undefined;
              throw classifyVercelError(error, path);
            }
          },

          async readBytes(
            path: string,
            readOpts?: { readonly offset?: number; readonly length?: number; readonly signal?: AbortSignal },
          ): Promise<Uint8Array> {
            ensureOpen(readOpts?.signal, path);
            const { remotePath } = router.resolveRead(path);
            try {
              const st = await sandbox.fs
                .lstat(remotePath, readOpts?.signal === undefined ? undefined : { signal: readOpts.signal })
                .catch((err: unknown) => {
                  if (isNotFoundError(err)) return undefined;
                  throw err;
                });
              if (st === undefined) {
                throw new SandboxError("not_found", `File not found: ${path}`, { path });
              }
              if (st.isDirectory()) {
                throw new SandboxError("is_directory", `Cannot read directory: ${path}`, { path });
              }
              const raw = await sandbox.fs.readFile(
                remotePath,
                readOpts?.signal === undefined ? undefined : { signal: readOpts.signal },
              );
              const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
              const offset = readOpts?.offset ?? 0;
              if (offset >= bytes.byteLength) return new Uint8Array(0);
              const end =
                readOpts?.length === undefined
                  ? bytes.byteLength
                  : Math.min(bytes.byteLength, offset + Math.max(0, readOpts.length));
              return offset === 0 && end === bytes.byteLength ? bytes : bytes.subarray(offset, end);
            } catch (error) {
              throw classifyVercelError(error, path);
            }
          },

          async writeBytes(path: string, content: string | Uint8Array, signal?: AbortSignal): Promise<void> {
            ensureOpen(signal, path);
            const { remotePath } = router.resolveWrite(path, "Write");
            try {
              const parent = posix.dirname(remotePath);
              if (parent !== router.workdir) {
                await sandbox.fs.mkdir(parent, {
                  recursive: true,
                  ...(signal === undefined ? {} : { signal }),
                });
              }
              await sandbox.fs.writeFile(remotePath, content, signal === undefined ? undefined : { signal });
            } catch (error) {
              throw classifyVercelError(error, path);
            }
          },

          async listDir(path: string, signal?: AbortSignal): Promise<readonly SandboxFileInfo[]> {
            ensureOpen(signal, path);
            const { virtualPath, remotePath } = router.resolveRead(path);
            try {
              const entries = await sandbox.fs.readdir(remotePath, {
                withFileTypes: true,
                ...(signal === undefined ? {} : { signal }),
              });
              const out: SandboxFileInfo[] = [];
              for (const entry of entries) {
                const entryRemote = posix.join(remotePath, entry.name);
                let st: VercelFsStatsLike;
                try {
                  st = await sandbox.fs.lstat(entryRemote, signal === undefined ? undefined : { signal });
                } catch (err) {
                  if (isNotFoundError(err)) continue;
                  throw err;
                }
                const kind = fileKindOf(st) ?? fileKindOf(entry);
                if (kind !== undefined) {
                  out.push({
                    name: entry.name,
                    path: posix.join(virtualPath, entry.name),
                    kind,
                    size: st.size,
                    mtimeMs: st.mtimeMs,
                  });
                }
              }
              return out.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
            } catch (error) {
              throw classifyVercelError(error, path);
            }
          },

          async mkdir(
            path: string,
            mkdirOpts?: { readonly recursive?: boolean; readonly signal?: AbortSignal },
          ): Promise<void> {
            ensureOpen(mkdirOpts?.signal, path);
            const { remotePath } = router.resolveWrite(path, "Create directory");
            try {
              await sandbox.fs.mkdir(remotePath, {
                recursive: mkdirOpts?.recursive ?? true,
                ...(mkdirOpts?.signal === undefined ? {} : { signal: mkdirOpts.signal }),
              });
            } catch (error) {
              throw classifyVercelError(error, path);
            }
          },

          async remove(
            path: string,
            rmOpts?: { readonly recursive?: boolean; readonly force?: boolean; readonly signal?: AbortSignal },
          ): Promise<void> {
            ensureOpen(rmOpts?.signal, path);
            const { remotePath } = router.resolveWrite(path, "Remove");
            try {
              await sandbox.fs.rm(remotePath, {
                recursive: rmOpts?.recursive ?? false,
                force: rmOpts?.force ?? false,
                ...(rmOpts?.signal === undefined ? {} : { signal: rmOpts.signal }),
              });
            } catch (error) {
              throw classifyVercelError(error, path);
            }
          },

          async rename(sourcePath: string, destinationPath: string, signal?: AbortSignal): Promise<void> {
            ensureOpen(signal, sourcePath);
            const src = router.resolveWrite(sourcePath, "Rename");
            const dest = router.resolveWrite(destinationPath, "Rename");
            try {
              const destParent = posix.dirname(dest.remotePath);
              if (destParent !== router.workdir) {
                await sandbox.fs.mkdir(destParent, {
                  recursive: true,
                  ...(signal === undefined ? {} : { signal }),
                });
              }
              await sandbox.fs.rename(src.remotePath, dest.remotePath, signal === undefined ? undefined : { signal });
            } catch (error) {
              throw classifyVercelError(error, sourcePath);
            }
          },

          async exec(request: SandboxExecRequest): Promise<SandboxExecResult> {
            ensureOpen(request.signal);
            if (ctx.mode === "read-only") {
              throw new SandboxError("permission_denied", "Command execution denied: sandbox is in read-only mode");
            }
            const execCwd = router.resolveCwd(request.cwd);
            let cmd: string;
            let args: string[];
            if (typeof request.command === "string") {
              cmd = "/bin/sh";
              args = ["-c", request.command];
            } else {
              if (request.command.length === 0) {
                throw new SandboxError("invalid", "Command argv must not be empty");
              }
              cmd = request.command[0] as string;
              args = [...request.command.slice(1)];
            }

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

            const stdoutStream =
              request.onOutput === undefined
                ? undefined
                : createChunkWritable((text) => request.onOutput?.({ stream: "stdout", text }));
            const stderrStream =
              request.onOutput === undefined
                ? undefined
                : createChunkWritable((text) => request.onOutput?.({ stream: "stderr", text }));

            try {
              const env: Record<string, string> = request.env === undefined ? {} : { ...request.env };
              const finished = await sandbox.runCommand({
                cmd,
                args,
                cwd: execCwd,
                env,
                signal: execController.signal,
                ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
                ...(stdoutStream === undefined ? {} : { stdout: stdoutStream }),
                ...(stderrStream === undefined ? {} : { stderr: stderrStream }),
              });
              await Promise.all([finishWritable(stdoutStream), finishWritable(stderrStream)]);
              return { exitCode: finished.exitCode };
            } catch (error) {
              stdoutStream?.destroy();
              stderrStream?.destroy();
              if (timedOut) {
                throw new SandboxError("timeout", `Command timed out after ${String(request.timeoutMs)}ms`, {
                  cause: error,
                });
              }
              if (execController.signal.aborted || request.signal?.aborted) {
                throw new SandboxError("aborted", "Command aborted", { cause: error });
              }
              throw classifyVercelError(error);
            } finally {
              if (timer !== undefined) clearTimeout(timer);
              request.signal?.removeEventListener("abort", forwardAbort);
              activeAborts.delete(execController);
            }
          },

          close(): Promise<void> {
            if (closePromise !== undefined) return closePromise;
            closed = true;
            for (const controller of activeAborts) controller.abort();
            activeAborts.clear();
            closePromise = stopOnClose
              ? sandbox.stop().then(
                  () => undefined,
                  () => undefined,
                )
              : Promise.resolve();
            return closePromise;
          },
        };
      } catch (error) {
        if (stopOnClose) {
          await sandbox.stop().catch(() => undefined);
        }
        throw classifyVercelError(error);
      }
    },
  };
}
