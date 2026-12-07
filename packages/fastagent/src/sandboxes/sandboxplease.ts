/**
 * SandboxPlease `SandboxProvider` adapter (`@fastagent-sh/fastagent/sandboxes/sandboxplease`).
 * Translates FastAgent's harness-neutral `SandboxSession` onto the `sandboxplease` SDK (`sandboxes.create`,
 * `sandbox.files`, `sandbox.exec`, `sandbox.kill`), which starts the sandbox on one of several upstream providers.
 * The SDK has no stat/mkdir/remove/rename calls, so those run as POSIX commands inside the sandbox.
 */
import { posix } from "node:path";
import {
  SandboxError,
  formatPosixCommand,
  type SandboxOpenContext,
  type SandboxProvider,
  type SandboxSession,
  type StagedFile,
} from "../harness.ts";
import {
  type RemoteDirEntry,
  type RemoteSandboxDriver,
  type RemoteStatInfo,
  assertRemotePosixPath,
  assertValidSandboxMode,
  classifyCommonSandboxError,
  createRemoteSandboxSession,
  createRemoteSessionLifecycle,
  loadOptionalSandboxPeer,
  runSandboxTeardown,
  stageRemoteWorkspace,
} from "./shared.ts";

const DEFAULT_SANDBOXPLEASE_WORKDIR = "/home/user/workspace";
const DEFAULT_EXTRA_STAGE_ROOT = "/tmp/fastagent-extra-ro";
const SANDBOXPLEASE_PACKAGE_NAME = "sandboxplease";

interface SandboxPleaseExecOptionsLike {
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  /** Seconds. */
  readonly timeout?: number;
  readonly onStdout?: (data: string) => void;
  readonly onStderr?: (data: string) => void;
}

interface SandboxPleaseExecResultLike {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface SandboxPleaseSandboxLike {
  readonly id: string;
  readonly provider?: string;
  readonly files: {
    write(path: string, content: string | Uint8Array): Promise<void>;
    readBytes(path: string): Promise<Uint8Array>;
  };
  exec(cmd: string, options?: SandboxPleaseExecOptionsLike): Promise<SandboxPleaseExecResultLike>;
  kill(): Promise<void>;
}

/** Router preferences forwarded as `provider` to `sandboxes.create` (e.g. `{ only: ["e2b"], allow_fallbacks: false }`). */
interface SandboxPleaseProviderPreferences {
  readonly order?: readonly string[];
  readonly only?: readonly string[];
  readonly ignore?: readonly string[];
  readonly require?: readonly string[] | Readonly<Record<string, unknown>>;
  readonly sort?: "price" | "latency";
  readonly allow_fallbacks?: boolean;
  readonly region?: string;
}

interface SandboxPleaseCreateParams {
  readonly sandbox?: string;
  readonly size?: string | { readonly cpu: number; readonly memory_gb: number };
  readonly provider?: SandboxPleaseProviderPreferences;
  readonly template?: string;
  readonly timeout?: number;
  readonly idleTimeout?: number;
  readonly env?: Record<string, string>;
  readonly network?: unknown;
}

export interface SandboxPleaseSandboxProviderOptions {
  /** Remote POSIX workspace path inside the sandbox. Default: `"/home/user/workspace"`. */
  readonly workdir?: string;
  /** Remote POSIX root where read-only `extraReadableRoots` (e.g. `skills/`) are staged. */
  readonly extraStageRoot?: string;
  /** Explicit SandboxPlease API key (defaults to the SDK's `SANDBOXPLEASE_API_KEY` resolution when omitted). */
  readonly apiKey?: string;
  /** Optional custom API base URL. */
  readonly baseURL?: string;
  /** `"auto"` (default), a provider (`"e2b"`), or a provider and size (`"e2b/large"`). */
  readonly sandbox?: string;
  /** `"small"`, `"standard"`, `"large"`, a provider's own size name, or `{ cpu, memory_gb }`. */
  readonly size?: string | { readonly cpu: number; readonly memory_gb: number };
  /** Router preferences: `order`, `only`, `ignore`, `require`, `sort`, `allow_fallbacks`, `region`. */
  readonly provider?: SandboxPleaseProviderPreferences;
  /** Template or public container image. Default: the service's base image. */
  readonly template?: string;
  /** Sandbox lifetime in milliseconds (sent to the API in whole seconds). */
  readonly timeoutMs?: number;
  /** Kill the sandbox after this many milliseconds without a call (sent in whole seconds). */
  readonly idleTimeoutMs?: number;
  /** Explicit sandbox-level environment variables (host `process.env` is never forwarded automatically). */
  readonly envs?: Readonly<Record<string, string>>;
  /** Network policy: `"allow-all"`, `"deny-all"`, or `{ allow: [...] }`. */
  readonly network?: "allow-all" | "deny-all" | { readonly allow: readonly string[] };
  /** Seed host `ctx.workdir` files into the remote workspace on open (excluding `.state`/`.fastagent`/`.env*`/`node_modules`). Default: `true`. */
  readonly syncWorkspace?: boolean;
  /** Kill the sandbox when the FastAgent session closes. Default: `true`. */
  readonly killOnClose?: boolean;
  /** Optional factory overriding `sandboxes.create(...)` (useful for reconnects or unit tests). */
  readonly createSandbox?: (ctx: SandboxOpenContext) => Promise<SandboxPleaseSandboxLike>;
}

interface SandboxPleaseClientLike {
  readonly sandboxes: {
    create(params?: SandboxPleaseCreateParams): Promise<SandboxPleaseSandboxLike>;
  };
}

interface SandboxPleaseModuleLike {
  readonly SandboxPlease?: new (options?: {
    readonly apiKey?: string;
    readonly baseURL?: string;
  }) => SandboxPleaseClientLike;
}

async function loadSandboxPleaseClientConstructor(
  searchRoots: readonly string[] = [],
): Promise<NonNullable<SandboxPleaseModuleLike["SandboxPlease"]>> {
  const mod = await loadOptionalSandboxPeer<SandboxPleaseModuleLike>(
    SANDBOXPLEASE_PACKAGE_NAME,
    "SandboxPlease SandboxProvider",
    searchRoots,
  );
  if (typeof mod.SandboxPlease !== "function") {
    throw new SandboxError("unavailable", 'Loaded "sandboxplease" module does not export SandboxPlease');
  }
  return mod.SandboxPlease;
}

const SANDBOXPLEASE_UNAVAILABLE_NAMES = new Set([
  "AuthenticationError",
  "InsufficientCreditsError",
  "UpgradeRequiredError",
  "KeyLimitError",
  "NoEligibleProviderError",
  "SandboxEndedError",
  "SandboxPausedError",
  "RateLimitError",
  "KeyPolicyError",
  "ProviderError",
  "ConnectionError",
]);

function classifySandboxPleaseError(error: unknown, path?: string): SandboxError {
  return classifyCommonSandboxError(error, path, {
    isTimeout: (err) => (err as { code?: unknown }).code === "deadline_exceeded",
    isPermissionDenied: (err) => err.name === "PermissionDeniedError",
    isInvalid: (err) => err.name === "InvalidRequestError",
    isUnavailable: (err) => SANDBOXPLEASE_UNAVAILABLE_NAMES.has(err.name),
  });
}

function secondsOf(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1000));
}

function abortError(): Error {
  const error = new Error("Command aborted");
  error.name = "AbortError";
  return error;
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  promise.catch(() => undefined);
  if (signal.aborted) return Promise.reject(abortError());
  let onAbort: (() => void) | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(abortError());
      signal.addEventListener("abort", onAbort, { once: true });
    }),
  ]).finally(() => {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  });
}

function parseStatLine(line: string): RemoteStatInfo {
  const [type = "", size = "0", mtime = "0"] = line.trim().split("\t");
  return {
    kind: type === "directory" ? "directory" : type === "symbolic link" ? "symlink" : "file",
    size: Number(size) || 0,
    mtimeMs: Math.round(Number(mtime) * 1000) || 0,
  };
}

function parseFindEntries(stdout: string): RemoteDirEntry[] {
  return stdout
    .split("\0")
    .filter((record) => record.length > 0)
    .map((record) => {
      const [type = "f", size = "0", mtime = "0", ...nameParts] = record.split("\t");
      return {
        name: nameParts.join("\t"),
        kind: type === "d" ? "directory" : type === "l" ? "symlink" : "file",
        size: Number(size) || 0,
        mtimeMs: Math.round(Number(mtime) * 1000) || 0,
      };
    });
}

/** Create a SandboxPlease `SandboxProvider` compatible with both `pi-durable` and `dsh`. */
export function createSandboxPleaseSandboxProvider(options: SandboxPleaseSandboxProviderOptions = {}): SandboxProvider {
  const remoteWorkdir = options.workdir ?? DEFAULT_SANDBOXPLEASE_WORKDIR;
  const extraStageRoot = options.extraStageRoot ?? DEFAULT_EXTRA_STAGE_ROOT;
  const syncWorkspace = options.syncWorkspace ?? true;
  const killOnClose = options.killOnClose ?? true;

  assertRemotePosixPath("SandboxPlease", "workdir", remoteWorkdir);
  assertRemotePosixPath("SandboxPlease", "extraStageRoot", extraStageRoot);

  return {
    name: "sandboxplease",
    secretNames: ["SANDBOXPLEASE_API_KEY", "SANDBOXPLEASE_BASE_URL"],

    async open(ctx: SandboxOpenContext): Promise<SandboxSession> {
      assertValidSandboxMode(ctx.mode);

      const sandbox =
        options.createSandbox !== undefined
          ? await options.createSandbox(ctx)
          : await (async () => {
              const SandboxPleaseCtor = await loadSandboxPleaseClientConstructor([
                ctx.workdir,
                ...(ctx.extraReadableRoots ?? []),
              ]);
              const apiKey = options.apiKey ?? ctx.secrets?.SANDBOXPLEASE_API_KEY;
              const baseURL = options.baseURL ?? ctx.secrets?.SANDBOXPLEASE_BASE_URL;
              if (ctx.secrets !== undefined && (apiKey === undefined || apiKey.trim() === "")) {
                throw new SandboxError(
                  "unavailable",
                  "SandboxPlease SandboxProvider requires SANDBOXPLEASE_API_KEY (set it in .env, openAgent({ secrets }), or options.apiKey; ambient host environment is not inherited)",
                );
              }
              const client = new SandboxPleaseCtor({
                ...(apiKey === undefined ? {} : { apiKey }),
                ...(baseURL === undefined ? {} : { baseURL }),
              });
              const createParams: SandboxPleaseCreateParams = {
                ...(options.sandbox === undefined ? {} : { sandbox: options.sandbox }),
                ...(options.size === undefined ? {} : { size: options.size }),
                ...(options.provider === undefined ? {} : { provider: options.provider }),
                ...(options.template === undefined ? {} : { template: options.template }),
                ...(options.timeoutMs === undefined ? {} : { timeout: secondsOf(options.timeoutMs) }),
                ...(options.idleTimeoutMs === undefined ? {} : { idleTimeout: secondsOf(options.idleTimeoutMs) }),
                ...(options.envs === undefined ? {} : { env: { ...options.envs } }),
                ...(options.network === undefined ? {} : { network: options.network }),
              };
              try {
                return await client.sandboxes.create(createParams);
              } catch (error) {
                throw classifySandboxPleaseError(error);
              }
            })();

      const label = `SandboxPlease sandbox (${sandbox.id})`;

      const runHelper = async (argv: readonly string[], signal?: AbortSignal): Promise<SandboxPleaseExecResultLike> =>
        raceAbort(sandbox.exec(formatPosixCommand(argv)), signal);

      const runHelperChecked = async (argv: readonly string[], path: string, signal?: AbortSignal): Promise<string> => {
        const result = await runHelper(argv, signal);
        if (result.exitCode !== 0) {
          throw classifySandboxPleaseError(
            new Error(result.stderr.trim() || `${argv[0] ?? "command"} exited with code ${String(result.exitCode)}`),
            path,
          );
        }
        return result.stdout;
      };

      try {
        const router = await stageRemoteWorkspace({
          ctx,
          remoteWorkdir,
          extraStageRoot,
          syncWorkspace,
          makeDir: async (remotePath) => {
            await runHelperChecked(["mkdir", "-p", "--", remotePath], remotePath);
          },
          uploadFiles: async (staged: readonly StagedFile[]) => {
            for (const file of staged) {
              await sandbox.files.write(file.remotePath, file.bytes);
            }
          },
        });
        const lifecycle = createRemoteSessionLifecycle(killOnClose ? () => sandbox.kill() : undefined, label);

        const driver: RemoteSandboxDriver = {
          id: `sandboxplease:${sandbox.id}`,

          async stat(remotePath, signal) {
            const result = await runHelper(["stat", "-c", "%F\t%s\t%.3Y", "--", remotePath], signal);
            if (result.exitCode === 0) return parseStatLine(result.stdout);
            if (/no such file|not a directory/i.test(result.stderr)) return undefined;
            throw classifySandboxPleaseError(new Error(result.stderr.trim() || "stat failed"), remotePath);
          },

          readBytes: (remotePath, signal) => raceAbort(sandbox.files.readBytes(remotePath), signal),

          async writeBytes(remotePath, content, signal) {
            await raceAbort(sandbox.files.write(remotePath, content), signal);
          },

          async listDir(remotePath, signal) {
            const stdout = await runHelperChecked(
              ["find", remotePath, "-mindepth", "1", "-maxdepth", "1", "-printf", "%y\\t%s\\t%T@\\t%f\\0"],
              remotePath,
              signal,
            );
            return parseFindEntries(stdout);
          },

          async mkdir(remotePath, recursive, signal) {
            await runHelperChecked(
              recursive ? ["mkdir", "-p", "--", remotePath] : ["mkdir", "--", remotePath],
              remotePath,
              signal,
            );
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
            await runHelperChecked(
              recursive ? ["rm", "-r", "-f", "--", remotePath] : ["rm", "-f", "--", remotePath],
              remotePath,
              signal,
            );
          },

          async rename(sourcePath, destinationPath, signal) {
            const destParent = posix.dirname(destinationPath);
            if (destParent !== router.workdir) {
              await runHelperChecked(["mkdir", "-p", "--", destParent], destParent, signal);
            }
            await runHelperChecked(["mv", "--", sourcePath, destinationPath], sourcePath, signal);
          },

          async exec({ command, cwd, env, timeoutMs, signal, onOutput }) {
            const result = await raceAbort(
              sandbox.exec(formatPosixCommand(command), {
                cwd,
                env,
                ...(timeoutMs === undefined ? {} : { timeout: secondsOf(timeoutMs) }),
                onStdout: (text) => {
                  if (text.length > 0) onOutput?.({ stream: "stdout", text });
                },
                onStderr: (text) => {
                  if (text.length > 0) onOutput?.({ stream: "stderr", text });
                },
              }),
              signal,
            );
            return { exitCode: result.exitCode };
          },
        };

        return createRemoteSandboxSession({
          id: driver.id,
          mode: ctx.mode,
          router,
          lifecycle,
          driver,
          classifyError: classifySandboxPleaseError,
        });
      } catch (error) {
        if (killOnClose) {
          await runSandboxTeardown(label, () => sandbox.kill());
        }
        throw classifySandboxPleaseError(error);
      }
    },
  };
}
