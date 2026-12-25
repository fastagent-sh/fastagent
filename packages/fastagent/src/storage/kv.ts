/**
 * Unified lazy-open key-value store (`Memory | SQLite | PostgreSQL`) shared by harness-neutral serving
 * stores (`durable-credentials.ts`, `interrupts/store.ts`). Preserves exact per-feature table and column names
 * while keeping reads/lists/deletes DDL-free on untouched SQLite files and PostgreSQL databases.
 */
import { existsSync } from "node:fs";
import type { FencedPgWriter } from "./postgres-kit.ts";
import type { PostgresDatabase } from "../postgres.ts";
import { type SqliteStoreHandle, openPostgresStore, openSqliteStore } from "./instance-store.ts";

const SAFE_SQL_IDENT = /^[a-z_][a-z0-9_]*$/;

function assertSqlIdent(value: string, what: string): void {
  if (!SAFE_SQL_IDENT.test(value)) {
    throw new Error(`Invalid SQL ${what}: ${JSON.stringify(value)}`);
  }
}

function escapeLikePrefix(prefix: string): string {
  return `${prefix.replace(/[\\%_]/g, "\\$&")}%`;
}

interface ScopedKvRow {
  readonly key: string;
  readonly value: string;
}

export interface ScopedKvStore {
  get(key: string): Promise<string | undefined>;
  put(key: string, value: string): Promise<void>;
  del(key: string): Promise<void>;
  list(prefix?: string): Promise<ScopedKvRow[]>;
  close(): Promise<void>;
}

export interface KvTableSpec {
  readonly table: string;
  readonly keyColumn: string;
  readonly valueColumn: string;
  readonly label: string;
}

export function openMemoryKvStore(): ScopedKvStore {
  const entries = new Map<string, string>();
  return {
    async get(key) {
      return entries.get(key);
    },
    async put(key, value) {
      entries.set(key, value);
    },
    async del(key) {
      entries.delete(key);
    },
    async list(prefix = "") {
      const out: ScopedKvRow[] = [];
      for (const [key, value] of entries) {
        if (prefix === "" || key.startsWith(prefix)) out.push({ key, value });
      }
      return out.toSorted((a, b) => a.key.localeCompare(b.key));
    },
    async close() {},
  };
}

export function openSqliteKvStore(
  filePath: string,
  spec: KvTableSpec & {
    readonly journalMode: "WAL" | "DELETE";
    readonly mode?: number;
    readonly closedError?: () => Error;
  },
): ScopedKvStore {
  assertSqlIdent(spec.table, "table");
  assertSqlIdent(spec.keyColumn, "keyColumn");
  assertSqlIdent(spec.valueColumn, "valueColumn");

  const schema = `
CREATE TABLE IF NOT EXISTS ${spec.table} (
  ${spec.keyColumn}   TEXT PRIMARY KEY,
  ${spec.valueColumn} TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

  interface OpenedKv {
    readonly store: SqliteStoreHandle;
    readonly selectStmt: ReturnType<SqliteStoreHandle["db"]["prepare"]>;
    readonly upsertStmt: ReturnType<SqliteStoreHandle["db"]["prepare"]>;
    readonly deleteStmt: ReturnType<SqliteStoreHandle["db"]["prepare"]>;
    readonly listAllStmt: ReturnType<SqliteStoreHandle["db"]["prepare"]>;
    readonly listPrefixStmt: ReturnType<SqliteStoreHandle["db"]["prepare"]>;
  }

  let opened: OpenedKv | undefined;
  let closed = false;
  const closedFailure = () => spec.closedError?.() ?? new Error(`${spec.label} is closed`);

  const openOrCreate = (): OpenedKv => {
    if (closed) throw closedFailure();
    if (opened !== undefined) return opened;
    const store = openSqliteStore(filePath, schema, {
      journalMode: spec.journalMode,
      ...(spec.mode === undefined ? {} : { mode: spec.mode }),
    });
    opened = {
      store,
      selectStmt: store.db.prepare(`SELECT ${spec.valueColumn} AS val FROM ${spec.table} WHERE ${spec.keyColumn} = ?`),
      upsertStmt: store.db.prepare(
        `INSERT INTO ${spec.table} (${spec.keyColumn}, ${spec.valueColumn}, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(${spec.keyColumn}) DO UPDATE SET ${spec.valueColumn} = excluded.${spec.valueColumn}, updated_at = excluded.updated_at`,
      ),
      deleteStmt: store.db.prepare(`DELETE FROM ${spec.table} WHERE ${spec.keyColumn} = ?`),
      listAllStmt: store.db.prepare(
        `SELECT ${spec.keyColumn} AS k, ${spec.valueColumn} AS val FROM ${spec.table} ORDER BY ${spec.keyColumn} ASC`,
      ),
      listPrefixStmt: store.db.prepare(
        `SELECT ${spec.keyColumn} AS k, ${spec.valueColumn} AS val FROM ${spec.table} WHERE ${spec.keyColumn} LIKE ? ESCAPE '\\' ORDER BY ${spec.keyColumn} ASC`,
      ),
    };
    return opened;
  };

  const openIfPresent = (): OpenedKv | undefined => {
    if (closed) throw closedFailure();
    if (opened !== undefined) return opened;
    return existsSync(filePath) ? openOrCreate() : undefined;
  };

  // Fail fast when an existing SQLite file is unreadable/corrupt without creating one on disk eagerly.
  if (existsSync(filePath)) openOrCreate();

  return {
    async get(key) {
      const db = openIfPresent();
      if (db === undefined) return undefined;
      const row = db.selectStmt.get(key) as { val?: string } | undefined;
      return row?.val;
    },
    async put(key, value) {
      openOrCreate().upsertStmt.run(key, value, Date.now());
    },
    async del(key) {
      openIfPresent()?.deleteStmt.run(key);
    },
    async list(prefix = "") {
      const db = openIfPresent();
      if (db === undefined) return [];
      const rows = (prefix === "" ? db.listAllStmt.all() : db.listPrefixStmt.all(escapeLikePrefix(prefix))) as Array<{
        k: string;
        val: string;
      }>;
      return rows.map((r) => ({ key: r.k, value: r.val }));
    },
    async close() {
      if (closed) return;
      closed = true;
      const current = opened;
      opened = undefined;
      if (current !== undefined) await current.store.close();
    },
  };
}

export function openPostgresKvStore(
  database: PostgresDatabase,
  instance: string,
  spec: KvTableSpec,
  writer?: FencedPgWriter,
): ScopedKvStore {
  if (!instance || instance.trim() === "") {
    throw new Error(`${spec.label} requires a non-empty instance name`);
  }
  assertSqlIdent(spec.table, "table");
  assertSqlIdent(spec.keyColumn, "keyColumn");
  assertSqlIdent(spec.valueColumn, "valueColumn");

  const schema = `
CREATE TABLE IF NOT EXISTS ${spec.table} (
  instance   TEXT NOT NULL,
  ${spec.keyColumn}   TEXT NOT NULL,
  ${spec.valueColumn} TEXT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (instance, ${spec.keyColumn})
);
`;

  const store = openPostgresStore(database, schema, spec.label, writer);
  const selectSql = `SELECT ${spec.valueColumn} AS val FROM ${spec.table} WHERE instance = $1 AND ${spec.keyColumn} = $2`;
  const upsertSql = `INSERT INTO ${spec.table} (instance, ${spec.keyColumn}, ${spec.valueColumn}, updated_at)
    VALUES ($1, $2, $3, $4)
    ON CONFLICT (instance, ${spec.keyColumn}) DO UPDATE SET ${spec.valueColumn} = EXCLUDED.${spec.valueColumn}, updated_at = EXCLUDED.updated_at`;
  const deleteSql = `DELETE FROM ${spec.table} WHERE instance = $1 AND ${spec.keyColumn} = $2`;
  const listAllSql = `SELECT ${spec.keyColumn} AS k, ${spec.valueColumn} AS val FROM ${spec.table} WHERE instance = $1 ORDER BY ${spec.keyColumn} ASC`;
  const listPrefixSql = `SELECT ${spec.keyColumn} AS k, ${spec.valueColumn} AS val FROM ${spec.table} WHERE instance = $1 AND ${spec.keyColumn} LIKE $2 ESCAPE '\\' ORDER BY ${spec.keyColumn} ASC`;

  return {
    async get(key) {
      const rows = await store.queryIfExists<{ val: string }>(selectSql, [instance, key]);
      return rows?.[0]?.val;
    },
    async put(key, value) {
      await store.write(upsertSql, [instance, key, value, Date.now()]);
    },
    async del(key) {
      await store.deleteIfExists(deleteSql, [instance, key]);
    },
    async list(prefix = "") {
      const rows =
        prefix === ""
          ? await store.queryIfExists<{ k: string; val: string }>(listAllSql, [instance])
          : await store.queryIfExists<{ k: string; val: string }>(listPrefixSql, [instance, escapeLikePrefix(prefix)]);
      return (rows ?? []).map((r) => ({ key: r.k, value: r.val }));
    },
    close: () => store.close(),
  };
}
