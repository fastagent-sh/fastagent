/**
 * E2B Firecracker MicroVM `SandboxProvider` adapter (`@fastagent-sh/fastagent/sandboxes/e2b`).
 * Translates FastAgent's harness-neutral `SandboxSession` onto E2B's `Sandbox` SDK (`files` + `commands`),
 * enforcing POSIX workspace confinement, `read-only` refusal, protected `.state`/`.fastagent` paths,
 * `extraReadableRoots` staging, streamed `exec`, timeout/abort cancellation, and zero host secret leakage.
 */
import { posix } from "node:path";
import {
  SandboxError,
  formatPosixCommand,
  type SandboxErrorCode,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxFileInfo,
  type SandboxFileKind,
  type SandboxOpenContext,
  type SandboxProvider,
  type SandboxSession,
} from "../harness.ts";
import {
  assertValidSandboxMode,
  createRemoteSessionLifecycle,
  loadOptionalSandboxPeer,
  sliceReadBytes,
  stageRemoteWorkspace,
} from "./shared.ts";

const DEFAULT_E2B_WORKDIR = "/home/user/workspace";
const DEFAULT_EXTRA_STAGE_ROOT = "/tmp/fastagent-extra-ro";
const E2B_PACKAGE_NAME = "e2b";

interface E2bRequestOpts {
  readonly signal?: AbortSignal;
  readonly requestTimeoutMs?: number;
}

interface E2bEntryInfoLike {
  readonly name: string;
  readonly path: string;
  readonly type?: string;
  readonly size?: number;
  readonly modifiedTime?: Date;
}

interface E2bFilesLike {
  read(path: string, opts: E2bRequestOpts & { readonly format: "bytes" }): Promise<Uint8Array>;
  write(path: string, data: string | Uint8Array, opts?: E2bRequestOpts): Promise<unknown>;
  writeFiles?(
    files: { readonly path: string; readonly data: string | Uint8Array }[],
    opts?: E2bRequestOpts,
  ): Promise<unknown>;
  list(path: string, opts?: E2bRequestOpts & { readonly depth?: number }): Promise<readonly E2bEntryInfoLike[]>;
  makeDir(path: string, opts?: E2bRequestOpts): Promise<boolean>;
  rename(oldPath: string, newPath: string, opts?: E2bRequestOpts): Promise<unknown>;
  remove(path: string, opts?: E2bRequestOpts): Promise<void>;
  getInfo(path: string, opts?: E2bRequestOpts): Promise<E2bEntryInfoLike>;
}

interface E2bCommandResultLike {
  readonly exitCode: number;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly error?: string;
}

interface E2bCommandRunOpts extends E2bRequestOpts {
  readonly cwd?: string;
  readonly envs?: Record<string, string>;
  readonly shell?: readonly string[];
  readonly onStdout?: (data: string) => void | Promise<void>;
  readonly onStderr?: (data: string) => void | Promise<void>;
  readonly timeoutMs?: number;
}

interface E2bCommandsLike {
  run(cmd: string, opts?: E2bCommandRunOpts): Promise<E2bCommandResultLike>;
}

export interface E2bSandboxLike {
  readonly sandboxId: string;
  readonly files: E2bFilesLike;
  readonly commands: E2bCommandsLike;
  kill(opts?: E2bRequestOpts): Promise<unknown>;
}

interface E2bCreateParams {
  readonly template?: string;
  readonly apiKey?: string;
  readonly domain?: string;
  readonly timeoutMs?: number;
  readonly metadata?: Record<string, string>;
  readonly envs?: Record<string, string>;
  readonly allowInternetAccess?: boolean;
  readonly cpuCount?: number;
  readonly memoryMB?: number;
}

export interface E2bSandboxProviderOptions {
  /** Remote POSIX workspace path inside the E2B microVM. Default: `"/home/user/workspace"`. */
  readonly workdir?: string;
  /** Remote POSIX root where read-only `extraReadableRoots` (e.g. `skills/`) are staged. */
  readonly extraStageRoot?: string;
  /** E2B sandbox template name or ID (forwarded to `Sandbox.create`). */
  readonly template?: string;
  /** Explicit E2B API key (defaults to E2B SDK's `E2B_API_KEY` resolution when omitted). */
  readonly apiKey?: string;
  /** Optional custom E2B API domain. */
  readonly domain?: string;
  /** Sandbox lifetime timeout in milliseconds passed to `Sandbox.create`. */
  readonly timeoutMs?: number;
  /** Static metadata tags attached to created sandboxes. */
  readonly metadata?: Readonly<Record<string, string>>;
  /** Explicit sandbox-level environment variables (host `process.env` is never forwarded automatically). */
  readonly envs?: Readonly<Record<string, string>>;
  /** Whether the sandbox may access the public internet. */
  readonly allowInternetAccess?: boolean;
  /** vCPU allocation passed to `Sandbox.create`. */
  readonly cpuCount?: number;
  /** Memory allocation in MiB passed to `Sandbox.create`. */
  readonly memoryMB?: number;
  /** Custom shell argv passed to `sandbox.commands.run` (default: `["/bin/sh", "-c"]`). */
  readonly shell?: readonly string[];
  /** Seed host `ctx.workdir` files into the remote workspace on open (excluding `.state`/`.fastagent`/`.env*`/`node_modules`). Default: `true`. */
  readonly syncWorkspace?: boolean;
  /** Kill the E2B sandbox when the FastAgent session closes. Default: `true`. */
  readonly killOnClose?: boolean;
  /** Optional factory overriding `Sandbox.create(...)` (useful for custom templates, reconnects, or unit tests). */
  readonly createSandbox?: (ctx: SandboxOpenContext) => Promise<E2bSandboxLike>;
}

interface E2bModuleLike {
  readonly Sandbox?: {
    create(opts?: E2bCreateParams): Promise<E2bSandboxLike>;
  };
}

async function loadE2bSandboxConstructor(
  searchRoots: readonly string[] = [],
): Promise<{ create(opts?: E2bCreateParams): Promise<E2bSandboxLike> }> {
  const mod = await loadOptionalSandboxPeer<E2bModuleLike>(E2B_PACKAGE_NAME, "E2B SandboxProvider", searchRoots);
  if (typeof mod.Sandbox?.create !== "function") {
    throw new SandboxError("unavailable", 'Loaded "e2b" module does not export Sandbox.create()');
  }
  return mod.Sandbox;
}

function isNotFoundError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown; status?: unknown }).code;
  const status = (error as { status?: unknown }).status;
  if (code === "ENOENT" || status === 404) return true;
  if (error.name === "NotFoundError" || error.name === "FileNotFoundError") return true;
  return /\bnot found\b|no such file/i.test(error.message);
}

function isCommandExitError(error: unknown): error is Error & { readonly exitCode: number } {
  if (!(error instanceof Error)) return false;
  const candidate = error as { exitCode?: unknown };
  return (
    typeof candidate.exitCode === "number" &&
    Number.isInteger(candidate.exitCode) &&
    (error.name === "CommandExitError" || candidate.exitCode !== 0)
  );
}

function classifyE2bError(error: unknown, path?: string): SandboxError {
  if (error instanceof SandboxError) return error;
  const err = error instanceof Error ? error : new Error(String(error));
  const code = (err as { code?: unknown }).code;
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
  } else if (code === "EACCES" || code === "EPERM" || /permission denied/i.test(err.message)) {
    mapped = "permission_denied";
  } else if (err.name === "InvalidArgumentError" || code === "EINVAL") {
    mapped = "invalid";
  } else if (
    err.name === "AuthenticationError" ||
    err.name === "SandboxNotFoundError" ||
    err.name === "SandboxNotRunningError" ||
    err.name === "SandboxUnreachableError" ||
    err.name === "ServiceBusyError"
  ) {
    mapped = "unavailable";
  }
  return new SandboxError(mapped, err.message, {
    ...(path === undefined ? {} : { path }),
    cause: err,
  });
}

function mapFileKind(type: string | undefined): SandboxFileKind {
  if (type === "dir" || type === "directory") return "directory";
  if (type === "symlink") return "symlink";
  return "file";
}

function toSandboxFileInfo(entry: E2bEntryInfoLike, virtualPath: string): SandboxFileInfo {
  return {
    name: entry.name || posix.basename(virtualPath),
    path: virtualPath,
    kind: mapFileKind(entry.type),
    size: typeof entry.size === "number" ? entry.size : 0,
    mtimeMs: entry.modifiedTime instanceof Date ? entry.modifiedTime.getTime() : 0,
  };
}

async function uploadE2bStagedFiles(
  files: E2bFilesLike,
  staged: readonly { readonly remotePath: string; readonly bytes: Uint8Array }[],
): Promise<void> {
  if (staged.length === 0) return;
  if (typeof files.writeFiles === "function") {
    await files.writeFiles(staged.map((file) => ({ path: file.remotePath, data: file.bytes })));
    return;
  }
  for (const file of staged) {
    await files.write(file.remotePath, file.bytes);
  }
}

/** Create an E2B Firecracker MicroVM `SandboxProvider` compatible with both `pi-durable` and `dsh`. */
export function createE2bSandboxProvider(options: E2bSandboxProviderOptions = {}): SandboxProvider {
  const remoteWorkdir = options.workdir ?? DEFAULT_E2B_WORKDIR;
  const extraStageRoot = options.extraStageRoot ?? DEFAULT_EXTRA_STAGE_ROOT;
  const shell = options.shell ?? ["/bin/sh", "-c"];
  const syncWorkspace = options.syncWorkspace ?? true;
  const killOnClose = options.killOnClose ?? true;

  if (!posix.isAbsolute(remoteWorkdir)) {
    throw new SandboxError("invalid", `E2B workdir must be an absolute POSIX path: ${remoteWorkdir}`);
  }
  if (!posix.isAbsolute(extraStageRoot)) {
    throw new SandboxError("invalid", `E2B extraStageRoot must be an absolute POSIX path: ${extraStageRoot}`);
  }

  return {
    name: "e2b",
    secretNames: ["E2B_API_KEY", "E2B_DOMAIN"],

    async open(ctx: SandboxOpenContext): Promise<SandboxSession> {
      assertValidSandboxMode(ctx.mode);

      const sandbox =
        options.createSandbox !== undefined
          ? await options.createSandbox(ctx)
          : await (async () => {
              const SandboxCtor = await loadE2bSandboxConstructor([ctx.workdir, ...(ctx.extraReadableRoots ?? [])]);
              const resolvedApiKey = options.apiKey ?? ctx.secrets?.E2B_API_KEY;
              const resolvedDomain = options.domain ?? ctx.secrets?.E2B_DOMAIN;
              const createParams: E2bCreateParams = {
                ...(options.template === undefined ? {} : { template: options.template }),
                ...(resolvedApiKey === undefined ? {} : { apiKey: resolvedApiKey }),
                ...(resolvedDomain === undefined ? {} : { domain: resolvedDomain }),
                ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
                ...(options.allowInternetAccess === undefined
                  ? {}
                  : { allowInternetAccess: options.allowInternetAccess }),
                ...(options.cpuCount === undefined ? {} : { cpuCount: options.cpuCount }),
                ...(options.memoryMB === undefined ? {} : { memoryMB: options.memoryMB }),
                ...(options.envs === undefined ? {} : { envs: { ...options.envs } }),
                metadata: {
                  ...options.metadata,
                  fastagentInstance: ctx.instanceName,
                },
              };
              try {
                return await SandboxCtor.create(createParams);
              } catch (error) {
                throw classifyE2bError(error);
              }
            })();

      try {
        const router = await stageRemoteWorkspace({
          ctx,
          remoteWorkdir,
          extraStageRoot,
          syncWorkspace,
          makeDir: async (remotePath) => {
            await sandbox.files.makeDir(remotePath);
          },
          uploadFiles: (staged) => uploadE2bStagedFiles(sandbox.files, staged),
        });
        const lifecycle = createRemoteSessionLifecycle(killOnClose ? () => sandbox.kill() : undefined);

        return {
          id: `e2b:${sandbox.sandboxId}`,
          workdir: router.workdir,
          mode: ctx.mode,

          resolvePath(path: string, access: "read" | "write" = "read"): string {
            return access === "write" ? router.resolveWrite(path).virtualPath : router.resolveRead(path).virtualPath;
          },

          async stat(path: string, signal?: AbortSignal): Promise<SandboxFileInfo | undefined> {
            lifecycle.ensureOpen(signal, path);
            const { virtualPath, remotePath } = router.resolveRead(path);
            try {
              const info = await sandbox.files.getInfo(remotePath, signal === undefined ? undefined : { signal });
              return toSandboxFileInfo(info, virtualPath);
            } catch (error) {
              if (isNotFoundError(error)) return undefined;
              throw classifyE2bError(error, path);
            }
          },

          async readBytes(
            path: string,
            readOpts?: { readonly offset?: number; readonly length?: number; readonly signal?: AbortSignal },
          ): Promise<Uint8Array> {
            lifecycle.ensureOpen(readOpts?.signal, path);
            const { remotePath } = router.resolveRead(path);
            try {
              const info = await sandbox.files
                .getInfo(remotePath, readOpts?.signal === undefined ? undefined : { signal: readOpts.signal })
                .catch((err: unknown) => {
                  if (isNotFoundError(err)) return undefined;
                  throw err;
                });
              if (info === undefined) {
                throw new SandboxError("not_found", `File not found: ${path}`, { path });
              }
              if (mapFileKind(info.type) === "directory") {
                throw new SandboxError("is_directory", `Cannot read directory: ${path}`, { path });
              }
              const bytes = await sandbox.files.read(remotePath, {
                format: "bytes",
                ...(readOpts?.signal === undefined ? {} : { signal: readOpts.signal }),
              });
              return sliceReadBytes(bytes, readOpts?.offset, readOpts?.length);
            } catch (error) {
              throw classifyE2bError(error, path);
            }
          },

          async writeBytes(path: string, content: string | Uint8Array, signal?: AbortSignal): Promise<void> {
            lifecycle.ensureOpen(signal, path);
            const { remotePath } = router.resolveWrite(path, "Write");
            try {
              await sandbox.files.write(remotePath, content, signal === undefined ? undefined : { signal });
            } catch (error) {
              throw classifyE2bError(error, path);
            }
          },

          async listDir(path: string, signal?: AbortSignal): Promise<readonly SandboxFileInfo[]> {
            lifecycle.ensureOpen(signal, path);
            const { virtualPath, remotePath } = router.resolveRead(path);
            try {
              const entries = await sandbox.files.list(remotePath, {
                depth: 1,
                ...(signal === undefined ? {} : { signal }),
              });
              return entries
                .map((entry) => {
                  const name = entry.name || posix.basename(entry.path);
                  return toSandboxFileInfo(entry, posix.join(virtualPath, name));
                })
                .toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
            } catch (error) {
              throw classifyE2bError(error, path);
            }
          },

          async mkdir(
            path: string,
            mkdirOpts?: { readonly recursive?: boolean; readonly signal?: AbortSignal },
          ): Promise<void> {
            lifecycle.ensureOpen(mkdirOpts?.signal, path);
            const { remotePath } = router.resolveWrite(path, "Create directory");
            try {
              if (mkdirOpts?.recursive === false) {
                const parent = posix.dirname(remotePath);
                if (parent !== remotePath) {
                  try {
                    await sandbox.files.getInfo(
                      parent,
                      mkdirOpts.signal === undefined ? undefined : { signal: mkdirOpts.signal },
                    );
                  } catch (err) {
                    if (isNotFoundError(err)) {
                      throw new SandboxError("not_found", `Parent directory not found: ${parent}`, { path });
                    }
                    throw err;
                  }
                }
              }
              await sandbox.files.makeDir(
                remotePath,
                mkdirOpts?.signal === undefined ? undefined : { signal: mkdirOpts.signal },
              );
            } catch (error) {
              throw classifyE2bError(error, path);
            }
          },

          async remove(
            path: string,
            rmOpts?: { readonly recursive?: boolean; readonly force?: boolean; readonly signal?: AbortSignal },
          ): Promise<void> {
            lifecycle.ensureOpen(rmOpts?.signal, path);
            const { remotePath } = router.resolveWrite(path, "Remove");
            try {
              const info = await sandbox.files
                .getInfo(remotePath, rmOpts?.signal === undefined ? undefined : { signal: rmOpts.signal })
                .catch((err: unknown) => {
                  if (isNotFoundError(err)) return undefined;
                  throw err;
                });
              if (info === undefined) {
                if (rmOpts?.force === true) return;
                throw new SandboxError("not_found", `Path not found: ${path}`, { path });
              }
              if (mapFileKind(info.type) === "directory" && rmOpts?.recursive !== true) {
                throw new SandboxError("is_directory", `Cannot remove directory without recursive: ${path}`, { path });
              }
              await sandbox.files.remove(
                remotePath,
                rmOpts?.signal === undefined ? undefined : { signal: rmOpts.signal },
              );
            } catch (error) {
              throw classifyE2bError(error, path);
            }
          },

          async rename(sourcePath: string, destinationPath: string, signal?: AbortSignal): Promise<void> {
            lifecycle.ensureOpen(signal, sourcePath);
            const src = router.resolveWrite(sourcePath, "Rename");
            const dest = router.resolveWrite(destinationPath, "Rename");
            try {
              const destParent = posix.dirname(dest.remotePath);
              if (destParent !== router.workdir) {
                await sandbox.files.makeDir(destParent, signal === undefined ? undefined : { signal });
              }
              await sandbox.files.rename(
                src.remotePath,
                dest.remotePath,
                signal === undefined ? undefined : { signal },
              );
            } catch (error) {
              throw classifyE2bError(error, sourcePath);
            }
          },

          async exec(request: SandboxExecRequest): Promise<SandboxExecResult> {
            lifecycle.ensureOpen(request.signal);
            if (ctx.mode === "read-only") {
              throw new SandboxError("permission_denied", "Command execution denied: sandbox is in read-only mode");
            }
            const execCwd = router.resolveCwd(request.cwd);
            const commandString = formatPosixCommand(request.command);
            const envs: Record<string, string> = request.env === undefined ? {} : { ...request.env };
            return lifecycle.runExec(
              request,
              async (signal) => {
                const result = await sandbox.commands.run(commandString, {
                  cwd: execCwd,
                  envs,
                  shell,
                  signal,
                  ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
                  onStdout: (text) => {
                    if (text.length > 0) request.onOutput?.({ stream: "stdout", text });
                  },
                  onStderr: (text) => {
                    if (text.length > 0) request.onOutput?.({ stream: "stderr", text });
                  },
                });
                return { exitCode: result.exitCode };
              },
              (error) => {
                if (isCommandExitError(error)) return { exitCode: error.exitCode };
                throw classifyE2bError(error);
              },
            );
          },

          close: () => lifecycle.close(),
        };
      } catch (error) {
        if (killOnClose) {
          await sandbox.kill().catch(() => undefined);
        }
        throw classifyE2bError(error);
      }
    },
  };
}
