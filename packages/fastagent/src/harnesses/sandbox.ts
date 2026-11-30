/**
 * Cross-harness workspace path confinement and sandbox posture validation.
 * Prevents `..` traversal, symlink escapes, and dangling symlinks outside `workdir`.
 */
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";

function safeRealpath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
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
    throw new Error(`Sandbox workdir must be an absolute path, got ${JSON.stringify(workdir)}`);
  }
  if (!targetPath || typeof targetPath !== "string" || targetPath.includes("\0")) {
    throw new Error("Path must be a non-empty string without NUL bytes");
  }
  const canonicalRoot = safeRealpath(workdir);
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
        throw new Error(`Refusing dangling symlink: ${targetPath}`);
      }
      if (!isInsideRoot(canonicalRoot, resolvedLink)) {
        throw new Error(`Path escapes workspace: ${targetPath}`);
      }
      return resolvedLink;
    }
    const resolved = realpathSync(entryPath);
    if (!isInsideRoot(canonicalRoot, resolved)) {
      throw new Error(`Path escapes workspace: ${targetPath}`);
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
      throw new Error(`Path escapes workspace: ${targetPath}`);
    }
    trailingSegments.unshift(relative(parent, current));
    current = parent;
    const resolvedAncestor = resolveExisting(current);
    if (resolvedAncestor !== undefined) {
      const finalPath = resolve(resolvedAncestor, ...trailingSegments);
      if (!isInsideRoot(canonicalRoot, finalPath)) {
        throw new Error(`Path escapes workspace: ${targetPath}`);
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
      throw new Error(`Extra readable root must be an absolute path, got ${JSON.stringify(extraRoot)}`);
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
