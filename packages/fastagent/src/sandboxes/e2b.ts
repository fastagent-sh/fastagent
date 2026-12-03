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
  type SandboxOpenContext,
  type SandboxProvider,
  type SandboxSession,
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

const E2B_NOT_FOUND_NAMES = new Set(["NotFoundError", "FileNotFoundError"]);
const E2B_UNAVAILABLE_NAMES = new Set([
  "AuthenticationError",
  "SandboxNotFoundError",
  "SandboxNotRunningError",
  "SandboxUnreachableError",
  "ServiceBusyError",
]);

function isNotFoundError(error: unknown): boolean {
  return isCommonNotFoundError(error, E2B_NOT_FOUND_NAMES);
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
  return classifyCommonSandboxError(error, path, {
    isNotFound: isNotFoundError,
    isInvalid: (err) => err.name === "InvalidArgumentError",
    isUnavailable: (err) => E2B_UNAVAILABLE_NAMES.has(err.name),
  });
}

function toStatInfo(entry: E2bEntryInfoLike): RemoteStatInfo {
  return {
    kind: mapRemoteFileKind(entry.type),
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

  assertRemotePosixPath("E2B", "workdir", remoteWorkdir);
  assertRemotePosixPath("E2B", "extraStageRoot", extraStageRoot);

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
              if (ctx.secrets !== undefined && (resolvedApiKey === undefined || resolvedApiKey.trim() === "")) {
                throw new SandboxError(
                  "unavailable",
                  "E2B SandboxProvider requires E2B_API_KEY (set it in .env, openAgent({ secrets }), or options.apiKey; ambient host environment is not inherited)",
                );
              }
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
        const lifecycle = createRemoteSessionLifecycle(
          killOnClose ? () => sandbox.kill() : undefined,
          `E2B sandbox (${sandbox.sandboxId})`,
        );
        const signalOpts = (signal?: AbortSignal): E2bRequestOpts | undefined =>
          signal === undefined ? undefined : { signal };

        const driver: RemoteSandboxDriver = {
          id: `e2b:${sandbox.sandboxId}`,

          async stat(remotePath, signal) {
            try {
              const info = await sandbox.files.getInfo(remotePath, signalOpts(signal));
              return toStatInfo(info);
            } catch (error) {
              if (isNotFoundError(error)) return undefined;
              throw error;
            }
          },

          readBytes: (remotePath, signal) => sandbox.files.read(remotePath, { format: "bytes", ...signalOpts(signal) }),

          async writeBytes(remotePath, content, signal) {
            await sandbox.files.write(remotePath, content, signalOpts(signal));
          },

          async listDir(remotePath, signal) {
            const entries = await sandbox.files.list(remotePath, { depth: 1, ...signalOpts(signal) });
            return entries.map((entry) => ({
              name: entry.name || posix.basename(entry.path),
              ...toStatInfo(entry),
            }));
          },

          async mkdir(remotePath, recursive, signal) {
            if (!recursive) {
              const parent = posix.dirname(remotePath);
              if (parent !== remotePath) {
                try {
                  await sandbox.files.getInfo(parent, signalOpts(signal));
                } catch (err) {
                  if (isNotFoundError(err)) {
                    throw new SandboxError("not_found", `Parent directory not found: ${parent}`, { path: remotePath });
                  }
                  throw err;
                }
              }
            }
            await sandbox.files.makeDir(remotePath, signalOpts(signal));
          },

          async remove(remotePath, recursive, force, signal) {
            const info = await this.stat(remotePath, signal);
            if (info === undefined) {
              if (force) return;
              throw new SandboxError("not_found", `Path not found: ${remotePath}`, { path: remotePath });
            }
            if (info.kind === "directory" && !recursive) {
              throw new SandboxError("is_directory", `Cannot remove directory without recursive: ${remotePath}`, {
                path: remotePath,
              });
            }
            await sandbox.files.remove(remotePath, signalOpts(signal));
          },

          async rename(sourcePath, destinationPath, signal) {
            const destParent = posix.dirname(destinationPath);
            if (destParent !== router.workdir) {
              await sandbox.files.makeDir(destParent, signalOpts(signal));
            }
            await sandbox.files.rename(sourcePath, destinationPath, signalOpts(signal));
          },

          async exec({ command, cwd, env, timeoutMs, signal, onOutput }) {
            const result = await sandbox.commands.run(formatPosixCommand(command), {
              cwd,
              envs: env,
              shell,
              signal,
              ...(timeoutMs === undefined ? {} : { timeoutMs }),
              onStdout: (text) => {
                if (text.length > 0) onOutput?.({ stream: "stdout", text });
              },
              onStderr: (text) => {
                if (text.length > 0) onOutput?.({ stream: "stderr", text });
              },
            });
            return { exitCode: result.exitCode };
          },

          recoverExecError: (error) => (isCommandExitError(error) ? { exitCode: error.exitCode } : undefined),
        };

        return createRemoteSandboxSession({
          id: driver.id,
          mode: ctx.mode,
          router,
          lifecycle,
          driver,
          classifyError: classifyE2bError,
        });
      } catch (error) {
        if (killOnClose) {
          await runSandboxTeardown(`E2B sandbox (${sandbox.sandboxId})`, () => sandbox.kill());
        }
        throw classifyE2bError(error);
      }
    },
  };
}
