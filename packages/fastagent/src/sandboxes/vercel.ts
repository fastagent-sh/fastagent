/**
 * Vercel Sandbox Linux MicroVM `SandboxProvider` adapter (`@fastagent-sh/fastagent/sandboxes/vercel`).
 * Translates FastAgent's harness-neutral `SandboxSession` onto `@vercel/sandbox` v5 (`sandbox.fs`,
 * `sandbox.writeFiles`, `sandbox.runCommand`, `sandbox.stop`), enforcing POSIX workspace confinement,
 * `read-only` refusal, protected `.state`/`.fastagent` paths, `extraReadableRoots` staging,
 * streamed `exec`, timeout/abort cancellation, and zero host secret leakage.
 */
import { posix } from "node:path";
import { Writable } from "node:stream";
import {
  SandboxError,
  type SandboxFileKind,
  type SandboxOpenContext,
  type SandboxProvider,
  type SandboxSession,
} from "../harness.ts";
import {
  type RemoteDirEntry,
  type RemoteSandboxDriver,
  assertRemotePosixPath,
  assertValidSandboxMode,
  classifyCommonSandboxError,
  createRemoteSandboxSession,
  createRemoteSessionLifecycle,
  isCommonNotFoundError,
  loadOptionalSandboxPeer,
  runSandboxTeardown,
  stageRemoteWorkspace,
} from "./shared.ts";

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
  /** Vercel API access token or OIDC JWT passed at top level to `@vercel/sandbox` `Sandbox.create`. */
  readonly token?: string;
  /** Vercel team / owner ID paired with `token` or `getAuthHeaders`. */
  readonly teamId?: string;
  /** Vercel project ID paired with `token` or `getAuthHeaders`. */
  readonly projectId?: string;
  /** Custom auth headers provider supported by `@vercel/sandbox` v5. */
  readonly getAuthHeaders?: () => Promise<Record<string, string>>;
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
  const mod = await loadOptionalSandboxPeer<VercelSandboxModuleLike>(
    VERCEL_SANDBOX_PACKAGE,
    "Vercel SandboxProvider",
    searchRoots,
  );
  if (typeof mod.Sandbox?.create !== "function") {
    throw new SandboxError("unavailable", 'Loaded "@vercel/sandbox" module does not export Sandbox.create()');
  }
  return mod.Sandbox;
}

function classifyVercelError(error: unknown, path?: string): SandboxError {
  return classifyCommonSandboxError(error, path, {
    isInvalid: (err) => (err as { status?: unknown }).status === 400,
    isUnavailable: (err) => {
      const status = (err as { status?: unknown }).status;
      return (
        status === 401 ||
        status === 403 ||
        status === 503 ||
        err.name === "APIError" ||
        err.name === "StreamError" ||
        err.name === "LocalOidcContextError" ||
        err.name === "VercelOidcContextError"
      );
    },
  });
}

function parseVercelOidcCredentials(token: string): {
  readonly token: string;
  readonly teamId: string;
  readonly projectId: string;
} {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) {
    throw new SandboxError(
      "unavailable",
      "Invalid VERCEL_OIDC_TOKEN: expected a Vercel OIDC JWT containing owner_id and project_id",
    );
  }
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as {
      owner_id?: unknown;
      project_id?: unknown;
    };
    if (
      typeof payload.owner_id !== "string" ||
      payload.owner_id.trim() === "" ||
      typeof payload.project_id !== "string" ||
      payload.project_id.trim() === ""
    ) {
      throw new Error("missing owner_id or project_id");
    }
    return { token, teamId: payload.owner_id, projectId: payload.project_id };
  } catch (error) {
    throw new SandboxError(
      "unavailable",
      `Invalid VERCEL_OIDC_TOKEN: expected a Vercel OIDC JWT containing owner_id and project_id (${error instanceof Error ? error.message : String(error)})`,
      { cause: error },
    );
  }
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

  if (options.workdir !== undefined) assertRemotePosixPath("Vercel Sandbox", "workdir", options.workdir);
  assertRemotePosixPath("Vercel Sandbox", "extraStageRoot", extraStageRoot);

  return {
    name: "vercel-sandbox",
    secretNames: ["VERCEL_OIDC_TOKEN", "VERCEL_TOKEN", "VERCEL_TEAM_ID", "VERCEL_PROJECT_ID"],

    async open(ctx: SandboxOpenContext): Promise<SandboxSession> {
      assertValidSandboxMode(ctx.mode);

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
              const nonEmpty = (value: string | undefined): string | undefined =>
                value !== undefined && value.trim() !== "" ? value : undefined;
              const explicitTopLevelAuth =
                (nonEmpty(baseParams.token) !== undefined || typeof baseParams.getAuthHeaders === "function") &&
                nonEmpty(baseParams.teamId) !== undefined &&
                nonEmpty(baseParams.projectId) !== undefined;
              const vercelToken = nonEmpty(ctx.secrets?.VERCEL_TOKEN);
              const vercelTeamId = nonEmpty(ctx.secrets?.VERCEL_TEAM_ID);
              const vercelProjectId = nonEmpty(ctx.secrets?.VERCEL_PROJECT_ID);
              const vercelOidcToken = nonEmpty(ctx.secrets?.VERCEL_OIDC_TOKEN);
              const inferredAuth = explicitTopLevelAuth
                ? undefined
                : vercelToken !== undefined && vercelTeamId !== undefined && vercelProjectId !== undefined
                  ? {
                      token: vercelToken,
                      teamId: vercelTeamId,
                      projectId: vercelProjectId,
                    }
                  : vercelOidcToken !== undefined
                    ? parseVercelOidcCredentials(vercelOidcToken)
                    : undefined;
              if (ctx.secrets !== undefined && !explicitTopLevelAuth && inferredAuth === undefined) {
                throw new SandboxError(
                  "unavailable",
                  "Vercel SandboxProvider requires VERCEL_OIDC_TOKEN or (VERCEL_TOKEN, VERCEL_TEAM_ID, VERCEL_PROJECT_ID) (set them in .env, openAgent({ secrets }), or provider options; ambient host environment is not inherited)",
                );
              }
              const params: VercelSandboxCreateParams = {
                ...baseParams,
                ...(inferredAuth === undefined ? {} : inferredAuth),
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
        assertRemotePosixPath("Vercel Sandbox", "workdir", remoteWorkdir);
        const router = await stageRemoteWorkspace({
          ctx,
          remoteWorkdir,
          extraStageRoot,
          syncWorkspace,
          makeDir: async (remotePath) => {
            await sandbox.fs.mkdir(remotePath, { recursive: true });
          },
          uploadFiles: (staged) => uploadStagedFiles(sandbox, staged),
        });
        const lifecycle = createRemoteSessionLifecycle(
          stopOnClose ? () => sandbox.stop() : undefined,
          `Vercel sandbox (${sandbox.name})`,
        );
        const signalOpts = (signal?: AbortSignal) => (signal === undefined ? undefined : { signal });

        const driver: RemoteSandboxDriver = {
          id: `vercel-sandbox:${sandbox.name}`,

          async stat(remotePath, signal) {
            try {
              const st = await sandbox.fs.lstat(remotePath, signalOpts(signal));
              const kind = fileKindOf(st);
              if (kind === undefined) {
                throw new SandboxError("invalid", `Unsupported file type: ${remotePath}`, { path: remotePath });
              }
              return { kind, size: st.size, mtimeMs: st.mtimeMs };
            } catch (error) {
              if (isCommonNotFoundError(error)) return undefined;
              throw error;
            }
          },

          async readBytes(remotePath, signal) {
            const raw = await sandbox.fs.readFile(remotePath, signalOpts(signal));
            return raw instanceof Uint8Array ? raw : new Uint8Array(raw);
          },

          async writeBytes(remotePath, content, signal) {
            const parent = posix.dirname(remotePath);
            if (parent !== router.workdir) {
              await sandbox.fs.mkdir(parent, { recursive: true, ...signalOpts(signal) });
            }
            await sandbox.fs.writeFile(remotePath, content, signalOpts(signal));
          },

          async listDir(remotePath, signal) {
            const entries = await sandbox.fs.readdir(remotePath, { withFileTypes: true, ...signalOpts(signal) });
            const out: RemoteDirEntry[] = [];
            for (const entry of entries) {
              const entryRemote = posix.join(remotePath, entry.name);
              let st: VercelFsStatsLike;
              try {
                st = await sandbox.fs.lstat(entryRemote, signalOpts(signal));
              } catch (err) {
                if (isCommonNotFoundError(err)) continue;
                throw err;
              }
              const kind = fileKindOf(st) ?? fileKindOf(entry);
              if (kind !== undefined) {
                out.push({ name: entry.name, kind, size: st.size, mtimeMs: st.mtimeMs });
              }
            }
            return out;
          },

          async mkdir(remotePath, recursive, signal) {
            await sandbox.fs.mkdir(remotePath, { recursive, ...signalOpts(signal) });
          },

          async remove(remotePath, recursive, force, signal) {
            await sandbox.fs.rm(remotePath, { recursive, force, ...signalOpts(signal) });
          },

          async rename(sourcePath, destinationPath, signal) {
            const destParent = posix.dirname(destinationPath);
            if (destParent !== router.workdir) {
              await sandbox.fs.mkdir(destParent, { recursive: true, ...signalOpts(signal) });
            }
            await sandbox.fs.rename(sourcePath, destinationPath, signalOpts(signal));
          },

          async exec({ command, cwd, env, timeoutMs, signal, onOutput }) {
            let cmd: string;
            let args: string[];
            if (typeof command === "string") {
              cmd = "/bin/sh";
              args = ["-c", command];
            } else {
              if (command.length === 0) {
                throw new SandboxError("invalid", "Command argv must not be empty");
              }
              cmd = command[0] as string;
              args = [...command.slice(1)];
            }

            const stdoutStream =
              onOutput === undefined ? undefined : createChunkWritable((text) => onOutput({ stream: "stdout", text }));
            const stderrStream =
              onOutput === undefined ? undefined : createChunkWritable((text) => onOutput({ stream: "stderr", text }));
            try {
              const finished = await sandbox.runCommand({
                cmd,
                args,
                cwd,
                env,
                signal,
                ...(timeoutMs === undefined ? {} : { timeoutMs }),
                ...(stdoutStream === undefined ? {} : { stdout: stdoutStream }),
                ...(stderrStream === undefined ? {} : { stderr: stderrStream }),
              });
              await Promise.all([finishWritable(stdoutStream), finishWritable(stderrStream)]);
              return { exitCode: finished.exitCode };
            } catch (error) {
              stdoutStream?.destroy();
              stderrStream?.destroy();
              throw error;
            }
          },
        };

        return createRemoteSandboxSession({
          id: driver.id,
          mode: ctx.mode,
          router,
          lifecycle,
          driver,
          classifyError: classifyVercelError,
        });
      } catch (error) {
        if (stopOnClose) {
          await runSandboxTeardown(`Vercel sandbox (${sandbox.name})`, () => sandbox.stop());
        }
        throw classifyVercelError(error);
      }
    },
  };
}
