/**
 * Canonical in-process `SandboxProvider` test double (`test/doubles/sandbox-double.ts`).
 * Enforces the same canonical path confinement, `read-only` / `workspace` / `off` postures, protected paths,
 * platform gating, timeouts, and `AbortSignal` semantics as `localSandboxProvider` without spawning child processes.
 * Verified against the real OS sandbox in `test/integration/double-parity/sandbox-double.integration.test.ts`.
 */
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, statSync } from "node:fs";
import { lstat, mkdir, open as openFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, resolve } from "node:path";
import { agentError } from "@fastagent-sh/client/agent-api";
import {
  DEFAULT_WORKSPACE_STAGE_EXCLUDES,
  SandboxError,
  isPosixProtectedPath,
  isProtectedPath,
  isSecretEnvFilename,
  resolveConfinedPath,
  resolvePosixConfinedPath,
  resolvePosixReadablePath,
  resolveReadablePath,
  resolveRemoteProtectedPaths,
  type SandboxErrorCode,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxFileInfo,
  type SandboxFileKind,
  type SandboxOpenContext,
  type SandboxProvider,
  type SandboxSession,
} from "../../packages/fastagent/src/harness.ts";

export interface SandboxDoubleOptions {
  readonly platform?: NodeJS.Platform;
  /** Simulate a remote POSIX sandbox (e.g. `/workspace`) backed by an isolated temp directory off the host workdir. */
  readonly remote?: boolean;
  readonly remoteWorkdir?: string;
  /** Optional custom command handler invoked before the built-in POSIX shell subset interpreter. */
  readonly onExec?: (
    request: SandboxExecRequest,
    ctx: SandboxOpenContext,
  ) => Promise<SandboxExecResult | undefined> | SandboxExecResult | undefined;
}

function classifyNodeError(error: unknown, path: string): SandboxError {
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

interface TokenizedCommand {
  readonly tokens: string[];
  readonly redirect?: { readonly mode: ">" | ">>"; readonly target: string };
}

function expandEnvVars(raw: string, env: Readonly<Record<string, string>>): string {
  return raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, braced, plain) => {
    const name = (braced ?? plain) as string;
    return env[name] ?? "";
  });
}

function splitChain(command: string): Array<{ readonly op: "start" | "&&" | "||" | ";"; readonly segment: string }> {
  const out: Array<{ readonly op: "start" | "&&" | "||" | ";"; readonly segment: string }> = [];
  let quote: "'" | '"' | undefined;
  let escaped = false;
  let current = "";
  let nextOp: "start" | "&&" | "||" | ";" = "start";

  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if ((ch === "'" || ch === '"') && quote === undefined) {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === quote) {
      quote = undefined;
      current += ch;
      continue;
    }
    if (quote === undefined) {
      if ((ch === "&" && command[i + 1] === "&") || (ch === "|" && command[i + 1] === "|")) {
        const op = (ch + ch) as "&&" | "||";
        if (current.trim() !== "") out.push({ op: nextOp, segment: current.trim() });
        current = "";
        nextOp = op;
        i++;
        continue;
      }
      if (ch === ";" || ch === "\n") {
        if (current.trim() !== "") out.push({ op: nextOp, segment: current.trim() });
        current = "";
        nextOp = ";";
        continue;
      }
    }
    current += ch;
  }
  if (current.trim() !== "") out.push({ op: nextOp, segment: current.trim() });
  return out;
}

function tokenizeSegment(segment: string, env: Readonly<Record<string, string>>): TokenizedCommand {
  const rawTokens: Array<{ value: string; unquotedOperator?: ">" | ">>" }> = [];
  let current = "";
  let hasChars = false;
  let quote: "'" | '"' | undefined;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i] as string;
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else current += ch;
      hasChars = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = undefined;
      } else if (ch === "\\" && i + 1 < segment.length) {
        const next = segment[++i] as string;
        if (next === '"' || next === "\\" || next === "$" || next === "`") current += next;
        else current += `\\${next}`;
      } else if (ch === "$") {
        const match = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/.exec(segment.slice(i));
        if (match) {
          const varName = (match[1] ?? match[2]) as string;
          current += env[varName] ?? "";
          i += match[0].length - 1;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      hasChars = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (hasChars) {
        rawTokens.push({ value: current });
        current = "";
        hasChars = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasChars = true;
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      current += segment[++i];
      hasChars = true;
      continue;
    }
    if (ch === ">") {
      if (hasChars) {
        rawTokens.push({ value: current });
        current = "";
        hasChars = false;
      }
      if (segment[i + 1] === ">") {
        rawTokens.push({ value: ">>", unquotedOperator: ">>" });
        i++;
      } else {
        rawTokens.push({ value: ">", unquotedOperator: ">" });
      }
      continue;
    }
    if (ch === "$") {
      const match = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/.exec(segment.slice(i));
      if (match) {
        const varName = (match[1] ?? match[2]) as string;
        current += expandEnvVars(`$${varName}`, env);
        i += match[0].length - 1;
        hasChars = true;
        continue;
      }
    }
    current += ch;
    hasChars = true;
  }
  if (hasChars) rawTokens.push({ value: current });

  const tokens: string[] = [];
  let redirect: { readonly mode: ">" | ">>"; readonly target: string } | undefined;
  for (let i = 0; i < rawTokens.length; i++) {
    const tok = rawTokens[i]!;
    if (tok.unquotedOperator !== undefined) {
      const next = rawTokens[i + 1];
      if (next !== undefined) {
        redirect = { mode: tok.unquotedOperator, target: next.value };
        i++;
      }
      continue;
    }
    tokens.push(tok.value);
  }
  return redirect === undefined ? { tokens } : { tokens, redirect };
}

function formatPrintf(fmt: string, args: readonly string[]): string {
  const unescaped = fmt
    .replaceAll("\\n", "\n")
    .replaceAll("\\t", "\t")
    .replaceAll("\\r", "\r")
    .replaceAll("\\\\", "\\");
  let argIdx = 0;
  return unescaped.replace(/%[%sd]/g, (spec) => {
    if (spec === "%%") return "%";
    const val = args[argIdx++] ?? "";
    return spec === "%d" ? String(Number(val) || 0) : val;
  });
}

async function waitAbortable(ms: number, signal?: AbortSignal): Promise<"completed" | "aborted"> {
  if (signal?.aborted) return "aborted";
  return new Promise((resolvePromise) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolvePromise("aborted");
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolvePromise("completed");
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function createSandboxDouble(options: SandboxDoubleOptions = {}): SandboxProvider {
  const isRemote = options.remote === true || options.remoteWorkdir !== undefined;
  const remoteWorkdir = options.remoteWorkdir ?? "/workspace";

  return {
    name: isRemote ? "double-remote" : "double-local",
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

      if (!isRemote && (ctx.mode === "workspace" || ctx.mode === "read-only")) {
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

      if (!isRemote && ctx.mode !== "off" && ctx.requiresShell) {
        const platform = options.platform ?? process.platform;
        if (platform !== "darwin" && platform !== "linux") {
          throw agentError(
            "unavailable",
            `OS sandbox (${ctx.mode}) is unavailable for bash tools on this host: platform "${platform}" has no built-in local OS sandbox runner.`,
          );
        }
      }

      let remoteHostRoot: string | undefined;
      let remoteSkillsHostRoot: string | undefined;
      const mappedExtraRoots = new Map<string, string>();
      if (isRemote) {
        remoteHostRoot = mkdtempSync(join(tmpdir(), "fa-remote-sbx-"));
        const remoteWorkspaceHost = join(remoteHostRoot, "workspace");
        mkdirSync(remoteWorkspaceHost, { recursive: true });
        if (existsSync(ctx.workdir) && statSync(ctx.workdir).isDirectory()) {
          for (const name of readdirSyncSafe(ctx.workdir)) {
            if (DEFAULT_WORKSPACE_STAGE_EXCLUDES.has(name) || isSecretEnvFilename(name)) continue;
            const src = join(ctx.workdir, name);
            if (lstatSync(src).isSymbolicLink()) continue;
            cpSync(src, join(remoteWorkspaceHost, name), {
              recursive: true,
              filter: (entry) => !lstatSync(entry).isSymbolicLink() && !isSecretEnvFilename(basename(entry)),
            });
          }
        }
        if (ctx.extraReadableRoots !== undefined && ctx.extraReadableRoots.length > 0) {
          remoteSkillsHostRoot = join(remoteHostRoot, "extra-ro");
          mkdirSync(remoteSkillsHostRoot, { recursive: true });
          ctx.extraReadableRoots.forEach((hostExtra, idx) => {
            if (existsSync(hostExtra) && !lstatSync(hostExtra).isSymbolicLink() && statSync(hostExtra).isDirectory()) {
              const slot = join(remoteSkillsHostRoot!, `root-${idx}`);
              cpSync(hostExtra, slot, {
                recursive: true,
                filter: (entry) => !lstatSync(entry).isSymbolicLink(),
              });
              mappedExtraRoots.set(posix.resolve(hostExtra), slot);
            }
          });
        }
      }

      const sessionWorkdir = isRemote ? remoteWorkdir : ctx.workdir;
      const hostBackingWorkdir = isRemote ? join(remoteHostRoot!, "workspace") : ctx.workdir;
      const remoteProtected = isRemote
        ? resolveRemoteProtectedPaths(ctx.workdir, remoteWorkdir, ctx.protectedPaths)
        : undefined;

      let closed = false;
      const activeAborts = new Set<AbortController>();

      const ensureOpen = (signal?: AbortSignal, path?: string): void => {
        if (signal?.aborted) {
          throw new SandboxError("aborted", "Operation aborted", path === undefined ? undefined : { path });
        }
        if (closed) {
          throw new SandboxError("unavailable", "Sandbox session is closed", path === undefined ? undefined : { path });
        }
      };

      const mapToHostRead = (inputPath: string): { hostPath: string; virtualPath: string } => {
        if (isRemote) {
          const allowedExtras = [...mappedExtraRoots.keys()];
          const virtual =
            ctx.mode === "off"
              ? posix.isAbsolute(inputPath)
                ? posix.resolve(inputPath)
                : posix.resolve(remoteWorkdir, inputPath)
              : resolvePosixReadablePath(remoteWorkdir, inputPath, allowedExtras);
          for (const [virtualRoot, hostSlot] of mappedExtraRoots) {
            const rel = posix.relative(virtualRoot, virtual);
            if (rel === "" || (!rel.startsWith("..") && !posix.isAbsolute(rel))) {
              const hostResolved = resolveConfinedPath(hostSlot, rel === "" ? "." : rel);
              return { hostPath: hostResolved, virtualPath: virtual };
            }
          }
          const relWs = posix.relative(remoteWorkdir, virtual);
          const hostResolved = resolveConfinedPath(hostBackingWorkdir, relWs === "" ? "." : relWs);
          return { hostPath: hostResolved, virtualPath: virtual };
        }
        if (ctx.mode === "off") {
          if (!inputPath || inputPath.includes("\0")) {
            throw new SandboxError("invalid", "Path must be a non-empty string without NUL bytes");
          }
          const resolved = isAbsolute(inputPath) ? resolve(inputPath) : resolve(ctx.workdir, inputPath);
          return { hostPath: resolved, virtualPath: resolved };
        }
        const resolved = resolveReadablePath(ctx.workdir, inputPath, ctx.extraReadableRoots);
        return { hostPath: resolved, virtualPath: resolved };
      };

      const mapToHostWrite = (inputPath: string, verb = "Write"): { hostPath: string; virtualPath: string } => {
        if (ctx.mode === "read-only") {
          throw new SandboxError("permission_denied", `${verb} denied: sandbox is in read-only mode`, {
            path: inputPath,
          });
        }
        if (isRemote) {
          const virtual =
            ctx.mode === "off"
              ? posix.isAbsolute(inputPath)
                ? posix.resolve(inputPath)
                : posix.resolve(remoteWorkdir, inputPath)
              : resolvePosixConfinedPath(remoteWorkdir, inputPath);
          if (isPosixProtectedPath(virtual, remoteProtected)) {
            throw new SandboxError("permission_denied", `${verb} denied: path is protected (${inputPath})`, {
              path: inputPath,
            });
          }
          const relWs = posix.relative(remoteWorkdir, virtual);
          const hostResolved = resolveConfinedPath(hostBackingWorkdir, relWs === "" ? "." : relWs);
          return { hostPath: hostResolved, virtualPath: virtual };
        }
        const resolved =
          ctx.mode === "off"
            ? !inputPath || inputPath.includes("\0")
              ? (() => {
                  throw new SandboxError("invalid", "Path must be a non-empty string without NUL bytes");
                })()
              : isAbsolute(inputPath)
                ? resolve(inputPath)
                : resolve(ctx.workdir, inputPath)
            : resolveConfinedPath(ctx.workdir, inputPath);
        if (isProtectedPath(resolved, ctx.protectedPaths)) {
          throw new SandboxError("permission_denied", `${verb} denied: path is protected (${inputPath})`, {
            path: inputPath,
          });
        }
        return { hostPath: resolved, virtualPath: resolved };
      };

      const session: SandboxSession = {
        id: isRemote ? `double:remote:${randomUUID()}` : "local:host",
        workdir: sessionWorkdir,
        mode: ctx.mode,

        resolvePath(path: string, access: "read" | "write" = "read"): string {
          return access === "write" ? mapToHostWrite(path).virtualPath : mapToHostRead(path).virtualPath;
        },

        async stat(path: string, signal?: AbortSignal): Promise<SandboxFileInfo | undefined> {
          ensureOpen(signal, path);
          const { hostPath, virtualPath } = mapToHostRead(path);
          try {
            const st = await lstat(hostPath);
            const kind = fileKindOf(st);
            if (kind === undefined) throw new SandboxError("invalid", `Unsupported file type: ${path}`, { path });
            return {
              name: isRemote ? posix.basename(virtualPath) : basename(virtualPath),
              path: virtualPath,
              kind,
              size: st.size,
              mtimeMs: st.mtimeMs,
            };
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
            throw classifyNodeError(error, path);
          }
        },

        async readBytes(
          path: string,
          readOpts?: { readonly offset?: number; readonly length?: number; readonly signal?: AbortSignal },
        ): Promise<Uint8Array> {
          ensureOpen(readOpts?.signal, path);
          const { hostPath } = mapToHostRead(path);
          let handle: Awaited<ReturnType<typeof openFile>> | undefined;
          try {
            if (!isRemote && ctx.mode !== "off") {
              const real = await realpath(hostPath).catch(() => hostPath);
              resolveReadablePath(ctx.workdir, real, ctx.extraReadableRoots);
            }
            handle = await openFile(hostPath, "r");
            const st = await handle.stat();
            if (st.isDirectory()) throw new SandboxError("is_directory", `Cannot read directory: ${path}`, { path });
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
              ensureOpen(readOpts?.signal, path);
              const { bytesRead } = await handle.read(buf, total, toRead - total, offset + total);
              if (bytesRead === 0) break;
              total += bytesRead;
            }
            return total === buf.byteLength ? buf : buf.subarray(0, total);
          } catch (error) {
            throw classifyNodeError(error, path);
          } finally {
            await handle?.close().catch(() => undefined);
          }
        },

        async writeBytes(path: string, content: string | Uint8Array, signal?: AbortSignal): Promise<void> {
          ensureOpen(signal, path);
          const { hostPath } = mapToHostWrite(path, "Write");
          try {
            await mkdir(dirname(hostPath), { recursive: true });
            await writeFile(hostPath, content);
          } catch (error) {
            throw classifyNodeError(error, path);
          }
        },

        async listDir(path: string, signal?: AbortSignal): Promise<readonly SandboxFileInfo[]> {
          ensureOpen(signal, path);
          const { hostPath, virtualPath } = mapToHostRead(path);
          try {
            const entries = await readdir(hostPath, { withFileTypes: true });
            const out: SandboxFileInfo[] = [];
            for (const entry of entries) {
              const entryHost = join(hostPath, entry.name);
              let st: Awaited<ReturnType<typeof lstat>>;
              try {
                st = await lstat(entryHost);
              } catch (err) {
                if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
                throw err;
              }
              const kind = fileKindOf(st);
              if (kind !== undefined) {
                out.push({
                  name: entry.name,
                  path: isRemote ? posix.join(virtualPath, entry.name) : join(virtualPath, entry.name),
                  kind,
                  size: st.size,
                  mtimeMs: st.mtimeMs,
                });
              }
            }
            return out.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
          } catch (error) {
            throw classifyNodeError(error, path);
          }
        },

        async mkdir(
          path: string,
          mkdirOpts?: { readonly recursive?: boolean; readonly signal?: AbortSignal },
        ): Promise<void> {
          ensureOpen(mkdirOpts?.signal, path);
          const { hostPath } = mapToHostWrite(path, "Create directory");
          try {
            await mkdir(hostPath, { recursive: mkdirOpts?.recursive ?? true });
          } catch (error) {
            throw classifyNodeError(error, path);
          }
        },

        async remove(
          path: string,
          rmOpts?: { readonly recursive?: boolean; readonly force?: boolean; readonly signal?: AbortSignal },
        ): Promise<void> {
          ensureOpen(rmOpts?.signal, path);
          const { hostPath } = mapToHostWrite(path, "Remove");
          try {
            await rm(hostPath, { recursive: rmOpts?.recursive ?? false, force: rmOpts?.force ?? false });
          } catch (error) {
            throw classifyNodeError(error, path);
          }
        },

        async rename(sourcePath: string, destinationPath: string, signal?: AbortSignal): Promise<void> {
          ensureOpen(signal, sourcePath);
          const src = mapToHostWrite(sourcePath, "Rename");
          const dest = mapToHostWrite(destinationPath, "Rename");
          try {
            await mkdir(dirname(dest.hostPath), { recursive: true });
            await rename(src.hostPath, dest.hostPath);
          } catch (error) {
            throw classifyNodeError(error, sourcePath);
          }
        },

        async exec(request: SandboxExecRequest): Promise<SandboxExecResult> {
          ensureOpen(request.signal);
          if (options.onExec !== undefined) {
            const custom = await options.onExec(request, ctx);
            if (custom !== undefined) return custom;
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

          try {
            const env = request.env ?? {};
            const execCwd = request.cwd ?? sessionWorkdir;
            const hostCwd = mapToHostRead(execCwd).hostPath;
            if (!existsSync(hostCwd) || !statSync(hostCwd).isDirectory()) {
              throw new SandboxError("spawn_error", `Working directory does not exist: ${execCwd}`);
            }

            const resolveInCwd = (p: string): string =>
              isRemote
                ? posix.isAbsolute(p)
                  ? p
                  : posix.resolve(execCwd, p)
                : isAbsolute(p)
                  ? p
                  : resolve(execCwd, p);

            const emitOut = (stream: "stdout" | "stderr", text: string): void => {
              if (text.length > 0) request.onOutput?.({ stream, text });
            };

            const applyRedirect = async (
              redirect: { readonly mode: ">" | ">>"; readonly target: string } | undefined,
              stdoutText: string,
            ): Promise<number | undefined> => {
              if (redirect === undefined) {
                emitOut("stdout", stdoutText);
                return undefined;
              }
              const target = resolveInCwd(redirect.target);
              try {
                if (redirect.mode === ">>") {
                  let prev = "";
                  const existing = await session.stat(target, execController.signal);
                  if (existing !== undefined) {
                    prev = new TextDecoder("utf-8").decode(
                      await session.readBytes(target, { signal: execController.signal }),
                    );
                  }
                  await session.writeBytes(target, prev + stdoutText, execController.signal);
                } else {
                  await session.writeBytes(target, stdoutText, execController.signal);
                }
                return undefined;
              } catch (err) {
                emitOut("stderr", `${redirect.target}: Operation not permitted (${(err as Error).message})\n`);
                return 1;
              }
            };

            const runArgv = async (
              tokens: readonly string[],
              redirect?: { readonly mode: ">" | ">>"; readonly target: string },
            ): Promise<number> => {
              if (execController.signal.aborted) {
                throw timedOut
                  ? new SandboxError("timeout", `Command timed out after ${String(request.timeoutMs)}ms`)
                  : new SandboxError("aborted", "Command aborted");
              }
              const cmd = tokens[0];
              if (cmd === undefined || cmd === "") return 0;
              const args = tokens.slice(1);

              switch (cmd) {
                case "true":
                case ":":
                  return (await applyRedirect(redirect, "")) ?? 0;
                case "false":
                  return 1;
                case "exit": {
                  const code = args[0] === undefined ? 0 : Number.parseInt(args[0], 10);
                  return Number.isNaN(code) ? 2 : code;
                }
                case "pwd":
                  return (await applyRedirect(redirect, `${execCwd}\n`)) ?? 0;
                case "echo": {
                  const noNewline = args[0] === "-n";
                  const body = (noNewline ? args.slice(1) : args).join(" ");
                  return (await applyRedirect(redirect, noNewline ? body : `${body}\n`)) ?? 0;
                }
                case "printf": {
                  const fmt = args[0] ?? "";
                  const rendered = formatPrintf(fmt, args.slice(1));
                  return (await applyRedirect(redirect, rendered)) ?? 0;
                }
                case "cat": {
                  let acc = "";
                  for (const fileArg of args) {
                    const p = resolveInCwd(fileArg);
                    try {
                      const bytes = await session.readBytes(p, { signal: execController.signal });
                      acc += new TextDecoder("utf-8").decode(bytes);
                    } catch (err) {
                      emitOut("stderr", `cat: ${fileArg}: ${(err as Error).message}\n`);
                      return 1;
                    }
                  }
                  return (await applyRedirect(redirect, acc)) ?? 0;
                }
                case "ls": {
                  const target = resolveInCwd(args.find((a) => !a.startsWith("-")) ?? ".");
                  try {
                    const list = await session.listDir(target, execController.signal);
                    const rendered = list.length === 0 ? "" : `${list.map((e) => e.name).join("\n")}\n`;
                    return (await applyRedirect(redirect, rendered)) ?? 0;
                  } catch (err) {
                    emitOut("stderr", `ls: ${target}: ${(err as Error).message}\n`);
                    return 1;
                  }
                }
                case "mkdir": {
                  const recursive = args.includes("-p");
                  const dirs = args.filter((a) => !a.startsWith("-"));
                  for (const d of dirs) {
                    try {
                      await session.mkdir(resolveInCwd(d), { recursive, signal: execController.signal });
                    } catch (err) {
                      emitOut("stderr", `mkdir: ${d}: Operation not permitted (${(err as Error).message})\n`);
                      return 1;
                    }
                  }
                  return 0;
                }
                case "rm": {
                  const recursive = args.some((a) => a.startsWith("-") && (a.includes("r") || a.includes("R")));
                  const force = args.some((a) => a.startsWith("-") && a.includes("f"));
                  const targets = args.filter((a) => !a.startsWith("-"));
                  for (const t of targets) {
                    try {
                      await session.remove(resolveInCwd(t), { recursive, force, signal: execController.signal });
                    } catch (err) {
                      emitOut("stderr", `rm: ${t}: Operation not permitted (${(err as Error).message})\n`);
                      return 1;
                    }
                  }
                  return 0;
                }
                case "mv": {
                  if (args.length < 2) {
                    emitOut("stderr", "mv: missing operand\n");
                    return 1;
                  }
                  try {
                    await session.rename(resolveInCwd(args[0]!), resolveInCwd(args[1]!), execController.signal);
                    return 0;
                  } catch (err) {
                    emitOut("stderr", `mv: Operation not permitted (${(err as Error).message})\n`);
                    return 1;
                  }
                }
                case "cp": {
                  if (args.length < 2) {
                    emitOut("stderr", "cp: missing operand\n");
                    return 1;
                  }
                  try {
                    const data = await session.readBytes(resolveInCwd(args[0]!), { signal: execController.signal });
                    await session.writeBytes(resolveInCwd(args[1]!), data, execController.signal);
                    return 0;
                  } catch (err) {
                    emitOut("stderr", `cp: Operation not permitted (${(err as Error).message})\n`);
                    return 1;
                  }
                }
                case "env":
                case "printenv": {
                  if (args[0] !== undefined) {
                    const val = env[args[0]];
                    if (val === undefined) return 1;
                    return (await applyRedirect(redirect, `${val}\n`)) ?? 0;
                  }
                  const lines = Object.entries(env)
                    .map(([k, v]) => `${k}=${v}`)
                    .join("\n");
                  return (await applyRedirect(redirect, lines ? `${lines}\n` : "")) ?? 0;
                }
                case "sleep": {
                  const secs = Number(args[0] ?? "0");
                  const ms = Number.isFinite(secs) && secs > 0 ? Math.round(secs * 1000) : 0;
                  const state = await waitAbortable(ms, execController.signal);
                  if (state === "aborted") {
                    throw timedOut
                      ? new SandboxError("timeout", `Command timed out after ${String(request.timeoutMs)}ms`)
                      : new SandboxError("aborted", "Command aborted");
                  }
                  return 0;
                }
                default: {
                  emitOut("stderr", `${cmd}: command not found in sandbox-double\n`);
                  return 127;
                }
              }
            };

            if (typeof request.command !== "string") {
              const exitCode = await runArgv(request.command);
              return { exitCode };
            }

            const chain = splitChain(request.command);
            let lastExit = 0;
            for (const step of chain) {
              if (step.op === "&&" && lastExit !== 0) continue;
              if (step.op === "||" && lastExit === 0) continue;
              const parsed = tokenizeSegment(step.segment, env);
              lastExit = await runArgv(parsed.tokens, parsed.redirect);
            }
            return { exitCode: lastExit };
          } finally {
            if (timer !== undefined) clearTimeout(timer);
            request.signal?.removeEventListener("abort", forwardAbort);
            activeAborts.delete(execController);
          }
        },

        async close(): Promise<void> {
          if (closed) return;
          closed = true;
          for (const ctrl of activeAborts) ctrl.abort();
          activeAborts.clear();
          if (remoteHostRoot !== undefined) {
            const rootToClean = remoteHostRoot;
            remoteHostRoot = undefined;
            await rm(rootToClean, { recursive: true, force: true }).catch(() => undefined);
          }
        },
      };

      return session;
    },
  };
}

function readdirSyncSafe(dir: string): string[] {
  try {
    return statSync(dir).isDirectory() ? readdirSync(dir) : [];
  } catch {
    return [];
  }
}

export function createRemoteSandboxDouble(options: Omit<SandboxDoubleOptions, "remote"> = {}): SandboxProvider {
  return createSandboxDouble({ ...options, remote: true });
}
