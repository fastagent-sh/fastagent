/**
 * Modal Sandbox `SandboxProvider` adapter (`@fastagent-sh/fastagent/sandboxes/modal`).
 * Translates FastAgent's harness-neutral `SandboxSession` onto Modal's official JS/TS SDK (`modal@^0.12.0`:
 * `ModalClient`, `sandbox.filesystem`, `sandbox.exec`, `sandbox.terminate`), enforcing POSIX workspace confinement,
 * `read-only` refusal, protected `.state`/`.fastagent`/`.env` paths, `extraReadableRoots` staging,
 * streamed `exec`, timeout/abort cancellation, and zero host secret leakage.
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

const DEFAULT_MODAL_WORKDIR = "/workspace";
const DEFAULT_EXTRA_STAGE_ROOT = "/tmp/fastagent-extra-ro";
const DEFAULT_MODAL_APP = "fastagent";
const DEFAULT_MODAL_IMAGE = "debian:bookworm-slim";
const MODAL_PACKAGE_NAME = "modal";

interface ModalFileInfoLike {
  readonly name: string;
  readonly path: string;
  readonly type: "file" | "directory" | "symlink" | string;
  readonly size: number;
  /** Unix epoch seconds in Modal SDK. */
  readonly modifiedTime: number;
}

interface ModalFilesystemLike {
  stat(remotePath: string): Promise<ModalFileInfoLike>;
  readBytes(remotePath: string): Promise<Uint8Array>;
  writeBytes(data: Uint8Array | ArrayBuffer | Buffer, remotePath: string): Promise<void>;
  listFiles(remotePath: string): Promise<readonly ModalFileInfoLike[]>;
  makeDirectory(remotePath: string, options?: { readonly createParents?: boolean }): Promise<void>;
  remove(remotePath: string, options?: { readonly recursive?: boolean }): Promise<void>;
}

interface ModalReadStreamLike<T = string> {
  getReader(): ReadableStreamDefaultReader<T>;
  readText?(): Promise<string>;
}

interface ModalContainerProcessLike {
  readonly stdout: ModalReadStreamLike<string>;
  readonly stderr: ModalReadStreamLike<string>;
  wait(): Promise<number>;
  _wait?(signal?: AbortSignal): Promise<number>;
}

interface ModalExecParamsLike {
  readonly mode?: "text" | "binary";
  readonly workdir?: string;
  readonly timeoutMs?: number;
  readonly env?: Record<string, string>;
}

export interface ModalSandboxLike {
  readonly sandboxId: string;
  readonly filesystem: ModalFilesystemLike;
  exec(command: string[], params?: ModalExecParamsLike): Promise<ModalContainerProcessLike>;
  terminate(): Promise<unknown>;
}

interface ModalClientParamsLike {
  readonly tokenId?: string;
  readonly tokenSecret?: string;
  readonly environment?: string;
  readonly endpoint?: string;
}

interface ModalSandboxCreateParamsLike {
  readonly cpu?: number;
  readonly cpuLimit?: number;
  readonly memoryMiB?: number;
  readonly memoryLimitMiB?: number;
  readonly gpu?: string | string[];
  readonly timeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly workdir?: string;
  readonly env?: Record<string, string>;
  readonly blockNetwork?: boolean;
  readonly cloud?: string;
  readonly regions?: string[];
  readonly name?: string;
  readonly tags?: Record<string, string>;
  readonly [key: string]: unknown;
}

interface ModalClientLike {
  readonly apps: {
    fromName(name: string, params?: { readonly createIfMissing?: boolean }): Promise<unknown>;
  };
  readonly images: {
    fromRegistry(tag: string): unknown;
    fromName(name: string): Promise<unknown>;
  };
  readonly sandboxes: {
    create(app: unknown, image: unknown, params?: ModalSandboxCreateParamsLike): Promise<ModalSandboxLike>;
  };
  close?(): void;
}

interface ModalModuleLike {
  readonly ModalClient?: new (params?: ModalClientParamsLike) => ModalClientLike;
}

export interface ModalSandboxProviderOptions {
  /** Remote POSIX workspace path inside the Modal Sandbox. Default: `"/workspace"`. */
  readonly workdir?: string;
  /** Remote POSIX root where read-only `extraReadableRoots` (e.g. `skills/`) are staged. */
  readonly extraStageRoot?: string;
  /** Modal App name (`apps.fromName(appName, { createIfMissing: true })`). Default: `"fastagent"`. */
  readonly appName?: string;
  /** Container registry image tag (via `images.fromRegistry`). Default: `"debian:bookworm-slim"`. */
  readonly image?: string;
  /** Published Modal Image name (via `images.fromName`), overriding `image` when set. */
  readonly imageName?: string;
  /** Explicit Modal token ID (defaults to `ctx.secrets.MODAL_TOKEN_ID` or SDK ambient env / `~/.modal.toml`). */
  readonly tokenId?: string;
  /** Explicit Modal token secret (defaults to `ctx.secrets.MODAL_TOKEN_SECRET` or SDK ambient env / `~/.modal.toml`). */
  readonly tokenSecret?: string;
  /** Optional Modal environment name (defaults to `ctx.secrets.MODAL_ENVIRONMENT` or SDK profile). */
  readonly environment?: string;
  /** Additional parameters forwarded to `modal.sandboxes.create(app, image, params)` (host `process.env` is never forwarded). */
  readonly createParams?: Readonly<ModalSandboxCreateParamsLike>;
  /** Shell prefix for string commands. Default: `["/bin/sh", "-c"]`. */
  readonly shell?: readonly string[];
  /** Seed host `ctx.workdir` files into the remote workspace on open (excluding `.state`/`.fastagent`/`.env*`/`node_modules`). Default: `true`. */
  readonly syncWorkspace?: boolean;
  /** Terminate the Modal sandbox on `session.close()`. Default: `true`. */
  readonly terminateOnClose?: boolean;
  /** Test seam / custom Modal Sandbox factory bypassing dynamic `import("modal")`. */
  readonly createSandbox?: (ctx: SandboxOpenContext) => Promise<ModalSandboxLike>;
}

async function loadModalClientConstructor(
  searchRoots: readonly string[] = [],
): Promise<new (params?: ModalClientParamsLike) => ModalClientLike> {
  const mod = await loadOptionalSandboxPeer<ModalModuleLike>(MODAL_PACKAGE_NAME, "Modal SandboxProvider", searchRoots);
  if (typeof mod.ModalClient !== "function") {
    throw new SandboxError("unavailable", 'Loaded "modal" module does not export ModalClient');
  }
  return mod.ModalClient;
}

const MODAL_NOT_FOUND_NAMES = new Set(["NotFoundError", "SandboxFilesystemNotFoundError"]);
const MODAL_UNAVAILABLE_NAMES = new Set([
  "ClientClosedError",
  "SandboxPaused",
  "ResourceExhaustedError",
  "InternalFailure",
]);

function isNotFoundError(error: unknown): boolean {
  return isCommonNotFoundError(error, MODAL_NOT_FOUND_NAMES);
}

function classifyModalError(error: unknown, path?: string): SandboxError {
  return classifyCommonSandboxError(error, path, {
    isTimeout: (err) => err.name === "SandboxTimeoutError",
    isNotFound: isNotFoundError,
    isDirectory: (err) => err.name === "SandboxFilesystemIsADirectoryError",
    isNotDirectory: (err) => err.name === "SandboxFilesystemNotADirectoryError",
    isPermissionDenied: (err) => err.name === "SandboxFilesystemPermissionError",
    isInvalid: (err) => err.name === "InvalidError",
    isUnavailable: (err) => MODAL_UNAVAILABLE_NAMES.has(err.name),
  });
}

function toStatInfo(entry: ModalFileInfoLike): RemoteStatInfo {
  return {
    kind: mapRemoteFileKind(entry.type),
    size: typeof entry.size === "number" ? entry.size : 0,
    mtimeMs: Number.isFinite(entry.modifiedTime) ? entry.modifiedTime * 1000 : 0,
  };
}

async function drainModalStream(
  stream: ModalReadStreamLike<string> | undefined,
  signal: AbortSignal | undefined,
  onText: ((text: string) => void) | undefined,
): Promise<string> {
  if (stream === undefined) return "";
  const reader = stream.getReader();
  const chunks: string[] = [];
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (typeof value === "string" && value.length > 0) {
        if (onText !== undefined) onText(value);
        else chunks.push(value);
      }
    }
    return chunks.join("");
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

async function waitForProcess(proc: ModalContainerProcessLike, signal: AbortSignal | undefined): Promise<number> {
  if (typeof proc._wait === "function") {
    return proc._wait(signal);
  }
  if (signal === undefined) {
    return proc.wait();
  }
  if (signal.aborted) {
    throw new SandboxError("aborted", "Command aborted");
  }
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      proc.wait(),
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(new SandboxError("aborted", "Command aborted"));
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

async function uploadModalStagedFiles(fs: ModalFilesystemLike, staged: readonly StagedFile[]): Promise<void> {
  for (const file of staged) {
    await fs.writeBytes(file.bytes, file.remotePath);
  }
}

/** Create a Modal Sandbox `SandboxProvider` compatible with both `pi-durable` and `dsh`. */
export function createModalSandboxProvider(options: ModalSandboxProviderOptions = {}): SandboxProvider {
  const remoteWorkdir = options.workdir ?? DEFAULT_MODAL_WORKDIR;
  const extraStageRoot = options.extraStageRoot ?? DEFAULT_EXTRA_STAGE_ROOT;
  const shell = options.shell ?? ["/bin/sh", "-c"];
  const syncWorkspace = options.syncWorkspace ?? true;
  const terminateOnClose = options.terminateOnClose ?? true;

  assertRemotePosixPath("Modal", "workdir", remoteWorkdir);
  assertRemotePosixPath("Modal", "extraStageRoot", extraStageRoot);

  return {
    name: "modal",
    secretNames: ["MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET", "MODAL_ENVIRONMENT"],

    async open(ctx: SandboxOpenContext): Promise<SandboxSession> {
      assertValidSandboxMode(ctx.mode);

      let ownedClient: ModalClientLike | undefined;
      const sandbox =
        options.createSandbox !== undefined
          ? await options.createSandbox(ctx)
          : await (async () => {
              const ModalClientCtor = await loadModalClientConstructor([
                ctx.workdir,
                ...(ctx.extraReadableRoots ?? []),
              ]);
              const tokenId = options.tokenId ?? ctx.secrets?.MODAL_TOKEN_ID;
              const tokenSecret = options.tokenSecret ?? ctx.secrets?.MODAL_TOKEN_SECRET;
              const environment = options.environment ?? ctx.secrets?.MODAL_ENVIRONMENT;
              if (
                ctx.secrets !== undefined &&
                (tokenId === undefined ||
                  tokenId.trim() === "" ||
                  tokenSecret === undefined ||
                  tokenSecret.trim() === "")
              ) {
                throw new SandboxError(
                  "unavailable",
                  "Modal SandboxProvider requires MODAL_TOKEN_ID and MODAL_TOKEN_SECRET (set them in .env, openAgent({ secrets }), or provider options; ambient host environment and ~/.modal.toml are not inherited)",
                );
              }
              const client = new ModalClientCtor({
                ...(tokenId === undefined ? {} : { tokenId }),
                ...(tokenSecret === undefined ? {} : { tokenSecret }),
                ...(environment === undefined ? {} : { environment }),
              });
              ownedClient = client;
              try {
                const app = await client.apps.fromName(options.appName ?? DEFAULT_MODAL_APP, {
                  createIfMissing: true,
                });
                const image =
                  options.imageName !== undefined
                    ? await client.images.fromName(options.imageName)
                    : client.images.fromRegistry(options.image ?? DEFAULT_MODAL_IMAGE);
                const baseParams = options.createParams ?? {};
                const createParams: ModalSandboxCreateParamsLike = {
                  ...baseParams,
                  workdir: baseParams.workdir ?? remoteWorkdir,
                  ...(baseParams.env === undefined ? {} : { env: { ...baseParams.env } }),
                  tags: {
                    ...baseParams.tags,
                    fastagentInstance: ctx.instanceName,
                  },
                };
                return await client.sandboxes.create(app, image, createParams);
              } catch (error) {
                client.close?.();
                ownedClient = undefined;
                throw classifyModalError(error);
              }
            })();

      const teardown = async (): Promise<void> => {
        try {
          if (terminateOnClose) {
            await runSandboxTeardown(`Modal sandbox (${sandbox.sandboxId})`, () => sandbox.terminate());
          }
        } finally {
          ownedClient?.close?.();
        }
      };

      try {
        const router = await stageRemoteWorkspace({
          ctx,
          remoteWorkdir,
          extraStageRoot,
          syncWorkspace,
          makeDir: (remotePath) => sandbox.filesystem.makeDirectory(remotePath, { createParents: true }),
          uploadFiles: (staged) => uploadModalStagedFiles(sandbox.filesystem, staged),
        });
        const lifecycle = createRemoteSessionLifecycle(teardown, `Modal sandbox (${sandbox.sandboxId})`);

        const driver: RemoteSandboxDriver = {
          id: `modal:${sandbox.sandboxId}`,

          async stat(remotePath) {
            try {
              return toStatInfo(await sandbox.filesystem.stat(remotePath));
            } catch (error) {
              if (isNotFoundError(error)) return undefined;
              throw error;
            }
          },

          readBytes: (remotePath) => sandbox.filesystem.readBytes(remotePath),

          async writeBytes(remotePath, content) {
            const data = typeof content === "string" ? new TextEncoder().encode(content) : content;
            await sandbox.filesystem.writeBytes(data, remotePath);
          },

          async listDir(remotePath) {
            const entries = await sandbox.filesystem.listFiles(remotePath);
            return entries.map((entry) => ({
              name: entry.name || posix.basename(entry.path),
              ...toStatInfo(entry),
            }));
          },

          mkdir: (remotePath, recursive) => sandbox.filesystem.makeDirectory(remotePath, { createParents: recursive }),

          async remove(remotePath, recursive, force) {
            const info = await this.stat(remotePath);
            if (info === undefined) {
              if (force) return;
              throw new SandboxError("not_found", `Path not found: ${remotePath}`, { path: remotePath });
            }
            if (info.kind === "directory" && !recursive) {
              throw new SandboxError("is_directory", `Cannot remove directory without recursive: ${remotePath}`, {
                path: remotePath,
              });
            }
            await sandbox.filesystem.remove(remotePath, { recursive });
          },

          async rename(sourcePath, destinationPath, signal) {
            const destParent = posix.dirname(destinationPath);
            if (destParent !== router.workdir) {
              await sandbox.filesystem.makeDirectory(destParent, { createParents: true });
            }
            const proc = await sandbox.exec(["mv", "--", sourcePath, destinationPath], { mode: "text" });
            const [, errText, exitCode] = await Promise.all([
              drainModalStream(proc.stdout, signal, undefined),
              drainModalStream(proc.stderr, signal, undefined),
              waitForProcess(proc, signal),
            ]);
            if (exitCode !== 0) {
              throw classifyModalError(
                new Error(errText.trim() || `mv exited with code ${String(exitCode)}`),
                sourcePath,
              );
            }
          },

          async exec({ command, cwd, env, timeoutMs, signal, onOutput }) {
            let argv: string[];
            if (typeof command === "string") {
              argv = [...shell, command];
            } else {
              if (command.length === 0) {
                throw new SandboxError("invalid", "Command argv must not be empty");
              }
              argv = [...command];
            }
            const proc = await sandbox.exec(argv, {
              mode: "text",
              workdir: cwd,
              env,
              ...(timeoutMs === undefined ? {} : { timeoutMs }),
            });
            const onStdout =
              onOutput === undefined ? undefined : (text: string) => onOutput({ stream: "stdout", text });
            const onStderr =
              onOutput === undefined ? undefined : (text: string) => onOutput({ stream: "stderr", text });
            const [, , exitCode] = await Promise.all([
              drainModalStream(proc.stdout, signal, onStdout),
              drainModalStream(proc.stderr, signal, onStderr),
              waitForProcess(proc, signal),
            ]);
            return { exitCode };
          },
        };

        return createRemoteSandboxSession({
          id: driver.id,
          mode: ctx.mode,
          router,
          lifecycle,
          driver,
          classifyError: classifyModalError,
        });
      } catch (error) {
        await teardown();
        throw classifyModalError(error);
      }
    },
  };
}
