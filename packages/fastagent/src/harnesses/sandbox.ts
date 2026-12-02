/**
 * Harness-neutral `SandboxProvider` / `SandboxSession` contract, typed `SandboxError` taxonomy,
 * and canonical workspace path confinement (`resolveConfinedPath`, `resolveReadablePath`, `isProtectedPath`).
 */
import { lstatSync, realpathSync } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import type { SandboxMode } from "./define.ts";

export type SandboxFileKind = "file" | "directory" | "symlink";

export interface SandboxFileInfo {
  readonly name: string;
  readonly path: string;
  readonly kind: SandboxFileKind;
  readonly size: number;
  readonly mtimeMs: number;
}

export interface SandboxExecRequest {
  /** Shell command string (run via POSIX shell `-c`) or literal argv `[program, ...args]`. */
  readonly command: string | readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onOutput?: (chunk: { readonly stream: "stdout" | "stderr"; readonly text: string }) => void;
}

export interface SandboxExecResult {
  readonly exitCode: number;
}

export interface SandboxOpenContext {
  readonly instanceName: string;
  readonly workdir: string;
  readonly mode: SandboxMode;
  /** Canonical paths inside `workdir` that mutating operations must never modify (e.g. `.fastagent`, `.state`). */
  readonly protectedPaths?: readonly string[];
  /** Additional read-only directory roots allowed for reads (such as `definition.dir/skills`). */
  readonly extraReadableRoots?: readonly string[];
  /** Whether `bash` is enabled in `codingTools`, requiring confined command execution to be usable. */
  readonly requiresShell: boolean;
  /**
   * Scoped provider control-plane credentials picked strictly from the provider's declared `secretNames` allowlist.
   * Never includes unrelated agent secrets (e.g. model keys or database URLs) and must never be forwarded to sandbox
   * `exec` envs. When defined (always passed by `openAgent`/CLI for providers declaring `secretNames`, even as `{}`),
   * providers must fail closed on missing credentials rather than falling back to ambient host `process.env` or home
   * config files; standalone `provider.open()` calls leaving `secrets` `undefined` may use SDK ambient defaults.
   */
  readonly secrets?: Readonly<Record<string, string>>;
}

export interface SandboxSession {
  readonly id: string;
  readonly workdir: string;
  readonly mode: SandboxMode;
  resolvePath(path: string, access?: "read" | "write"): Promise<string> | string;
  stat(path: string, signal?: AbortSignal): Promise<SandboxFileInfo | undefined>;
  readBytes(
    path: string,
    options?: { readonly offset?: number; readonly length?: number; readonly signal?: AbortSignal },
  ): Promise<Uint8Array>;
  writeBytes(path: string, content: string | Uint8Array, signal?: AbortSignal): Promise<void>;
  listDir(path: string, signal?: AbortSignal): Promise<readonly SandboxFileInfo[]>;
  mkdir(path: string, options?: { readonly recursive?: boolean; readonly signal?: AbortSignal }): Promise<void>;
  remove(
    path: string,
    options?: { readonly recursive?: boolean; readonly force?: boolean; readonly signal?: AbortSignal },
  ): Promise<void>;
  rename(sourcePath: string, destinationPath: string, signal?: AbortSignal): Promise<void>;
  exec(request: SandboxExecRequest): Promise<SandboxExecResult>;
  close(): Promise<void> | void;
}

export interface SandboxProvider {
  readonly name: string;
  /** Optional allowlist of credential secret names this provider consumes during `open(ctx)` (e.g. `["E2B_API_KEY"]`). */
  readonly secretNames?: readonly string[];
  open(ctx: SandboxOpenContext): Promise<SandboxSession>;
}

export type SandboxErrorCode =
  | "aborted"
  | "timeout"
  | "permission_denied"
  | "not_found"
  | "not_directory"
  | "is_directory"
  | "invalid"
  | "unavailable"
  | "spawn_error"
  | "unknown";

export class SandboxError extends Error {
  readonly code: SandboxErrorCode;
  readonly path?: string;

  constructor(code: SandboxErrorCode, message: string, options?: { readonly path?: string; readonly cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "SandboxError";
    this.code = code;
    if (options?.path !== undefined) this.path = options.path;
  }
}

/** Canonicalize `target` by resolving the deepest existing ancestor via `realpathSync` and rejoining trailing segments. */
export function canonicalizePath(target: string): string {
  const abs = resolve(target);
  const trailing: string[] = [];
  let current = abs;
  for (;;) {
    try {
      const real = realpathSync(current);
      return trailing.length === 0 ? real : resolve(real, ...trailing);
    } catch {
      const parent = dirname(current);
      if (parent === current) return abs;
      trailing.unshift(relative(parent, current));
      current = parent;
    }
  }
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Resolve `targetPath` relative to `workdir` and verify it cannot escape `workdir`
 * through `..` traversal, existing symlinks, or dangling symlinks pointing outside the workspace.
 */
export function resolveConfinedPath(workdir: string, targetPath: string): string {
  if (!isAbsolute(workdir)) {
    throw new SandboxError("invalid", `Sandbox workdir must be an absolute path, got ${JSON.stringify(workdir)}`);
  }
  if (!targetPath || typeof targetPath !== "string" || targetPath.includes("\0")) {
    throw new SandboxError("invalid", "Path must be a non-empty string without NUL bytes");
  }
  const canonicalRoot = canonicalizePath(workdir);
  const candidate = isAbsolute(targetPath) ? resolve(targetPath) : resolve(canonicalRoot, targetPath);

  const resolveExisting = (entryPath: string): string | undefined => {
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(entryPath);
    } catch {
      return undefined;
    }
    if (stat.isSymbolicLink()) {
      let resolvedLink: string;
      try {
        resolvedLink = realpathSync(entryPath);
      } catch {
        throw new SandboxError("permission_denied", `Refusing dangling symlink: ${targetPath}`, { path: targetPath });
      }
      if (!isInsideRoot(canonicalRoot, resolvedLink)) {
        throw new SandboxError("permission_denied", `Path escapes workspace: ${targetPath}`, { path: targetPath });
      }
      return resolvedLink;
    }
    const resolved = realpathSync(entryPath);
    if (!isInsideRoot(canonicalRoot, resolved)) {
      throw new SandboxError("permission_denied", `Path escapes workspace: ${targetPath}`, { path: targetPath });
    }
    return resolved;
  };

  const direct = resolveExisting(candidate);
  if (direct !== undefined) return direct;

  const trailingSegments: string[] = [];
  let current = candidate;
  for (;;) {
    const parent = dirname(current);
    if (parent === current) {
      throw new SandboxError("permission_denied", `Path escapes workspace: ${targetPath}`, { path: targetPath });
    }
    trailingSegments.unshift(relative(parent, current));
    current = parent;
    const resolvedAncestor = resolveExisting(current);
    if (resolvedAncestor !== undefined) {
      const finalPath = resolve(resolvedAncestor, ...trailingSegments);
      if (!isInsideRoot(canonicalRoot, finalPath)) {
        throw new SandboxError("permission_denied", `Path escapes workspace: ${targetPath}`, { path: targetPath });
      }
      return finalPath;
    }
  }
}

/**
 * Resolve `targetPath` for read-only access inside `workdir` or an explicit absolute root in `extraReadableRoots`
 * (such as a built definition's `skills/` directory when `workdir` is an external data volume).
 * Relative paths resolve strictly against `workdir`; every root enforces the same symlink and `..` confinement.
 */
export function resolveReadablePath(
  workdir: string,
  targetPath: string,
  extraReadableRoots?: readonly string[],
): string {
  for (const extraRoot of extraReadableRoots ?? []) {
    if (!isAbsolute(extraRoot)) {
      throw new SandboxError(
        "invalid",
        `Extra readable root must be an absolute path, got ${JSON.stringify(extraRoot)}`,
      );
    }
  }
  try {
    return resolveConfinedPath(workdir, targetPath);
  } catch (workdirError) {
    if (
      !isAbsolute(targetPath) ||
      extraReadableRoots === undefined ||
      extraReadableRoots.length === 0 ||
      !(workdirError instanceof Error) ||
      !workdirError.message.startsWith("Path escapes workspace:")
    ) {
      throw workdirError;
    }
    for (const extraRoot of extraReadableRoots) {
      let rootStat: ReturnType<typeof lstatSync>;
      try {
        rootStat = lstatSync(extraRoot);
      } catch {
        continue;
      }
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) continue;
      try {
        return resolveConfinedPath(extraRoot, targetPath);
      } catch (extraError) {
        if (extraError instanceof Error && extraError.message.startsWith("Refusing dangling symlink:")) {
          throw extraError;
        }
      }
    }
    throw workdirError;
  }
}

/** Whether `resolvedPath` lies at or inside any protected host path (both sides canonicalized via existing ancestors). */
export function isProtectedPath(resolvedPath: string, protectedPaths: readonly string[] | undefined): boolean {
  if (protectedPaths === undefined || protectedPaths.length === 0) return false;
  const canonicalTarget = canonicalizePath(resolvedPath);
  for (const rawProtected of protectedPaths) {
    const canonicalProtected = canonicalizePath(rawProtected);
    const rel = relative(canonicalProtected, canonicalTarget);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) return true;
  }
  return false;
}

function isInsidePosixRoot(root: string, candidate: string): boolean {
  const rel = posix.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !posix.isAbsolute(rel));
}

/** Pure POSIX path confinement for remote sandboxes (E2B, Vercel Sandbox, isolated containers). */
export function resolvePosixConfinedPath(workdir: string, targetPath: string): string {
  if (!posix.isAbsolute(workdir)) {
    throw new SandboxError("invalid", `Remote sandbox workdir must be an absolute POSIX path: ${workdir}`);
  }
  if (!targetPath || typeof targetPath !== "string" || targetPath.includes("\0")) {
    throw new SandboxError("invalid", "Path must be a non-empty string without NUL bytes");
  }
  const normalizedRoot = posix.resolve(workdir);
  const candidate = posix.isAbsolute(targetPath)
    ? posix.resolve(targetPath)
    : posix.resolve(normalizedRoot, targetPath);
  if (!isInsidePosixRoot(normalizedRoot, candidate)) {
    throw new SandboxError("permission_denied", `Path escapes workspace: ${targetPath}`, { path: targetPath });
  }
  return candidate;
}

/** Pure POSIX readable-path resolution across `workdir` and mapped remote `extraReadableRoots`. */
export function resolvePosixReadablePath(
  workdir: string,
  targetPath: string,
  extraReadableRoots?: readonly string[],
): string {
  try {
    return resolvePosixConfinedPath(workdir, targetPath);
  } catch (workdirError) {
    if (
      !posix.isAbsolute(targetPath) ||
      extraReadableRoots === undefined ||
      extraReadableRoots.length === 0 ||
      !(workdirError instanceof Error) ||
      !workdirError.message.startsWith("Path escapes workspace:")
    ) {
      throw workdirError;
    }
    const candidate = posix.resolve(targetPath);
    for (const rawExtra of extraReadableRoots) {
      const extraRoot = posix.resolve(rawExtra);
      if (isInsidePosixRoot(extraRoot, candidate)) return candidate;
    }
    throw workdirError;
  }
}

/** Pure POSIX check whether `resolvedPath` is inside any protected remote path. */
export function isPosixProtectedPath(resolvedPath: string, protectedPaths: readonly string[] | undefined): boolean {
  if (protectedPaths === undefined || protectedPaths.length === 0) return false;
  const target = posix.resolve(resolvedPath);
  for (const rawProtected of protectedPaths) {
    const root = posix.resolve(rawProtected);
    if (isInsidePosixRoot(root, target)) return true;
  }
  return false;
}

/** Quote one argument safely for POSIX `/bin/sh -c` execution. */
export function shellQuotePosix(arg: string): string {
  if (arg === "") return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg;
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

/** Convert a shell command string or literal argv tuple into a POSIX shell command string. */
export function formatPosixCommand(command: string | readonly string[]): string {
  if (typeof command === "string") return command;
  if (command.length === 0) {
    throw new SandboxError("invalid", "Command argv must not be empty");
  }
  return command.map(shellQuotePosix).join(" ");
}

/**
 * Project host `protectedPaths` inside `hostWorkdir` onto `remoteWorkdir`, always protecting
 * `.state` and `.fastagent` inside the remote workspace.
 */
export function resolveRemoteProtectedPaths(
  hostWorkdir: string,
  remoteWorkdir: string,
  hostProtectedPaths?: readonly string[],
): readonly string[] {
  if (!posix.isAbsolute(remoteWorkdir)) {
    throw new SandboxError("invalid", `Remote sandbox workdir must be an absolute POSIX path: ${remoteWorkdir}`);
  }
  const normalizedRemote = posix.resolve(remoteWorkdir);
  const canonicalHostRoot = isAbsolute(hostWorkdir) ? canonicalizePath(hostWorkdir) : hostWorkdir;
  const projected = new Set<string>([
    posix.join(normalizedRemote, ".state"),
    posix.join(normalizedRemote, ".fastagent"),
  ]);
  for (const rawProtected of hostProtectedPaths ?? []) {
    if (!isAbsolute(rawProtected) || !isAbsolute(canonicalHostRoot)) continue;
    const rel = relative(canonicalHostRoot, canonicalizePath(rawProtected));
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) continue;
    const posixRel = rel.split(sep).join("/");
    projected.add(posix.resolve(normalizedRemote, posixRel));
  }
  return [...projected].toSorted();
}

export interface RemoteExtraRootMapping {
  /** Normalized host-side root path passed in `SandboxOpenContext.extraReadableRoots`. */
  readonly hostRoot: string;
  /** Remote POSIX directory where `hostRoot` files were staged read-only. */
  readonly remoteRoot: string;
}

export interface ResolvedRemotePath {
  /** Logical POSIX path reported back to the harness (matches workspace or host extra root). */
  readonly virtualPath: string;
  /** Concrete POSIX path inside the remote sandbox container/VM. */
  readonly remotePath: string;
}

export interface RemotePathRouter {
  readonly workdir: string;
  readonly protectedPaths: readonly string[];
  resolveRead(inputPath: string): ResolvedRemotePath;
  resolveWrite(inputPath: string, verb?: string): ResolvedRemotePath;
  resolveCwd(cwd?: string): string;
}

function normalizeHostKey(hostPath: string): string {
  return posix.resolve(hostPath.split(sep).join("/"));
}

/**
 * Shared path-confinement and read-only staging router for remote POSIX `SandboxProvider` adapters.
 * Guarantees identical workspace confinement, `.state`/`.fastagent` protection, `read-only` refusal,
 * and `extraReadableRoots` translation across all commercial and custom remote sandboxes.
 */
export function createRemotePathRouter(options: {
  readonly hostWorkdir: string;
  readonly remoteWorkdir: string;
  readonly mode: SandboxMode;
  readonly hostProtectedPaths?: readonly string[];
  readonly extraRootMappings?: readonly RemoteExtraRootMapping[];
}): RemotePathRouter {
  if (!posix.isAbsolute(options.remoteWorkdir)) {
    throw new SandboxError(
      "invalid",
      `Remote sandbox workdir must be an absolute POSIX path: ${options.remoteWorkdir}`,
    );
  }
  const workdir = posix.resolve(options.remoteWorkdir);
  const protectedPaths = resolveRemoteProtectedPaths(options.hostWorkdir, workdir, options.hostProtectedPaths);
  const mappings = (options.extraRootMappings ?? []).map((entry) => ({
    hostRoot: normalizeHostKey(entry.hostRoot),
    remoteRoot: posix.resolve(entry.remoteRoot),
  }));
  const allowedHostRoots = mappings.map((entry) => entry.hostRoot);

  const mapIfExtra = (virtualPath: string): ResolvedRemotePath | undefined => {
    for (const mapping of mappings) {
      const rel = posix.relative(mapping.hostRoot, virtualPath);
      if (rel === "" || (!rel.startsWith("..") && !posix.isAbsolute(rel))) {
        return {
          virtualPath,
          remotePath: rel === "" ? mapping.remoteRoot : posix.resolve(mapping.remoteRoot, rel),
        };
      }
    }
    return undefined;
  };

  const resolveUnconfined = (inputPath: string): string => {
    if (!inputPath || typeof inputPath !== "string" || inputPath.includes("\0")) {
      throw new SandboxError("invalid", "Path must be a non-empty string without NUL bytes");
    }
    return posix.isAbsolute(inputPath) ? posix.resolve(inputPath) : posix.resolve(workdir, inputPath);
  };

  return {
    workdir,
    protectedPaths,

    resolveRead(inputPath: string): ResolvedRemotePath {
      const virtualPath =
        options.mode === "off"
          ? resolveUnconfined(inputPath)
          : resolvePosixReadablePath(workdir, inputPath, allowedHostRoots);
      return mapIfExtra(virtualPath) ?? { virtualPath, remotePath: virtualPath };
    },

    resolveWrite(inputPath: string, verb = "Write"): ResolvedRemotePath {
      if (options.mode === "read-only") {
        throw new SandboxError("permission_denied", `${verb} denied: sandbox is in read-only mode`, {
          path: inputPath,
        });
      }
      const resolved =
        options.mode === "off" ? resolveUnconfined(inputPath) : resolvePosixConfinedPath(workdir, inputPath);
      if (isPosixProtectedPath(resolved, protectedPaths)) {
        throw new SandboxError("permission_denied", `${verb} denied: path is protected (${inputPath})`, {
          path: inputPath,
        });
      }
      return { virtualPath: resolved, remotePath: resolved };
    },

    resolveCwd(cwd?: string): string {
      if (cwd === undefined) return workdir;
      const resolved = options.mode === "off" ? resolveUnconfined(cwd) : resolvePosixConfinedPath(workdir, cwd);
      return resolved;
    },
  };
}

export interface StagedFile {
  readonly remotePath: string;
  readonly bytes: Uint8Array;
}

/**
 * Recursively collect regular files from a host directory for staging into a remote sandbox.
 * Skips symlinks and excluded directory/file names so host symlinks or local state cannot leak.
 */
/** Whether `name` is a local secret environment file (`.env`, `.env.local`, `prod.env`, etc., excluding `.env.example`). */
export function isSecretEnvFilename(name: string): boolean {
  return (name === ".env" || name.startsWith(".env.") || name.endsWith(".env")) && name !== ".env.example";
}

export async function collectStageableFiles(
  hostRoot: string,
  remoteRoot: string,
  options?: { readonly excludeNames?: ReadonlySet<string>; readonly excludeSecretEnvFiles?: boolean },
): Promise<readonly StagedFile[]> {
  if (!posix.isAbsolute(remoteRoot)) {
    throw new SandboxError("invalid", `Remote staging root must be an absolute POSIX path: ${remoteRoot}`);
  }
  const normalizedRemote = posix.resolve(remoteRoot);
  const excludes = options?.excludeNames;
  const excludeSecretEnvFiles = options?.excludeSecretEnvFiles ?? true;
  let rootStat: Awaited<ReturnType<typeof lstat>>;
  try {
    rootStat = await lstat(hostRoot);
  } catch {
    return [];
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];

  const collected: StagedFile[] = [];
  const walk = async (currentHost: string, currentRemote: string): Promise<void> => {
    const entries = await readdir(currentHost, { withFileTypes: true });
    const sorted = entries.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of sorted) {
      if (excludes?.has(entry.name)) continue;
      if (excludeSecretEnvFiles && isSecretEnvFilename(entry.name)) continue;
      const nextHost = join(currentHost, entry.name);
      const nextRemote = posix.join(currentRemote, entry.name);
      const st = await lstat(nextHost);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        await walk(nextHost, nextRemote);
      } else if (st.isFile()) {
        const bytes = new Uint8Array(await readFile(nextHost));
        collected.push({ remotePath: nextRemote, bytes });
      }
    }
  };

  await walk(hostRoot, normalizedRemote);
  return collected;
}

/** Default top-level host directory names skipped when seeding a remote sandbox workspace. */
export const DEFAULT_WORKSPACE_STAGE_EXCLUDES: ReadonlySet<string> = new Set([".state", ".fastagent", "node_modules"]);
