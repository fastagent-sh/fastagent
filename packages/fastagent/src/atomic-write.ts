/** One spelling of "a reader sees the whole file or none of it", for every state writer. */
import {
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

const UNSUPPORTED_DIR_FSYNC_CODES: ReadonlySet<string> = new Set(["EINVAL", "EBADF", "EISDIR", "ENOTSUP", "EPERM"]);

/** Flush a directory's entries to disk so a rename survives power loss (no-op where the OS/FS cannot fsync dirs). */
function flushDirSync(dir: string): void {
  if (process.platform === "win32") return;
  let fd: number | undefined;
  try {
    fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
    fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== undefined && UNSUPPORTED_DIR_FSYNC_CODES.has(code)) return;
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Write a file so a reader sees the whole thing or nothing: same-directory temp, fsync file, rename, fsync parent dir.
 *
 * The temp name is FIXED (`<path>.tmp`), which rests on one process writing one state root: a deployment runs one
 * container, `dev`'s supervisor respawns its worker only after the old one has exited, and these writes are
 * synchronous.
 *
 * `mode` is applied to the temp first, so the content is never briefly world-readable, and the `chmod` is not
 * redundant with it: `openSync` honours `mode` only when it CREATES the file, so a temp left behind by a crashed
 * writer would keep its old, possibly looser permissions.
 */
export function writeFileAtomic(path: string, data: string | Buffer, mode?: number): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = `${path}.tmp`;
  try {
    const fd = openSync(tmp, "w", mode);
    try {
      if (mode !== undefined) fchmodSync(fd, mode);
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
    flushDirSync(dir);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // `force` only forgives ENOENT: if the temp is a directory, rmSync throws its own error and would replace the
      // write failure that actually explains what went wrong.
    }
    throw error;
  }
}
