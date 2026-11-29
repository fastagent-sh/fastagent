/**
 * Lazy `node:sqlite` boundary and shared single-writer `EXCLUSIVE` WAL opener.
 * Keeps PostgreSQL-only deployments free of top-level `node:sqlite` imports while ensuring every local SQLite
 * harness store acquires an OS-level exclusive file lock and reports uniform holder refusals.
 */
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import type { DatabaseSync, DatabaseSyncOptions } from "node:sqlite";

const SQLITE_BUSY = 5;
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;

const requireSqlite = createRequire(import.meta.url);
let CachedDatabaseSync: typeof DatabaseSync | undefined;

export function openDatabaseSync(path: string, options?: DatabaseSyncOptions): DatabaseSync {
  CachedDatabaseSync ??= (requireSqlite("node:sqlite") as typeof import("node:sqlite")).DatabaseSync;
  return options === undefined ? new CachedDatabaseSync(path) : new CachedDatabaseSync(path, options);
}

export function isSqliteBusyError(error: unknown): boolean {
  if ((error as { errcode?: unknown } | null)?.errcode === SQLITE_BUSY) return true;
  const msg = error instanceof Error ? error.message : String(error);
  return msg.includes("database is locked");
}

export function formatSqliteHeldError(filePath: string, holders: string | undefined, cause: unknown): Error {
  const who = holders === undefined ? "" : `: ${holders} is running`;
  return new Error(`the storage ${filePath} is held by another process${who}. Stop that one first`, { cause });
}

export interface ExclusiveSqliteOptions {
  readonly busyTimeoutMs?: number;
  readonly synchronous?: "NORMAL" | "FULL";
  readonly holders?: string;
  /** Optional schema + lock-claiming SQL executed immediately so the OS exclusive lock is held before returning. */
  readonly bootstrapSql?: string;
}

/**
 * Open a `DatabaseSync` handle in `EXCLUSIVE` WAL mode (for non-`:memory:` paths), running `bootstrapSql`
 * inside the lock boundary and translating `SQLITE_BUSY` into an actionable single-writer refusal.
 */
export function openExclusiveSqliteDatabase(filePath: string, options: ExclusiveSqliteOptions = {}): DatabaseSync {
  if (filePath !== ":memory:") {
    mkdirSync(dirname(filePath), { recursive: true });
  }
  const busyTimeoutMs = Math.max(0, Math.trunc(options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS));
  const synchronous = options.synchronous ?? "FULL";
  const db = openDatabaseSync(filePath, { timeout: busyTimeoutMs });
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    if (filePath !== ":memory:") {
      db.exec("PRAGMA locking_mode = EXCLUSIVE;");
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec(`PRAGMA synchronous = ${synchronous};`);
    }
    if (options.bootstrapSql !== undefined) {
      db.exec(options.bootstrapSql);
    }
    return db;
  } catch (error) {
    try {
      if (db.isOpen) db.close();
    } catch {
      // Preserve primary open/lock failure.
    }
    if (isSqliteBusyError(error)) {
      throw formatSqliteHeldError(filePath, options.holders, error);
    }
    throw error;
  }
}
