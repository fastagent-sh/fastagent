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

function isNotFoundError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown; status?: unknown }).code;
  const status = (error as { status?: unknown }).status;
  if (code === "ENOENT" || status === 404) return true;
  if (error.name === "NotFoundError" || error.name === "SandboxFilesystemNotFoundError") return true;
  return /\bnot found\b|no such file/i.test(error.message);
}

function classifyModalError(error: unknown, path?: string): SandboxError {
  if (error instanceof SandboxError) return error;
  const err = error instanceof Error ? error : new Error(String(error));
  const code = (err as { code?: unknown }).code;
  let mapped: SandboxErrorCode = "unknown";
  if (err.name === "AbortError" || code === "ABORT_ERR") {
    mapped = "aborted";
  } else if (err.name === "TimeoutError" || err.name === "SandboxTimeoutError" || /timed?\s*out/i.test(err.message)) {
    mapped = "timeout";
  } else if (isNotFoundError(err)) {
    mapped = "not_found";
  } else if (
    err.name === "SandboxFilesystemIsADirectoryError" ||
    code === "EISDIR" ||
    /is a directory/i.test(err.message)
  ) {
    mapped = "is_directory";
  } else if (
    err.name === "SandboxFilesystemNotADirectoryError" ||
    code === "ENOTDIR" ||
    /not a directory/i.test(err.message)
  ) {
    mapped = "not_directory";
  } else if (
    err.name === "SandboxFilesystemPermissionError" ||
    code === "EACCES" ||
    code === "EPERM" ||
    /permission denied/i.test(err.message)
  ) {
    mapped = "permission_denied";
  } else if (err.name === "InvalidError" || code === "EINVAL") {
    mapped = "invalid";
  } else if (
    err.name === "ClientClosedError" ||
    err.name === "SandboxPaused" ||
    err.name === "ResourceExhaustedError" ||
    err.name === "InternalFailure"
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

function toSandboxFileInfo(entry: ModalFileInfoLike, virtualPath: string): SandboxFileInfo {
  const mtimeMs = Number.isFinite(entry.modifiedTime) ? entry.modifiedTime * 1000 : 0;
  return {
    name: entry.name || posix.basename(virtualPath),
    path: virtualPath,
    kind: mapFileKind(entry.type),
    size: typeof entry.size === "number" ? entry.size : 0,
    mtimeMs,
  };
}

async function drainModalStream(
  stream: ModalReadStreamLike<string> | undefined,
  signal: AbortSignal,
  onText: ((text: string) => void) | undefined,
): Promise<string> {
  if (stream === undefined) return "";
  const reader = stream.getReader();
  const chunks: string[] = [];
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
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
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

async function waitForProcess(proc: ModalContainerProcessLike, signal: AbortSignal): Promise<number> {
  if (typeof proc._wait === "function") {
    return proc._wait(signal);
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

  if (!posix.isAbsolute(remoteWorkdir)) {
    throw new SandboxError("invalid", `Modal workdir must be an absolute POSIX path: ${remoteWorkdir}`);
  }
  if (!posix.isAbsolute(extraStageRoot)) {
    throw new SandboxError("invalid", `Modal extraStageRoot must be an absolute POSIX path: ${extraStageRoot}`);
  }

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
            await sandbox.terminate().catch(() => undefined);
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
        const lifecycle = createRemoteSessionLifecycle(teardown);

        return {
          id: `modal:${sandbox.sandboxId}`,
          workdir: router.workdir,
          mode: ctx.mode,

          resolvePath(path: string, access: "read" | "write" = "read"): string {
            return access === "write" ? router.resolveWrite(path).virtualPath : router.resolveRead(path).virtualPath;
          },

          async stat(path: string, signal?: AbortSignal): Promise<SandboxFileInfo | undefined> {
            lifecycle.ensureOpen(signal, path);
            const { virtualPath, remotePath } = router.resolveRead(path);
            try {
              const info = await sandbox.filesystem.stat(remotePath);
              return toSandboxFileInfo(info, virtualPath);
            } catch (error) {
              if (isNotFoundError(error)) return undefined;
              throw classifyModalError(error, path);
            }
          },

          async readBytes(
            path: string,
            readOpts?: { readonly offset?: number; readonly length?: number; readonly signal?: AbortSignal },
          ): Promise<Uint8Array> {
            lifecycle.ensureOpen(readOpts?.signal, path);
            const { remotePath } = router.resolveRead(path);
            try {
              const info = await sandbox.filesystem.stat(remotePath).catch((err: unknown) => {
                if (isNotFoundError(err)) return undefined;
                throw err;
              });
              if (info === undefined) {
                throw new SandboxError("not_found", `File not found: ${path}`, { path });
              }
              if (mapFileKind(info.type) === "directory") {
                throw new SandboxError("is_directory", `Cannot read directory: ${path}`, { path });
              }
              const bytes = await sandbox.filesystem.readBytes(remotePath);
              return sliceReadBytes(bytes, readOpts?.offset, readOpts?.length);
            } catch (error) {
              throw classifyModalError(error, path);
            }
          },

          async writeBytes(path: string, content: string | Uint8Array, signal?: AbortSignal): Promise<void> {
            lifecycle.ensureOpen(signal, path);
            const { remotePath } = router.resolveWrite(path, "Write");
            const data = typeof content === "string" ? new TextEncoder().encode(content) : content;
            try {
              await sandbox.filesystem.writeBytes(data, remotePath);
            } catch (error) {
              throw classifyModalError(error, path);
            }
          },

          async listDir(path: string, signal?: AbortSignal): Promise<readonly SandboxFileInfo[]> {
            lifecycle.ensureOpen(signal, path);
            const { virtualPath, remotePath } = router.resolveRead(path);
            try {
              const entries = await sandbox.filesystem.listFiles(remotePath);
              return entries
                .map((entry) => {
                  const name = entry.name || posix.basename(entry.path);
                  return toSandboxFileInfo(entry, posix.join(virtualPath, name));
                })
                .toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
            } catch (error) {
              throw classifyModalError(error, path);
            }
          },

          async mkdir(
            path: string,
            mkdirOpts?: { readonly recursive?: boolean; readonly signal?: AbortSignal },
          ): Promise<void> {
            lifecycle.ensureOpen(mkdirOpts?.signal, path);
            const { remotePath } = router.resolveWrite(path, "Create directory");
            try {
              await sandbox.filesystem.makeDirectory(remotePath, { createParents: mkdirOpts?.recursive ?? true });
            } catch (error) {
              throw classifyModalError(error, path);
            }
          },

          async remove(
            path: string,
            rmOpts?: { readonly recursive?: boolean; readonly force?: boolean; readonly signal?: AbortSignal },
          ): Promise<void> {
            lifecycle.ensureOpen(rmOpts?.signal, path);
            const { remotePath } = router.resolveWrite(path, "Remove");
            try {
              const info = await sandbox.filesystem.stat(remotePath).catch((err: unknown) => {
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
              await sandbox.filesystem.remove(remotePath, { recursive: rmOpts?.recursive === true });
            } catch (error) {
              throw classifyModalError(error, path);
            }
          },

          async rename(sourcePath: string, destinationPath: string, signal?: AbortSignal): Promise<void> {
            lifecycle.ensureOpen(signal, sourcePath);
            const src = router.resolveWrite(sourcePath, "Rename");
            const dest = router.resolveWrite(destinationPath, "Rename");
            try {
              const destParent = posix.dirname(dest.remotePath);
              if (destParent !== router.workdir) {
                await sandbox.filesystem.makeDirectory(destParent, { createParents: true });
              }
              const proc = await sandbox.exec(["mv", "--", src.remotePath, dest.remotePath], { mode: "text" });
              const ctrl = new AbortController();
              if (signal !== undefined) {
                if (signal.aborted) ctrl.abort();
                else signal.addEventListener("abort", () => ctrl.abort(), { once: true });
              }
              const [, errText, exitCode] = await Promise.all([
                drainModalStream(proc.stdout, ctrl.signal, undefined),
                drainModalStream(proc.stderr, ctrl.signal, undefined),
                waitForProcess(proc, ctrl.signal),
              ]);
              if (exitCode !== 0) {
                throw classifyModalError(
                  new Error(errText.trim() || `mv exited with code ${String(exitCode)}`),
                  sourcePath,
                );
              }
            } catch (error) {
              throw classifyModalError(error, sourcePath);
            }
          },

          async exec(request: SandboxExecRequest): Promise<SandboxExecResult> {
            lifecycle.ensureOpen(request.signal);
            if (ctx.mode === "read-only") {
              throw new SandboxError("permission_denied", "Command execution denied: sandbox is in read-only mode");
            }
            const execCwd = router.resolveCwd(request.cwd);
            let argv: string[];
            if (typeof request.command === "string") {
              argv = [...shell, request.command];
            } else {
              if (request.command.length === 0) {
                throw new SandboxError("invalid", "Command argv must not be empty");
              }
              argv = [...request.command];
            }
            const env: Record<string, string> = request.env === undefined ? {} : { ...request.env };

            return lifecycle.runExec(
              request,
              async (signal) => {
                const proc = await sandbox.exec(argv, {
                  mode: "text",
                  workdir: execCwd,
                  env,
                  ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
                });
                const onStdout =
                  request.onOutput === undefined
                    ? undefined
                    : (text: string) => request.onOutput?.({ stream: "stdout", text });
                const onStderr =
                  request.onOutput === undefined
                    ? undefined
                    : (text: string) => request.onOutput?.({ stream: "stderr", text });
                const [, , exitCode] = await Promise.all([
                  drainModalStream(proc.stdout, signal, onStdout),
                  drainModalStream(proc.stderr, signal, onStderr),
                  waitForProcess(proc, signal),
                ]);
                return { exitCode };
              },
              (error) => {
                throw classifyModalError(error);
              },
            );
          },

          close: () => lifecycle.close(),
        };
      } catch (error) {
        await teardown();
        throw classifyModalError(error);
      }
    },
  };
}
