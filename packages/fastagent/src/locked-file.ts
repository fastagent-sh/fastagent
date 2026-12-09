/**
 * Cross-process read-modify-write for fastagent's credentials files (`.fastagent/auth.json` and
 * `~/.fastagent/auth.json`). Serializes concurrent writers (such as OAuth token refresh across processes) and
 * atomically replaces the file so unlocked readers never observe a partial write.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { writeFileAtomic } from "./atomic-write.ts";
import { SECRET_FILE_MODE } from "./paths.ts";

type ProperLockfile = typeof import("proper-lockfile");
let cachedLockfile: Promise<ProperLockfile> | undefined;
const loadLockfile = (): Promise<ProperLockfile> =>
  (cachedLockfile ??= import("proper-lockfile")
    .then((mod) => mod.default)
    .catch((error: unknown) => {
      cachedLockfile = undefined;
      throw error;
    }));

const WRITE_OPTIONS = { encoding: "utf8", mode: SECRET_FILE_MODE } as const;

export interface LockResult<T> {
  result: T;
  /** New file content to persist under the lock; undefined = no write. */
  next?: string;
}

/**
 * The file a write must land IN, which is not always the path it is addressed BY. pi writes these files in place,
 * so it follows a symlink to the target; an atomic rename would replace the link with a regular file instead, and
 * from then on the two tools would be editing different files — the same split the shared lock exists to prevent,
 * arriving one write later. A dangling link (a dotfile manager that has not checked the target out yet) still names
 * where the content belongs, so it is followed too rather than overwritten.
 */
function writeTarget(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const link = lstatSync(path, { throwIfNoEntry: false });
  // Follow one dangling symlink hop so dotfile-managed symlinks are not overwritten with a regular file.
  return link?.isSymbolicLink() ? resolve(dirname(path), readlinkSync(path)) : path;
}

/** Serialized read-modify-write. `replace` commits immediately under the lock; those writes survive a later failure. */
export async function withLockedFile<T>(
  path: string,
  fn: (current: string | undefined, replace: (next: string) => void) => Promise<LockResult<T>>,
  /**
   * `mode`: the replaced file's permissions; default {@link SECRET_FILE_MODE}, for credential files.
   * `create: false` locks a file that may not exist without creating it (the lock is `<file>.lock` either way), for a
   * lock that guards more than the file it is named after.
   */
  options: { signal?: AbortSignal; mode?: number; create?: boolean } = {},
): Promise<T> {
  mkdirSync(dirname(path), { recursive: true });
  if (options.create !== false && !existsSync(path)) {
    try {
      // `wx` makes this an exclusive CREATE, which is the one case `writeFileSync` honours `mode` in — so no chmod
      // after it (unlike writeFileAtomic, whose temp may already exist from a crashed writer).
      writeFileSync(path, "{}", { ...WRITE_OPTIONS, flag: "wx" });
    } catch (error) {
      // EEXIST: the path IS taken, by something `existsSync` does not see through — either another process created
      // the file just now (its content must not be clobbered) or the path is a dangling symlink. Both are left
      // alone: the write below resolves where they belong.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }

  let compromised: Error | undefined;
  const throwIfCompromised = () => {
    if (compromised) throw compromised;
  };

  const lockfile = await loadLockfile();
  const release = await lockfile.lock(path, {
    // Lock by logical path so symlinked dotfile targets share one lock file consistently across fastagent processes.
    realpath: false,
    retries: { retries: 10, factor: 2, minTimeout: 100, maxTimeout: 10_000, randomize: true },
    stale: 30_000,
    onCompromised: (error) => {
      compromised = error;
    },
  });
  let result: T;
  try {
    throwIfCompromised();
    const current = existsSync(path) ? readFileSync(path, "utf8") : undefined;
    const replace = (next: string) => {
      throwIfCompromised();
      options.signal?.throwIfAborted();
      writeFileAtomic(writeTarget(path), next, options.mode ?? SECRET_FILE_MODE);
    };
    const out = await fn(current, replace);
    throwIfCompromised();
    // The last moment a caller that gave up can keep its change off disk: waiting for the lock may have outlasted it
    // (another process held the lock through the caller's timeout or cancel).
    options.signal?.throwIfAborted();
    // Rename, not an in-place rewrite: it is what lets `read` stay unlocked, and it is the only spelling that applies
    // the mode before the content is reachable.
    if (out.next !== undefined) {
      replace(out.next);
    }
    throwIfCompromised();
    result = out.result;
  } catch (error) {
    // The primary failure stays the signal; unlock noise must not mask it.
    try {
      await release();
    } catch {
      // Secondary: a compromised or stale-reclaimed lock often cannot release cleanly.
    }
    throw error;
  }
  // Success path: a failed release is a real cleanup failure (the leftover `<file>.lock` stalls the next writer for
  // the staleness window with zero diagnostics), so it surfaces instead of resolving a silently degraded operation.
  try {
    await release();
  } catch (releaseError) {
    if (compromised === undefined) throw releaseError;
  }
  throwIfCompromised();
  return result;
}
