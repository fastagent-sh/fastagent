/**
 * OpenSandbox `SandboxProvider` adapter (`@fastagent-sh/fastagent/sandboxes/opensandbox`).
 * Translates FastAgent's harness-neutral `SandboxSession` onto Alibaba's official OpenSandbox TypeScript SDK
 * (`@alibaba-group/opensandbox@^1.3.0`: `Sandbox.create`, `sandbox.files`, `sandbox.commands`, `sandbox.kill`,
 * `sandbox.close`), enforcing POSIX workspace confinement, `read-only` refusal, protected `.state`/`.fastagent`/`.env`
 * paths, `extraReadableRoots` staging, streamed `exec`, timeout/abort cancellation, and zero host secret leakage.
 */
import { posix } from "node:path";
import {
  SandboxError,
  type SandboxErrorCode,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxFileInfo,
  type SandboxFileKind,
  type SandboxOpenContext,
  type SandboxProvider,
  type SandboxSession,
  type StagedFile,
} from "../harness.ts";
import {
  assertValidSandboxMode,
  createRemoteSessionLifecycle,
  loadOptionalSandboxPeer,
  sliceReadBytes,
  stageRemoteWorkspace,
} from "./shared.ts";

const DEFAULT_OPENSANDBOX_WORKDIR = "/workspace";
const DEFAULT_EXTRA_STAGE_ROOT = "/tmp/fastagent-extra-ro";
const DEFAULT_OPENSANDBOX_IMAGE = "ubuntu";
const OPENSANDBOX_PACKAGE_NAME = "@alibaba-group/opensandbox";

interface OpenSandboxFileInfoLike {
  readonly path: string;
  readonly type?: "file" | "directory" | "symlink" | "other" | string;
  readonly size?: number;
  readonly modifiedAt?: Date;
}

interface OpenSandboxWriteEntryLike {
  readonly path: string;
  readonly data?: string | Uint8Array;
}

interface OpenSandboxFilesLike {
  getFileInfo(paths: string[]): Promise<Record<string, OpenSandboxFileInfoLike>>;
  listDirectory(entry: { readonly path: string; readonly depth?: number }): Promise<readonly OpenSandboxFileInfoLike[]>;
  createDirectories(entries: { readonly path: string }[]): Promise<void>;
  deleteDirectories(paths: string[]): Promise<void>;
  deleteFiles(paths: string[]): Promise<void>;
  writeFiles(entries: OpenSandboxWriteEntryLike[]): Promise<void>;
  readBytes(path: string, opts?: { readonly offset?: number; readonly limit?: number }): Promise<Uint8Array>;
  moveFiles(entries: { readonly src: string; readonly dest: string }[]): Promise<void>;
}

interface OpenSandboxOutputMessageLike {
  readonly text: string;
}

interface OpenSandboxExecutionErrorLike {
  readonly name: string;
  readonly value: string;
  readonly exitCode?: number;
}

interface OpenSandboxExecutionLike {
  readonly exitCode?: number | null;
  readonly error?: OpenSandboxExecutionErrorLike;
}

interface OpenSandboxRunCommandOptsLike {
  readonly workingDirectory?: string;
  readonly timeoutSeconds?: number;
  readonly envs?: Record<string, string>;
}

interface OpenSandboxExecutionHandlersLike {
  readonly onStdout?: (msg: OpenSandboxOutputMessageLike) => void | Promise<void>;
  readonly onStderr?: (msg: OpenSandboxOutputMessageLike) => void | Promise<void>;
  readonly skipAccumulation?: boolean;
}

interface OpenSandboxCommandsLike {
  run(
    command: string | string[],
    opts?: OpenSandboxRunCommandOptsLike,
    handlers?: OpenSandboxExecutionHandlersLike,
    signal?: AbortSignal,
  ): Promise<OpenSandboxExecutionLike>;
}

export interface OpenSandboxLike {
  readonly id: string;
  readonly files: OpenSandboxFilesLike;
  readonly commands: OpenSandboxCommandsLike;
  kill(): Promise<unknown>;
  close(): Promise<unknown>;
}

interface OpenSandboxConnectionConfigLike {
  readonly domain?: string;
  readonly apiKey?: string;
  readonly protocol?: "http" | "https";
  readonly requestTimeoutSeconds?: number;
  readonly headers?: Record<string, string>;
}

interface OpenSandboxCreateOptionsLike {
  readonly connectionConfig?: OpenSandboxConnectionConfigLike | unknown;
  readonly image?:
    | string
    | { readonly uri: string; readonly auth?: { readonly username: string; readonly password: string } };
  readonly timeoutSeconds?: number;
  readonly env?: Record<string, string>;
  readonly metadata?: Record<string, string>;
  readonly networkPolicy?: unknown;
  readonly resource?: Record<string, string>;
  readonly volumes?: unknown[];
  readonly entrypoint?: string[];
  readonly [key: string]: unknown;
}

interface OpenSandboxModuleLike {
  readonly Sandbox?: {
    create(opts: OpenSandboxCreateOptionsLike): Promise<OpenSandboxLike>;
  };
  readonly ConnectionConfig?: new (opts?: OpenSandboxConnectionConfigLike) => unknown;
}

export interface OpenSandboxProviderOptions {
  /** Remote POSIX workspace path inside the OpenSandbox container. Default: `"/workspace"`. */
  readonly workdir?: string;
  /** Remote POSIX root where read-only `extraReadableRoots` (e.g. `skills/`) are staged. */
  readonly extraStageRoot?: string;
  /** OpenSandbox API domain (e.g. `"localhost:8080"` or `"api.opensandbox.io"`). Defaults to `ctx.secrets.OPEN_SANDBOX_DOMAIN` or SDK default. */
  readonly domain?: string;
  /** OpenSandbox API key. Defaults to `ctx.secrets.OPEN_SANDBOX_API_KEY` or SDK env `OPEN_SANDBOX_API_KEY`. */
  readonly apiKey?: string;
  /** Container image URI (or `{ uri, auth }`). Default: `"ubuntu"`. */
  readonly image?:
    | string
    | { readonly uri: string; readonly auth?: { readonly username: string; readonly password: string } };
  /** Sandbox lifetime timeout in seconds forwarded to `Sandbox.create`. */
  readonly timeoutSeconds?: number;
  /** Additional options forwarded to `Sandbox.create(...)` (host `process.env` is never forwarded automatically). */
  readonly createParams?: Readonly<OpenSandboxCreateOptionsLike>;
  /** Seed host `ctx.workdir` files into the remote workspace on open (excluding `.state`/`.fastagent`/`.env*`/`node_modules`). Default: `true`. */
  readonly syncWorkspace?: boolean;
  /** Terminate (`kill()`) the remote sandbox on `session.close()`. Default: `true`. */
  readonly killOnClose?: boolean;
  /** Test seam / custom OpenSandbox factory bypassing dynamic `import("@alibaba-group/opensandbox")`. */
  readonly createSandbox?: (ctx: SandboxOpenContext) => Promise<OpenSandboxLike>;
}

async function loadOpenSandboxModule(searchRoots: readonly string[] = []): Promise<{
  readonly Sandbox: { create(opts: OpenSandboxCreateOptionsLike): Promise<OpenSandboxLike> };
  readonly ConnectionConfig?: new (opts?: OpenSandboxConnectionConfigLike) => unknown;
}> {
  const mod = await loadOptionalSandboxPeer<OpenSandboxModuleLike>(
    OPENSANDBOX_PACKAGE_NAME,
    "OpenSandbox SandboxProvider",
    searchRoots,
  );
  if (typeof mod.Sandbox?.create !== "function") {
    throw new SandboxError(
      "unavailable",
      'Loaded "@alibaba-group/opensandbox" module does not export Sandbox.create()',
    );
  }
  return {
    Sandbox: mod.Sandbox,
    ...(typeof mod.ConnectionConfig === "function" ? { ConnectionConfig: mod.ConnectionConfig } : {}),
  };
}

function isNotFoundError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const candidate = error as { code?: unknown; status?: unknown; statusCode?: unknown; error?: { code?: unknown } };
  if (candidate.code === "ENOENT" || candidate.status === 404 || candidate.statusCode === 404) return true;
  if (typeof candidate.error?.code === "string" && /not.?found/i.test(candidate.error.code)) return true;
  return /\bnot found\b|no such file|ENOENT/i.test(error.message);
}

function classifyOpenSandboxError(error: unknown, path?: string): SandboxError {
  if (error instanceof SandboxError) return error;
  const err = error instanceof Error ? error : new Error(String(error));
  const candidate = err as {
    code?: unknown;
    status?: unknown;
    statusCode?: unknown;
    error?: { code?: unknown; message?: unknown };
  };
  const status = candidate.status ?? candidate.statusCode;
  const apiCode = typeof candidate.error?.code === "string" ? candidate.error.code : undefined;
  let mapped: SandboxErrorCode = "unknown";
  if (err.name === "AbortError" || candidate.code === "ABORT_ERR") {
    mapped = "aborted";
  } else if (
    err.name === "TimeoutError" ||
    err.name === "SandboxReadyTimeoutException" ||
    apiCode === "COMMAND_TIMEOUT" ||
    /timed?\s*out/i.test(err.message)
  ) {
    mapped = "timeout";
  } else if (isNotFoundError(err)) {
    mapped = "not_found";
  } else if (candidate.code === "EISDIR" || /is a directory/i.test(err.message)) {
    mapped = "is_directory";
  } else if (candidate.code === "ENOTDIR" || /not a directory/i.test(err.message)) {
    mapped = "not_directory";
  } else if (candidate.code === "EACCES" || candidate.code === "EPERM" || /permission denied/i.test(err.message)) {
    mapped = "permission_denied";
  } else if (err.name === "InvalidArgumentException" || candidate.code === "EINVAL" || status === 400) {
    mapped = "invalid";
  } else if (
    status === 401 ||
    status === 403 ||
    status === 503 ||
    err.name === "SandboxUnhealthyException" ||
    err.name === "SandboxInternalException" ||
    err.name === "SandboxApiException"
  ) {
    mapped = "unavailable";
  }
  return new SandboxError(mapped, err.message, {
    ...(path === undefined ? {} : { path }),
    cause: err,
  });
}

function mapFileKind(type: string | undefined): SandboxFileKind {
  if (type === "directory" || type === "dir") return "directory";
  if (type === "symlink") return "symlink";
  return "file";
}

function toSandboxFileInfo(entry: OpenSandboxFileInfoLike, virtualPath: string): SandboxFileInfo {
  const mtimeMs = entry.modifiedAt instanceof Date ? entry.modifiedAt.getTime() : 0;
  return {
    name: posix.basename(virtualPath),
    path: virtualPath,
    kind: mapFileKind(entry.type),
    size: typeof entry.size === "number" ? entry.size : 0,
    mtimeMs,
  };
}

function parseNonZeroExitCode(execution: OpenSandboxExecutionLike): number {
  if (typeof execution.exitCode === "number" && Number.isInteger(execution.exitCode)) {
    return execution.exitCode === 0 && execution.error !== undefined ? 1 : execution.exitCode;
  }
  if (
    typeof execution.error?.exitCode === "number" &&
    Number.isInteger(execution.error.exitCode) &&
    execution.error.exitCode !== 0
  ) {
    return execution.error.exitCode;
  }
  if (execution.error !== undefined) {
    const match = /(?:exit(?:\s+(?:code|status))?|code)\s*[:=]?\s*(-?\d+)/i.exec(execution.error.value);
    if (match?.[1] !== undefined) {
      const parsed = Number(match[1]);
      if (Number.isInteger(parsed) && parsed !== 0) return parsed;
    }
    return 1;
  }
  return 0;
}

async function lookupFileInfo(
  files: OpenSandboxFilesLike,
  remotePath: string,
): Promise<OpenSandboxFileInfoLike | undefined> {
  try {
    const map = await files.getFileInfo([remotePath]);
    return map[remotePath] ?? Object.values(map)[0];
  } catch (error) {
    if (isNotFoundError(error)) return undefined;
    throw error;
  }
}

async function uploadOpenSandboxStagedFiles(files: OpenSandboxFilesLike, staged: readonly StagedFile[]): Promise<void> {
  if (staged.length === 0) return;
  await files.writeFiles(staged.map((file) => ({ path: file.remotePath, data: file.bytes })));
}

/** Create an OpenSandbox `SandboxProvider` compatible with both `pi-durable` and `dsh`. */
export function createOpenSandboxProvider(options: OpenSandboxProviderOptions = {}): SandboxProvider {
  const remoteWorkdir = options.workdir ?? DEFAULT_OPENSANDBOX_WORKDIR;
  const extraStageRoot = options.extraStageRoot ?? DEFAULT_EXTRA_STAGE_ROOT;
  const syncWorkspace = options.syncWorkspace ?? true;
  const killOnClose = options.killOnClose ?? true;

  if (!posix.isAbsolute(remoteWorkdir)) {
    throw new SandboxError("invalid", `OpenSandbox workdir must be an absolute POSIX path: ${remoteWorkdir}`);
  }
  if (!posix.isAbsolute(extraStageRoot)) {
    throw new SandboxError("invalid", `OpenSandbox extraStageRoot must be an absolute POSIX path: ${extraStageRoot}`);
  }

  return {
    name: "opensandbox",
    secretNames: ["OPEN_SANDBOX_API_KEY", "OPEN_SANDBOX_DOMAIN"],

    async open(ctx: SandboxOpenContext): Promise<SandboxSession> {
      assertValidSandboxMode(ctx.mode);

      const sandbox =
        options.createSandbox !== undefined
          ? await options.createSandbox(ctx)
          : await (async () => {
              const { Sandbox, ConnectionConfig } = await loadOpenSandboxModule([
                ctx.workdir,
                ...(ctx.extraReadableRoots ?? []),
              ]);
              const baseParams = options.createParams ?? {};
              const domain = options.domain ?? ctx.secrets?.OPEN_SANDBOX_DOMAIN;
              const apiKey = options.apiKey ?? ctx.secrets?.OPEN_SANDBOX_API_KEY;
              let connectionConfig = baseParams.connectionConfig;
              const isConstructedConfig =
                typeof connectionConfig === "object" &&
                connectionConfig !== null &&
                typeof (connectionConfig as { getBaseUrl?: unknown }).getBaseUrl === "function";
              if (!isConstructedConfig && (domain !== undefined || apiKey !== undefined)) {
                const existing =
                  typeof connectionConfig === "object" && connectionConfig !== null
                    ? (connectionConfig as OpenSandboxConnectionConfigLike)
                    : {};
                const mergedConn: OpenSandboxConnectionConfigLike = {
                  ...(domain === undefined ? {} : { domain }),
                  ...(apiKey === undefined ? {} : { apiKey }),
                  ...existing,
                };
                connectionConfig = ConnectionConfig !== undefined ? new ConnectionConfig(mergedConn) : mergedConn;
              }
              const createOpts: OpenSandboxCreateOptionsLike = {
                ...baseParams,
                ...(connectionConfig === undefined ? {} : { connectionConfig }),
                image: options.image ?? baseParams.image ?? DEFAULT_OPENSANDBOX_IMAGE,
                ...(options.timeoutSeconds === undefined ? {} : { timeoutSeconds: options.timeoutSeconds }),
                ...(baseParams.env === undefined ? {} : { env: { ...baseParams.env } }),
                metadata: {
                  ...baseParams.metadata,
                  fastagentInstance: ctx.instanceName,
                },
              };
              try {
                return await Sandbox.create(createOpts);
              } catch (error) {
                throw classifyOpenSandboxError(error);
              }
            })();

      const teardown = async (): Promise<void> => {
        try {
          if (killOnClose) {
            await sandbox.kill().catch(() => undefined);
          }
        } finally {
          await sandbox.close().catch(() => undefined);
        }
      };

      try {
        const router = await stageRemoteWorkspace({
          ctx,
          remoteWorkdir,
          extraStageRoot,
          syncWorkspace,
          makeDir: (remotePath) => sandbox.files.createDirectories([{ path: remotePath }]),
          uploadFiles: (staged) => uploadOpenSandboxStagedFiles(sandbox.files, staged),
        });
        const lifecycle = createRemoteSessionLifecycle(teardown);

        return {
          id: `opensandbox:${sandbox.id}`,
          workdir: router.workdir,
          mode: ctx.mode,

          resolvePath(path: string, access: "read" | "write" = "read"): string {
            return access === "write" ? router.resolveWrite(path).virtualPath : router.resolveRead(path).virtualPath;
          },

          async stat(path: string, signal?: AbortSignal): Promise<SandboxFileInfo | undefined> {
            lifecycle.ensureOpen(signal, path);
            const { virtualPath, remotePath } = router.resolveRead(path);
            try {
              const info = await lookupFileInfo(sandbox.files, remotePath);
              return info === undefined ? undefined : toSandboxFileInfo(info, virtualPath);
            } catch (error) {
              throw classifyOpenSandboxError(error, path);
            }
          },

          async readBytes(
            path: string,
            readOpts?: { readonly offset?: number; readonly length?: number; readonly signal?: AbortSignal },
          ): Promise<Uint8Array> {
            lifecycle.ensureOpen(readOpts?.signal, path);
            const { remotePath } = router.resolveRead(path);
            try {
              const info = await lookupFileInfo(sandbox.files, remotePath);
              if (info === undefined) {
                throw new SandboxError("not_found", `File not found: ${path}`, { path });
              }
              if (mapFileKind(info.type) === "directory") {
                throw new SandboxError("is_directory", `Cannot read directory: ${path}`, { path });
              }
              const bytes = await sandbox.files.readBytes(remotePath);
              return sliceReadBytes(bytes, readOpts?.offset, readOpts?.length);
            } catch (error) {
              throw classifyOpenSandboxError(error, path);
            }
          },

          async writeBytes(path: string, content: string | Uint8Array, signal?: AbortSignal): Promise<void> {
            lifecycle.ensureOpen(signal, path);
            const { remotePath } = router.resolveWrite(path, "Write");
            try {
              const parent = posix.dirname(remotePath);
              if (parent !== router.workdir) {
                await sandbox.files.createDirectories([{ path: parent }]);
              }
              await sandbox.files.writeFiles([{ path: remotePath, data: content }]);
            } catch (error) {
              throw classifyOpenSandboxError(error, path);
            }
          },

          async listDir(path: string, signal?: AbortSignal): Promise<readonly SandboxFileInfo[]> {
            lifecycle.ensureOpen(signal, path);
            const { virtualPath, remotePath } = router.resolveRead(path);
            try {
              const entries = await sandbox.files.listDirectory({ path: remotePath, depth: 1 });
              const normalizedSelf = posix.resolve(remotePath);
              return entries
                .filter((entry) => posix.resolve(entry.path) !== normalizedSelf)
                .map((entry) => {
                  const name = posix.basename(entry.path);
                  return toSandboxFileInfo(entry, posix.join(virtualPath, name));
                })
                .toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
            } catch (error) {
              throw classifyOpenSandboxError(error, path);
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
                  const parentInfo = await lookupFileInfo(sandbox.files, parent);
                  if (parentInfo === undefined) {
                    throw new SandboxError("not_found", `Parent directory not found: ${parent}`, { path });
                  }
                }
              }
              await sandbox.files.createDirectories([{ path: remotePath }]);
            } catch (error) {
              throw classifyOpenSandboxError(error, path);
            }
          },

          async remove(
            path: string,
            rmOpts?: { readonly recursive?: boolean; readonly force?: boolean; readonly signal?: AbortSignal },
          ): Promise<void> {
            lifecycle.ensureOpen(rmOpts?.signal, path);
            const { remotePath } = router.resolveWrite(path, "Remove");
            try {
              const info = await lookupFileInfo(sandbox.files, remotePath);
              if (info === undefined) {
                if (rmOpts?.force === true) return;
                throw new SandboxError("not_found", `Path not found: ${path}`, { path });
              }
              if (mapFileKind(info.type) === "directory") {
                if (rmOpts?.recursive !== true) {
                  throw new SandboxError("is_directory", `Cannot remove directory without recursive: ${path}`, {
                    path,
                  });
                }
                await sandbox.files.deleteDirectories([remotePath]);
                return;
              }
              await sandbox.files.deleteFiles([remotePath]);
            } catch (error) {
              throw classifyOpenSandboxError(error, path);
            }
          },

          async rename(sourcePath: string, destinationPath: string, signal?: AbortSignal): Promise<void> {
            lifecycle.ensureOpen(signal, sourcePath);
            const src = router.resolveWrite(sourcePath, "Rename");
            const dest = router.resolveWrite(destinationPath, "Rename");
            try {
              const destParent = posix.dirname(dest.remotePath);
              if (destParent !== router.workdir) {
                await sandbox.files.createDirectories([{ path: destParent }]);
              }
              await sandbox.files.moveFiles([{ src: src.remotePath, dest: dest.remotePath }]);
            } catch (error) {
              throw classifyOpenSandboxError(error, sourcePath);
            }
          },

          async exec(request: SandboxExecRequest): Promise<SandboxExecResult> {
            lifecycle.ensureOpen(request.signal);
            if (ctx.mode === "read-only") {
              throw new SandboxError("permission_denied", "Command execution denied: sandbox is in read-only mode");
            }
            const execCwd = router.resolveCwd(request.cwd);
            let command: string | string[];
            if (typeof request.command === "string") {
              command = request.command;
            } else {
              if (request.command.length === 0) {
                throw new SandboxError("invalid", "Command argv must not be empty");
              }
              command = [...request.command];
            }
            const envs: Record<string, string> = request.env === undefined ? {} : { ...request.env };

            return lifecycle.runExec(
              request,
              async (signal) => {
                const execution = await sandbox.commands.run(
                  command,
                  {
                    workingDirectory: execCwd,
                    envs,
                    ...(request.timeoutMs === undefined ? {} : { timeoutSeconds: request.timeoutMs / 1000 }),
                  },
                  {
                    skipAccumulation: true,
                    onStdout: (msg) => {
                      if (msg.text.length > 0) request.onOutput?.({ stream: "stdout", text: msg.text });
                    },
                    onStderr: (msg) => {
                      if (msg.text.length > 0) request.onOutput?.({ stream: "stderr", text: msg.text });
                    },
                  },
                  signal,
                );
                if (execution.error?.name === "CommandTimeout") {
                  throw new SandboxError(
                    "timeout",
                    execution.error.value || `Command timed out after ${String(request.timeoutMs)}ms`,
                  );
                }
                return { exitCode: parseNonZeroExitCode(execution) };
              },
              (error) => {
                throw classifyOpenSandboxError(error);
              },
            );
          },

          close: () => lifecycle.close(),
        };
      } catch (error) {
        await teardown();
        throw classifyOpenSandboxError(error);
      }
    },
  };
}
