/**
 * Native local OS `SandboxProvider` shared across all server harnesses (`pi-durable`, `dsh`, and custom plugins).
 * Uses a symmetric, per-process cached asynchronous `spawn` capability probe across macOS (`sandbox-exec` Seatbelt)
 * and Linux (`bwrap` mount/PID namespaces, `landlock-run`, or `python3` Landlock UAPI syscalls), failing closed
 * visibly without ever blocking the Node.js event loop via `spawnSync`.
 */
import { spawn } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { lstat, mkdir, mkdtemp, open as openFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { agentError } from "@fastagent-sh/client/agent-api";
import { readOptionalEnv } from "../process-env.ts";
import type { SandboxMode } from "./define.ts";
import {
  type SandboxErrorCode,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxFileInfo,
  type SandboxFileKind,
  type SandboxOpenContext,
  type SandboxProvider,
  type SandboxSession,
  SandboxError,
  isProtectedPath,
  resolveConfinedPath,
  resolveReadablePath,
} from "./sandbox.ts";

const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const LANDLOCK_LAUNCHER_EXIT = 125;

/**
 * Self-contained Linux Landlock UAPI launcher (`__NR_landlock_create_ruleset = 444`,
 * `__NR_landlock_add_rule = 445`, `__NR_landlock_restrict_self = 446`) invoked via `python3 -c`.
 * Uses explicit ctypes register widths (`c_long`, `c_void_p`, `c_size_t`, `c_uint32`, `c_int`) for
 * exact x86_64 and aarch64 ABI compatibility without native C++ addons.
 */
const PYTHON_LANDLOCK_SCRIPT = [
  "import ctypes, os, stat, struct, sys",
  "EXIT_FAIL = 125",
  "libc = ctypes.CDLL(None, use_errno=True)",
  "syscall = libc.syscall",
  "syscall.restype = ctypes.c_long",
  "prctl = libc.prctl",
  "prctl.restype = ctypes.c_int",
  "ro, rw, cmd, probe = [], [], None, False",
  "args = sys.argv[1:]",
  "i = 0",
  "while i < len(args):",
  "  a = args[i]",
  "  if a == '--probe': probe = True; i += 1",
  "  elif a == '--ro': ro.append(args[i + 1]); i += 2",
  "  elif a == '--rw': rw.append(args[i + 1]); i += 2",
  "  elif a == '--': cmd = args[i + 1:]; break",
  "  else: sys.stderr.write(f'landlock-run: unknown arg {a}\\n'); sys.exit(EXIT_FAIL)",
  "abi = syscall(ctypes.c_long(444), ctypes.c_void_p(0), ctypes.c_size_t(0), ctypes.c_uint32(1))",
  "if abi < 0:",
  "  sys.stderr.write('landlock-run: landlock is not enforced by this kernel\\n')",
  "  sys.exit(EXIT_FAIL)",
  "handled = (1 << 13) - 1",
  "if abi >= 2: handled |= (1 << 13)",
  "if abi >= 3: handled |= (1 << 14)",
  "if abi >= 5: handled |= (1 << 15)",
  "if probe: ro = ['/']",
  "attr = ctypes.create_string_buffer(struct.pack('<Q', handled), 8)",
  "rfd = syscall(ctypes.c_long(444), ctypes.byref(attr), ctypes.c_size_t(8), ctypes.c_uint32(0))",
  "if rfd < 0:",
  "  sys.stderr.write(f'landlock-run: create_ruleset failed: {ctypes.get_errno()}\\n')",
  "  sys.exit(EXIT_FAIL)",
  "O_PATH = getattr(os, 'O_PATH', 0o10000000)",
  "FILE_MASK = (1 << 0) | (1 << 1) | (1 << 2) | (1 << 14) | (1 << 15)",
  "READ_MASK = ((1 << 0) | (1 << 2) | (1 << 3)) & handled",
  "def add_rule(p, access):",
  "  try: pfd = os.open(p, O_PATH | os.O_CLOEXEC)",
  "  except OSError as e: sys.stderr.write(f'landlock-run: cannot open {p}: {e}\\n'); sys.exit(EXIT_FAIL)",
  "  try:",
  "    st = os.fstat(pfd)",
  "    eff = access if stat.S_ISDIR(st.st_mode) else (access & FILE_MASK)",
  "    pattr = ctypes.create_string_buffer(struct.pack('<Qi', eff, pfd), 12)",
  "    rc = syscall(ctypes.c_long(445), ctypes.c_int(rfd), ctypes.c_int(1), ctypes.byref(pattr), ctypes.c_uint32(0))",
  "    if rc != 0: sys.stderr.write(f'landlock-run: add_rule {p} failed: {ctypes.get_errno()}\\n'); sys.exit(EXIT_FAIL)",
  "  finally: os.close(pfd)",
  "for p in ro: add_rule(p, READ_MASK)",
  "for p in rw: add_rule(p, handled)",
  "if prctl(ctypes.c_int(38), ctypes.c_ulong(1), ctypes.c_ulong(0), ctypes.c_ulong(0), ctypes.c_ulong(0)) != 0:",
  "  sys.stderr.write('landlock-run: prctl NO_NEW_PRIVS failed\\n'); sys.exit(EXIT_FAIL)",
  "if syscall(ctypes.c_long(446), ctypes.c_int(rfd), ctypes.c_uint32(0)) != 0:",
  "  sys.stderr.write(f'landlock-run: restrict_self failed: {ctypes.get_errno()}\\n'); sys.exit(EXIT_FAIL)",
  "os.close(rfd)",
  "if probe: sys.stdout.write('landlock: enforced\\n'); sys.exit(0)",
  "if not cmd: sys.stderr.write('landlock-run: missing command\\n'); sys.exit(EXIT_FAIL)",
  "try: os.execvp(cmd[0], cmd)",
  "except OSError as e: sys.stderr.write(f'landlock-run: exec failed: {e}\\n'); sys.exit(EXIT_FAIL)",
].join("\n");

export interface SpawnCommandRequest {
  readonly program: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onOutput?: (chunk: { readonly stream: "stdout" | "stderr"; readonly text: string }) => void;
}

export interface SpawnCommandOutcome {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly stderr: string;
  readonly spawnError?: Error;
}

export type SpawnCommandFn = (request: SpawnCommandRequest) => Promise<SpawnCommandOutcome>;

export interface LocalSandboxProviderOptions {
  readonly platform?: NodeJS.Platform;
  readonly seatbeltExec?: string;
  readonly bwrapExec?: string;
  readonly landlockExec?: string;
  readonly pythonExec?: string;
  readonly shellPath?: string;
  readonly probeTimeoutMs?: number;
  readonly spawnCommand?: SpawnCommandFn;
}

type SelectedRunner =
  | { readonly kind: "seatbelt"; readonly executable: string }
  | { readonly kind: "bwrap"; readonly executable: string }
  | { readonly kind: "landlock-bin"; readonly executable: string }
  | { readonly kind: "landlock-python"; readonly executable: string };

function safeRealpath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

function sbplQuote(path: string): string {
  return `"${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export function buildSeatbeltArgs(options: {
  readonly mode: Exclude<SandboxMode, "off">;
  readonly workdir: string;
  readonly privateTmpDir?: string;
  readonly protectedPaths?: readonly string[];
}): string[] {
  const forms = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    `(allow file-write* (literal ${sbplQuote("/dev/null")}))`,
  ];
  if (options.mode === "workspace") {
    const writable = [safeRealpath(options.workdir)];
    if (options.privateTmpDir !== undefined) writable.push(safeRealpath(options.privateTmpDir));
    forms.push(`(allow file-write* ${writable.map((root) => `(subpath ${sbplQuote(root)})`).join(" ")})`);
    const protectedCanonical = (options.protectedPaths ?? []).map((p) => safeRealpath(p));
    if (protectedCanonical.length > 0) {
      forms.push(`(deny file-write* ${protectedCanonical.map((p) => `(subpath ${sbplQuote(p)})`).join(" ")})`);
    }
  }
  return ["-p", forms.join(" ")];
}

export function buildBwrapArgs(options: {
  readonly mode: Exclude<SandboxMode, "off">;
  readonly workdir: string;
  readonly protectedPaths?: readonly string[];
}): string[] {
  const args = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-pid", "--die-with-parent"];
  if (options.mode === "workspace") {
    const canonicalWorkdir = safeRealpath(options.workdir);
    args.push("--tmpfs", "/tmp", "--bind", canonicalWorkdir, canonicalWorkdir);
    for (const rawProtected of options.protectedPaths ?? []) {
      const canonical = safeRealpath(rawProtected);
      if (existsSync(canonical)) {
        args.push("--ro-bind", canonical, canonical);
      }
    }
  }
  return args;
}

export function buildLandlockArgs(options: {
  readonly mode: Exclude<SandboxMode, "off">;
  readonly workdir: string;
  readonly privateTmpDir?: string;
}): string[] {
  const args = ["--ro", "/", "--rw", "/dev/null"];
  if (options.mode === "workspace") {
    if (options.privateTmpDir !== undefined && existsSync(options.privateTmpDir)) {
      args.push("--rw", safeRealpath(options.privateTmpDir));
    }
    args.push("--rw", safeRealpath(options.workdir));
  }
  return args;
}

function killProcessGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Child already exited.
    }
  }
}

const defaultSpawnCommand: SpawnCommandFn = async (request) =>
  new Promise<SpawnCommandOutcome>((resolvePromise) => {
    if (request.signal?.aborted) {
      resolvePromise({ exitCode: null, signal: null, timedOut: false, aborted: true, stderr: "" });
      return;
    }

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(request.program, [...request.args], {
        ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
        env: request.env ?? {},
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch (error) {
      resolvePromise({
        exitCode: null,
        signal: null,
        timedOut: false,
        aborted: false,
        stderr: "",
        spawnError: error instanceof Error ? error : new Error(String(error)),
      });
      return;
    }

    let settled = false;
    let timedOut = false;
    let aborted = false;
    let stderrBuf = "";
    const stdoutDecoder = new TextDecoder("utf-8", { fatal: false });
    const stderrDecoder = new TextDecoder("utf-8", { fatal: false });

    const onAbort = () => {
      aborted = true;
      killProcessGroup(child.pid);
    };
    request.signal?.addEventListener("abort", onAbort, { once: true });

    const timer =
      request.timeoutMs !== undefined && request.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killProcessGroup(child.pid);
          }, request.timeoutMs)
        : undefined;

    const finish = (outcome: SpawnCommandOutcome) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
      resolvePromise(outcome);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = stdoutDecoder.decode(chunk, { stream: true });
      if (text.length > 0) request.onOutput?.({ stream: "stdout", text });
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const text = stderrDecoder.decode(chunk, { stream: true });
      if (stderrBuf.length < 8192) stderrBuf += text.slice(0, 8192 - stderrBuf.length);
      if (text.length > 0) request.onOutput?.({ stream: "stderr", text });
    });

    child.on("error", (err) => {
      finish({
        exitCode: null,
        signal: null,
        timedOut,
        aborted,
        stderr: stderrBuf,
        spawnError: err,
      });
    });

    child.on("close", (code, sig) => {
      const restOut = stdoutDecoder.decode();
      if (restOut.length > 0) request.onOutput?.({ stream: "stdout", text: restOut });
      const restErr = stderrDecoder.decode();
      if (restErr.length > 0) {
        if (stderrBuf.length < 8192) stderrBuf += restErr.slice(0, 8192 - stderrBuf.length);
        request.onOutput?.({ stream: "stderr", text: restErr });
      }
      finish({
        exitCode: code,
        signal: sig,
        timedOut,
        aborted,
        stderr: stderrBuf,
      });
    });
  });

const probeCache = new Map<string, Promise<SelectedRunner>>();

export function clearLocalSandboxProbeCacheForTest(): void {
  probeCache.clear();
}

async function selectLocalRunner(options: LocalSandboxProviderOptions): Promise<SelectedRunner> {
  const platform = options.platform ?? process.platform;
  const spawnFn = options.spawnCommand ?? defaultSpawnCommand;
  const timeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const probeEnv = { PATH: readOptionalEnv("PATH") ?? DEFAULT_PATH };

  if (platform === "darwin") {
    const seatbelt = options.seatbeltExec ?? "/usr/bin/sandbox-exec";
    const probeArgs = [...buildSeatbeltArgs({ mode: "read-only", workdir: "/" }), "--", "/usr/bin/true"];
    const outcome = await spawnFn({ program: seatbelt, args: probeArgs, env: probeEnv, timeoutMs });
    if (outcome.spawnError === undefined && !outcome.timedOut && outcome.exitCode === 0) {
      return { kind: "seatbelt", executable: seatbelt };
    }
    const detail =
      outcome.spawnError?.message ??
      (outcome.timedOut
        ? `sandbox-exec probe timed out after ${timeoutMs}ms`
        : outcome.stderr.trim() || `sandbox-exec exited with ${String(outcome.exitCode)}`);
    throw new Error(`macOS Seatbelt (${seatbelt}) probe failed: ${detail}`);
  }

  if (platform === "linux") {
    const failures: string[] = [];
    const bwrap = options.bwrapExec ?? "bwrap";
    const bwrapProbe = await spawnFn({
      program: bwrap,
      args: [...buildBwrapArgs({ mode: "read-only", workdir: "/" }), "--", "true"],
      env: probeEnv,
      timeoutMs,
    });
    if (bwrapProbe.spawnError === undefined && !bwrapProbe.timedOut && bwrapProbe.exitCode === 0) {
      return { kind: "bwrap", executable: bwrap };
    }
    failures.push(
      `bwrap: ${bwrapProbe.spawnError?.message ?? (bwrapProbe.stderr.trim() || `exit ${String(bwrapProbe.exitCode)}`)}`,
    );

    const landlockBin = options.landlockExec ?? "landlock-run";
    const llBinProbe = await spawnFn({
      program: landlockBin,
      args: ["--probe"],
      env: probeEnv,
      timeoutMs,
    });
    if (llBinProbe.spawnError === undefined && !llBinProbe.timedOut && llBinProbe.exitCode === 0) {
      return { kind: "landlock-bin", executable: landlockBin };
    }
    failures.push(
      `landlock-run: ${llBinProbe.spawnError?.message ?? (llBinProbe.stderr.trim() || `exit ${String(llBinProbe.exitCode)}`)}`,
    );

    const python = options.pythonExec ?? "python3";
    const pyProbe = await spawnFn({
      program: python,
      args: ["-c", PYTHON_LANDLOCK_SCRIPT, "--probe"],
      env: probeEnv,
      timeoutMs,
    });
    if (pyProbe.spawnError === undefined && !pyProbe.timedOut && pyProbe.exitCode === 0) {
      return { kind: "landlock-python", executable: python };
    }
    failures.push(
      `landlock-python3: ${pyProbe.spawnError?.message ?? (pyProbe.stderr.trim() || `exit ${String(pyProbe.exitCode)}`)}`,
    );

    throw new Error(`neither bwrap nor Landlock is usable (${failures.join("; ")})`);
  }

  throw new Error(`platform "${platform}" has no built-in local OS sandbox runner`);
}

function cachedProbeRunner(options: LocalSandboxProviderOptions): Promise<SelectedRunner> {
  const isDefaultSpawn = options.spawnCommand === undefined;
  const cacheKey = isDefaultSpawn
    ? JSON.stringify([
        options.platform ?? process.platform,
        options.seatbeltExec ?? "",
        options.bwrapExec ?? "",
        options.landlockExec ?? "",
        options.pythonExec ?? "",
      ])
    : undefined;

  if (cacheKey !== undefined) {
    const existing = probeCache.get(cacheKey);
    if (existing !== undefined) return existing;
  }

  const pending = selectLocalRunner(options).catch((error: unknown) => {
    if (cacheKey !== undefined) probeCache.delete(cacheKey);
    throw error;
  });
  if (cacheKey !== undefined) probeCache.set(cacheKey, pending);
  return pending;
}

function classifyFsError(error: unknown, path: string): SandboxError {
  if (error instanceof SandboxError) return error;
  const err = error instanceof Error ? error : new Error(String(error));
  const code = (err as NodeJS.ErrnoException).code;
  const mapped: SandboxErrorCode =
    code === "ENOENT"
      ? "not_found"
      : code === "EACCES" || code === "EPERM" || code === "EROFS"
        ? "permission_denied"
        : code === "ENOTDIR"
          ? "not_directory"
          : code === "EISDIR"
            ? "is_directory"
            : code === "EINVAL"
              ? "invalid"
              : "unknown";
  return new SandboxError(mapped, err.message, { path, cause: err });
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

function resolveShellExecutable(customShellPath?: string): string {
  if (customShellPath !== undefined) return customShellPath;
  if (existsSync("/bin/bash")) return "/bin/bash";
  return "/bin/sh";
}

function wrapArgvWithRunner(
  runner: SelectedRunner,
  argv: readonly string[],
  policy: {
    readonly mode: Exclude<SandboxMode, "off">;
    readonly workdir: string;
    readonly privateTmpDir?: string;
    readonly protectedPaths?: readonly string[];
  },
): { readonly program: string; readonly args: readonly string[] } {
  switch (runner.kind) {
    case "seatbelt":
      return {
        program: runner.executable,
        args: [...buildSeatbeltArgs(policy), "--", ...argv],
      };
    case "bwrap":
      return {
        program: runner.executable,
        args: [...buildBwrapArgs(policy), "--", ...argv],
      };
    case "landlock-bin":
      return {
        program: runner.executable,
        args: [...buildLandlockArgs(policy), "--", ...argv],
      };
    case "landlock-python":
      return {
        program: runner.executable,
        args: ["-c", PYTHON_LANDLOCK_SCRIPT, ...buildLandlockArgs(policy), "--", ...argv],
      };
  }
}

function isRunnerFailure(runner: SelectedRunner, outcome: SpawnCommandOutcome): boolean {
  if (outcome.spawnError !== undefined) return true;
  if (
    (runner.kind === "landlock-bin" || runner.kind === "landlock-python") &&
    outcome.exitCode === LANDLOCK_LAUNCHER_EXIT &&
    outcome.stderr.includes("landlock-run:")
  ) {
    return true;
  }
  if (runner.kind === "bwrap" && outcome.exitCode !== 0 && /^\s*bwrap:/m.test(outcome.stderr)) {
    return true;
  }
  if (runner.kind === "seatbelt" && outcome.exitCode !== 0 && /^\s*sandbox-exec:/m.test(outcome.stderr)) {
    return true;
  }
  return false;
}

export function createLocalSandboxProvider(options: LocalSandboxProviderOptions = {}): SandboxProvider {
  const spawnFn = options.spawnCommand ?? defaultSpawnCommand;

  return {
    name: "local",
    async open(ctx: SandboxOpenContext): Promise<SandboxSession> {
      if (!isAbsolute(ctx.workdir)) {
        throw agentError(
          "invalid_request",
          `Sandbox workdir must be an absolute path, got ${JSON.stringify(ctx.workdir)}`,
        );
      }
      if (ctx.mode !== "off" && ctx.mode !== "workspace" && ctx.mode !== "read-only") {
        throw agentError("invalid_request", `invalid sandbox mode: ${String(ctx.mode)}`);
      }

      if (ctx.mode === "workspace" || ctx.mode === "read-only") {
        let isDir = false;
        try {
          isDir = statSync(ctx.workdir).isDirectory();
        } catch {
          isDir = false;
        }
        if (!isDir) {
          throw new Error(
            `sandbox (${JSON.stringify(ctx.mode)}) requires an existing directory workdir: ${ctx.workdir}`,
          );
        }
      }

      let selectedRunner: SelectedRunner | undefined;
      if (ctx.mode !== "off" && ctx.requiresShell) {
        try {
          selectedRunner = await cachedProbeRunner(options);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw agentError(
            "unavailable",
            `OS sandbox (${ctx.mode}) is unavailable for bash tools on this host: ${detail}. ` +
              `Enable a supported OS sandbox (bwrap or Landlock on Linux, sandbox-exec on macOS), ` +
              `pass a remote sandboxProvider (@fastagent-sh/sandbox-opensandbox), remove "bash" from codingTools, or set sandbox: "off".`,
          );
        }
      }

      let privateTmpDir: string | undefined;
      if (ctx.mode === "workspace" && ctx.requiresShell && selectedRunner?.kind !== "bwrap") {
        privateTmpDir = await mkdtemp(join(tmpdir(), "fa-sbx-tmp-"));
      }

      const activeAbortControllers = new Set<AbortController>();
      let closed = false;

      const resolveForRead = (targetPath: string): string => {
        if (ctx.mode === "off") {
          if (!targetPath || targetPath.includes("\0")) {
            throw new SandboxError("invalid", "Path must be a non-empty string without NUL bytes");
          }
          return isAbsolute(targetPath) ? resolve(targetPath) : resolve(ctx.workdir, targetPath);
        }
        return resolveReadablePath(ctx.workdir, targetPath, ctx.extraReadableRoots);
      };

      const resolveForWrite = (targetPath: string, verb = "Write"): string => {
        if (ctx.mode === "read-only") {
          throw new SandboxError("permission_denied", `${verb} denied: sandbox is in read-only mode`, {
            path: targetPath,
          });
        }
        const resolved =
          ctx.mode === "off"
            ? !targetPath || targetPath.includes("\0")
              ? (() => {
                  throw new SandboxError("invalid", "Path must be a non-empty string without NUL bytes");
                })()
              : isAbsolute(targetPath)
                ? resolve(targetPath)
                : resolve(ctx.workdir, targetPath)
            : resolveConfinedPath(ctx.workdir, targetPath);
        if (isProtectedPath(resolved, ctx.protectedPaths)) {
          throw new SandboxError("permission_denied", `${verb} denied: path is protected (${targetPath})`, {
            path: targetPath,
          });
        }
        return resolved;
      };

      const ensureNotAborted = (signal?: AbortSignal, path?: string): void => {
        if (signal?.aborted) {
          throw new SandboxError("aborted", "Operation aborted", path === undefined ? undefined : { path });
        }
        if (closed) {
          throw new SandboxError("unavailable", "Sandbox session is closed", path === undefined ? undefined : { path });
        }
      };

      return {
        id: "local:host",
        workdir: ctx.workdir,
        mode: ctx.mode,

        resolvePath(path: string, access: "read" | "write" = "read"): string {
          return access === "write" ? resolveForWrite(path) : resolveForRead(path);
        },

        async stat(path: string, signal?: AbortSignal): Promise<SandboxFileInfo | undefined> {
          ensureNotAborted(signal, path);
          const resolved = resolveForRead(path);
          try {
            const st = await lstat(resolved);
            const kind = fileKindOf(st);
            if (kind === undefined) {
              throw new SandboxError("invalid", `Unsupported file type: ${path}`, { path });
            }
            return {
              name: basename(resolved),
              path: resolved,
              kind,
              size: st.size,
              mtimeMs: st.mtimeMs,
            };
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
            throw classifyFsError(error, path);
          }
        },

        async readBytes(
          path: string,
          readOpts?: { readonly offset?: number; readonly length?: number; readonly signal?: AbortSignal },
        ): Promise<Uint8Array> {
          ensureNotAborted(readOpts?.signal, path);
          const resolved = resolveForRead(path);
          let handle: Awaited<ReturnType<typeof openFile>> | undefined;
          try {
            const real = await realpath(resolved).catch(() => resolved);
            if (ctx.mode !== "off") {
              resolveReadablePath(ctx.workdir, real, ctx.extraReadableRoots);
            }
            handle = await openFile(resolved, "r");
            const st = await handle.stat();
            if (st.isDirectory()) {
              throw new SandboxError("is_directory", `Cannot read directory: ${path}`, { path });
            }
            if (!st.isFile()) {
              throw new SandboxError("invalid", `Unsupported file type: ${path}`, { path });
            }
            const offset = readOpts?.offset ?? 0;
            if (offset >= st.size) return new Uint8Array(0);
            const toRead =
              readOpts?.length === undefined
                ? st.size - offset
                : Math.max(0, Math.min(readOpts.length, st.size - offset));
            if (toRead === 0) return new Uint8Array(0);
            const buf = new Uint8Array(toRead);
            let total = 0;
            while (total < toRead) {
              ensureNotAborted(readOpts?.signal, path);
              const { bytesRead } = await handle.read(buf, total, toRead - total, offset + total);
              if (bytesRead === 0) break;
              total += bytesRead;
            }
            return total === buf.byteLength ? buf : buf.subarray(0, total);
          } catch (error) {
            throw classifyFsError(error, path);
          } finally {
            await handle?.close().catch(() => undefined);
          }
        },

        async writeBytes(path: string, content: string | Uint8Array, signal?: AbortSignal): Promise<void> {
          ensureNotAborted(signal, path);
          const resolved = resolveForWrite(path, "Write");
          try {
            await mkdir(dirname(resolved), { recursive: true });
            const parentChecked = ctx.mode === "off" ? resolved : resolveConfinedPath(ctx.workdir, resolved);
            if (isProtectedPath(parentChecked, ctx.protectedPaths)) {
              throw new SandboxError("permission_denied", `Write denied: path is protected (${path})`, { path });
            }
            await writeFile(parentChecked, content);
          } catch (error) {
            throw classifyFsError(error, path);
          }
        },

        async listDir(path: string, signal?: AbortSignal): Promise<readonly SandboxFileInfo[]> {
          ensureNotAborted(signal, path);
          const resolved = resolveForRead(path);
          try {
            const entries = await readdir(resolved, { withFileTypes: true });
            const out: SandboxFileInfo[] = [];
            for (const entry of entries) {
              ensureNotAborted(signal, path);
              const entryPath = join(resolved, entry.name);
              let st: Awaited<ReturnType<typeof lstat>>;
              try {
                st = await lstat(entryPath);
              } catch (err) {
                if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
                throw err;
              }
              const kind = fileKindOf(st);
              if (kind !== undefined) {
                out.push({ name: entry.name, path: entryPath, kind, size: st.size, mtimeMs: st.mtimeMs });
              }
            }
            return out.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
          } catch (error) {
            throw classifyFsError(error, path);
          }
        },

        async mkdir(
          path: string,
          mkdirOpts?: { readonly recursive?: boolean; readonly signal?: AbortSignal },
        ): Promise<void> {
          ensureNotAborted(mkdirOpts?.signal, path);
          const resolved = resolveForWrite(path, "Create directory");
          try {
            await mkdir(resolved, { recursive: mkdirOpts?.recursive ?? true });
          } catch (error) {
            throw classifyFsError(error, path);
          }
        },

        async remove(
          path: string,
          rmOpts?: { readonly recursive?: boolean; readonly force?: boolean; readonly signal?: AbortSignal },
        ): Promise<void> {
          ensureNotAborted(rmOpts?.signal, path);
          const resolved = resolveForWrite(path, "Remove");
          try {
            await rm(resolved, { recursive: rmOpts?.recursive ?? false, force: rmOpts?.force ?? false });
          } catch (error) {
            throw classifyFsError(error, path);
          }
        },

        async rename(sourcePath: string, destinationPath: string, signal?: AbortSignal): Promise<void> {
          ensureNotAborted(signal, sourcePath);
          const src = resolveForWrite(sourcePath, "Rename");
          const dest = resolveForWrite(destinationPath, "Rename");
          try {
            await mkdir(dirname(dest), { recursive: true });
            await rename(src, dest);
          } catch (error) {
            throw classifyFsError(error, sourcePath);
          }
        },

        async exec(request: SandboxExecRequest): Promise<SandboxExecResult> {
          ensureNotAborted(request.signal);
          const rawCwd = request.cwd === undefined ? ctx.workdir : resolveForRead(request.cwd);
          let cwdExists = false;
          try {
            cwdExists = statSync(rawCwd).isDirectory();
          } catch {
            cwdExists = false;
          }
          if (!cwdExists) {
            throw new SandboxError("spawn_error", `Working directory does not exist: ${rawCwd}`);
          }

          let rawArgv: readonly string[];
          if (typeof request.command === "string") {
            const shell = resolveShellExecutable(options.shellPath);
            rawArgv = [shell, "-c", request.command];
          } else {
            if (request.command.length === 0 || !request.command[0]) {
              throw new SandboxError("spawn_error", "Empty argv: no program to run");
            }
            rawArgv = request.command;
          }

          let runner = selectedRunner;
          if (ctx.mode !== "off" && runner === undefined) {
            try {
              runner = await cachedProbeRunner(options);
              selectedRunner = runner;
            } catch (error) {
              throw new SandboxError(
                "unavailable",
                `SANDBOX_UNAVAILABLE: ${error instanceof Error ? error.message : String(error)}`,
                { cause: error },
              );
            }
            if (ctx.mode === "workspace" && runner.kind !== "bwrap" && privateTmpDir === undefined) {
              privateTmpDir = await mkdtemp(join(tmpdir(), "fa-sbx-tmp-"));
            }
          }

          const invocation =
            ctx.mode === "off"
              ? { program: rawArgv[0] as string, args: rawArgv.slice(1) }
              : wrapArgvWithRunner(runner as SelectedRunner, rawArgv, {
                  mode: ctx.mode,
                  workdir: ctx.workdir,
                  ...(privateTmpDir === undefined ? {} : { privateTmpDir }),
                  ...(ctx.protectedPaths === undefined ? {} : { protectedPaths: ctx.protectedPaths }),
                });

          const effectiveTmpDir =
            ctx.mode === "workspace" ? (runner?.kind === "bwrap" ? "/tmp" : privateTmpDir) : undefined;
          const childEnv: Record<string, string> = {
            ...(effectiveTmpDir === undefined
              ? {}
              : { TMPDIR: effectiveTmpDir, TMP: effectiveTmpDir, TEMP: effectiveTmpDir }),
            ...(request.env ?? {}),
          };

          const execController = new AbortController();
          activeAbortControllers.add(execController);
          const forwardAbort = () => execController.abort();
          request.signal?.addEventListener("abort", forwardAbort, { once: true });
          if (request.signal?.aborted) execController.abort();

          let outcome: SpawnCommandOutcome;
          try {
            outcome = await spawnFn({
              program: invocation.program,
              args: invocation.args,
              cwd: rawCwd,
              env: childEnv,
              ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
              signal: execController.signal,
              ...(request.onOutput === undefined ? {} : { onOutput: request.onOutput }),
            });
          } finally {
            request.signal?.removeEventListener("abort", forwardAbort);
            activeAbortControllers.delete(execController);
          }

          if (outcome.aborted || request.signal?.aborted) {
            throw new SandboxError("aborted", "Command aborted");
          }
          if (outcome.timedOut) {
            throw new SandboxError(
              "timeout",
              `Command timed out${request.timeoutMs === undefined ? "" : ` after ${request.timeoutMs}ms`}`,
            );
          }
          if (ctx.mode !== "off" && runner !== undefined && isRunnerFailure(runner, outcome)) {
            const detail = outcome.spawnError?.message ?? (outcome.stderr.trim() || `exit ${String(outcome.exitCode)}`);
            throw new SandboxError("unavailable", `SANDBOX_UNAVAILABLE: ${detail}`, { cause: outcome.spawnError });
          }
          if (outcome.spawnError !== undefined) {
            throw new SandboxError("spawn_error", outcome.spawnError.message, { cause: outcome.spawnError });
          }
          return {
            exitCode: outcome.exitCode ?? (outcome.signal !== null ? 128 : 1),
          };
        },

        async close(): Promise<void> {
          if (closed) return;
          closed = true;
          for (const controller of activeAbortControllers) controller.abort();
          activeAbortControllers.clear();
          if (privateTmpDir !== undefined) {
            const toRemove = privateTmpDir;
            privateTmpDir = undefined;
            await rm(toRemove, { recursive: true, force: true }).catch(() => undefined);
          }
        },
      };
    },
  };
}

export const localSandboxProvider: SandboxProvider = createLocalSandboxProvider();

let activeDefaultProvider: SandboxProvider = localSandboxProvider;

export function defaultSandboxProvider(): SandboxProvider {
  return activeDefaultProvider;
}

/** Swap the process-wide default sandbox provider for hermetic L1 unit tests (`test/unit-setup.ts`). */
export function setDefaultSandboxProviderForTest(provider: SandboxProvider | undefined): void {
  activeDefaultProvider = provider ?? localSandboxProvider;
}
