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
  type SandboxOpenContext,
  type SandboxProvider,
  type SandboxSession,
  type StagedFile,
} from "../harness.ts";
import {
  type RemoteSandboxDriver,
  type RemoteStatInfo,
  assertRemotePosixPath,
  assertValidSandboxMode,
  classifyCommonSandboxError,
  createRemoteSandboxSession,
  createRemoteSessionLifecycle,
  isCommonNotFoundError,
  loadOptionalSandboxPeer,
  mapRemoteFileKind,
  runSandboxTeardown,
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

const OPENSANDBOX_UNAVAILABLE_NAMES = new Set([
  "SandboxUnhealthyException",
  "SandboxInternalException",
  "SandboxApiException",
]);

function isNotFoundError(error: unknown): boolean {
  if (isCommonNotFoundError(error)) return true;
  if (!(error instanceof Error)) return false;
  const apiCode = (error as { error?: { code?: unknown } }).error?.code;
  return typeof apiCode === "string" && /not.?found/i.test(apiCode);
}

function classifyOpenSandboxError(error: unknown, path?: string): SandboxError {
  return classifyCommonSandboxError(error, path, {
    isTimeout: (err) => {
      const apiCode = (err as { error?: { code?: unknown } }).error?.code;
      return err.name === "SandboxReadyTimeoutException" || apiCode === "COMMAND_TIMEOUT";
    },
    isNotFound: isNotFoundError,
    isInvalid: (err) => {
      const candidate = err as { status?: unknown; statusCode?: unknown };
      const status = candidate.status ?? candidate.statusCode;
      return err.name === "InvalidArgumentException" || status === 400;
    },
    isUnavailable: (err) => {
      const candidate = err as { status?: unknown; statusCode?: unknown };
      const status = candidate.status ?? candidate.statusCode;
      return status === 401 || status === 403 || status === 503 || OPENSANDBOX_UNAVAILABLE_NAMES.has(err.name);
    },
  });
}

function toStatInfo(entry: OpenSandboxFileInfoLike): RemoteStatInfo {
  return {
    kind: mapRemoteFileKind(entry.type),
    size: typeof entry.size === "number" ? entry.size : 0,
    mtimeMs: entry.modifiedAt instanceof Date ? entry.modifiedAt.getTime() : 0,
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

  assertRemotePosixPath("OpenSandbox", "workdir", remoteWorkdir);
  assertRemotePosixPath("OpenSandbox", "extraStageRoot", extraStageRoot);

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
              const existing =
                !isConstructedConfig && typeof connectionConfig === "object" && connectionConfig !== null
                  ? (connectionConfig as OpenSandboxConnectionConfigLike)
                  : {};
              const effectiveDomain = existing.domain ?? domain;
              const effectiveApiKey = existing.apiKey ?? apiKey;
              const hasDomain = effectiveDomain !== undefined && effectiveDomain.trim() !== "";
              const hasApiKey = effectiveApiKey !== undefined && effectiveApiKey.trim() !== "";
              if (ctx.secrets !== undefined && !isConstructedConfig && !hasDomain && !hasApiKey) {
                throw new SandboxError(
                  "unavailable",
                  "OpenSandbox SandboxProvider requires OPEN_SANDBOX_API_KEY or OPEN_SANDBOX_DOMAIN (set it in .env, openAgent({ secrets }), or provider options; ambient host environment is not inherited)",
                );
              }
              if (!isConstructedConfig && (domain !== undefined || apiKey !== undefined || ctx.secrets !== undefined)) {
                const mergedConn: OpenSandboxConnectionConfigLike = {
                  ...(domain === undefined ? {} : { domain }),
                  ...(apiKey === undefined ? {} : { apiKey }),
                  ...existing,
                  // Block SDK ambient OPEN_SANDBOX_API_KEY lookup when scoped `ctx.secrets` supplies only a domain.
                  ...(ctx.secrets !== undefined && !hasApiKey ? { apiKey: "" } : {}),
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
            await runSandboxTeardown(`OpenSandbox (${sandbox.id}) kill`, () => sandbox.kill());
          }
        } finally {
          await runSandboxTeardown(`OpenSandbox (${sandbox.id}) close`, () => sandbox.close());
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
        const lifecycle = createRemoteSessionLifecycle(teardown, `OpenSandbox (${sandbox.id})`);

        const driver: RemoteSandboxDriver = {
          id: `opensandbox:${sandbox.id}`,

          async stat(remotePath) {
            const info = await lookupFileInfo(sandbox.files, remotePath);
            return info === undefined ? undefined : toStatInfo(info);
          },

          readBytes: (remotePath) => sandbox.files.readBytes(remotePath),

          async writeBytes(remotePath, content) {
            const parent = posix.dirname(remotePath);
            if (parent !== router.workdir) {
              await sandbox.files.createDirectories([{ path: parent }]);
            }
            await sandbox.files.writeFiles([{ path: remotePath, data: content }]);
          },

          async listDir(remotePath) {
            const entries = await sandbox.files.listDirectory({ path: remotePath, depth: 1 });
            const normalizedSelf = posix.resolve(remotePath);
            return entries
              .filter((entry) => posix.resolve(entry.path) !== normalizedSelf)
              .map((entry) => ({
                name: posix.basename(entry.path),
                ...toStatInfo(entry),
              }));
          },

          async mkdir(remotePath, recursive) {
            if (!recursive) {
              const parent = posix.dirname(remotePath);
              if (parent !== remotePath) {
                const parentInfo = await lookupFileInfo(sandbox.files, parent);
                if (parentInfo === undefined) {
                  throw new SandboxError("not_found", `Parent directory not found: ${parent}`, { path: remotePath });
                }
              }
            }
            await sandbox.files.createDirectories([{ path: remotePath }]);
          },

          async remove(remotePath, recursive, force) {
            const info = await this.stat(remotePath);
            if (info === undefined) {
              if (force) return;
              throw new SandboxError("not_found", `Path not found: ${remotePath}`, { path: remotePath });
            }
            if (info.kind === "directory") {
              if (!recursive) {
                throw new SandboxError("is_directory", `Cannot remove directory without recursive: ${remotePath}`, {
                  path: remotePath,
                });
              }
              await sandbox.files.deleteDirectories([remotePath]);
              return;
            }
            await sandbox.files.deleteFiles([remotePath]);
          },

          async rename(sourcePath, destinationPath) {
            const destParent = posix.dirname(destinationPath);
            if (destParent !== router.workdir) {
              await sandbox.files.createDirectories([{ path: destParent }]);
            }
            await sandbox.files.moveFiles([{ src: sourcePath, dest: destinationPath }]);
          },

          async exec({ command, cwd, env, timeoutMs, signal, onOutput }) {
            let cmd: string | string[];
            if (typeof command === "string") {
              cmd = command;
            } else {
              if (command.length === 0) {
                throw new SandboxError("invalid", "Command argv must not be empty");
              }
              cmd = [...command];
            }
            const execution = await sandbox.commands.run(
              cmd,
              {
                workingDirectory: cwd,
                envs: env,
                ...(timeoutMs === undefined ? {} : { timeoutSeconds: timeoutMs / 1000 }),
              },
              {
                skipAccumulation: true,
                onStdout: (msg) => {
                  if (msg.text.length > 0) onOutput?.({ stream: "stdout", text: msg.text });
                },
                onStderr: (msg) => {
                  if (msg.text.length > 0) onOutput?.({ stream: "stderr", text: msg.text });
                },
              },
              signal,
            );
            if (execution.error?.name === "CommandTimeout") {
              throw new SandboxError(
                "timeout",
                execution.error.value || `Command timed out after ${String(timeoutMs)}ms`,
              );
            }
            return { exitCode: parseNonZeroExitCode(execution) };
          },
        };

        return createRemoteSandboxSession({
          id: driver.id,
          mode: ctx.mode,
          router,
          lifecycle,
          driver,
          classifyError: classifyOpenSandboxError,
        });
      } catch (error) {
        await teardown();
        throw classifyOpenSandboxError(error);
      }
    },
  };
}
