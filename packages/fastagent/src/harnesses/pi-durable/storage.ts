/**
 * Single-process SQLite storage for `pi-durable`: opens `agent.sqlite` via the shared `EXCLUSIVE` WAL opener
 * so no second process can concurrently resume and execute the same durable tasks.
 */
import type { Storage } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { formatSqliteHeldError, isSqliteBusyError, openExclusiveSqliteDatabase } from "../../storage/sqlite.ts";

const BUSY_TIMEOUT_MS = 5_000;

export async function openLockedStorage(
  path: string,
  holders?: string,
  busyTimeoutMs = BUSY_TIMEOUT_MS,
): Promise<Storage> {
  const database = openExclusiveSqliteDatabase(path, {
    busyTimeoutMs,
    synchronous: "NORMAL",
    ...(holders === undefined ? {} : { holders }),
  });
  const adapter = new NodeSqliteDatabase(database);
  try {
    return await SqliteStorage.open(adapter);
  } catch (error) {
    if (database.isOpen) database.close();
    if (isSqliteBusyError(error)) throw formatSqliteHeldError(path, holders, error);
    throw error;
  }
}
