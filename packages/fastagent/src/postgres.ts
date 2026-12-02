/**
 * The PostgreSQL connection an instance's storage runs on: a node-postgres pool. A read is retried while the database
 * cannot be reached, as a restart or a failover of a managed database leaves it for a moment; a transaction is retried
 * only while it cannot get a connection, since a statement it sent may have taken effect.
 */
import type pg from "pg";
import { log } from "./log.ts";

export interface PgExecutor {
  query<T extends object = Record<string, unknown>>(text: string, params?: readonly unknown[]): Promise<T[]>;
}

export interface PgDatabase extends PgExecutor {
  /** `work` in one transaction at REPEATABLE READ: one snapshot for its reads, committed when it resolves. */
  transaction<T>(work: (tx: PgExecutor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const INT8 = 20;
const CONNECT_TIMEOUT_MS = 10_000;
const ATTEMPTS = 4;

const PASSING_SOCKET = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
  "EPIPE",
]);
const PASSING_SQLSTATE = /^(08|53|57P0[1-3]$|40001$|40P01$)/;

/** Whether `error` (or its `cause` chain) is a transient PostgreSQL failure safe to treat as unavailable. */
export function isTransientPgError(error: unknown): boolean {
  for (let at: unknown = error; at instanceof Error; at = at.cause) {
    const code = (at as { code?: unknown }).code;
    if (typeof code === "string" && (PASSING_SOCKET.has(code) || PASSING_SQLSTATE.test(code))) return true;
    if (/Connection terminated|timeout exceeded when trying to connect/.test(at.message)) return true;
  }
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && (PASSING_SOCKET.has(code) || PASSING_SQLSTATE.test(code));
}

/** An error that means the database was not reached: nothing the attempt sent took effect, or nothing was sent. */
function unreachable(error: unknown): boolean {
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string") {
    if (["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE"].includes(code)) return true;
    // connection_exception, admin_shutdown, crash_shutdown, cannot_connect_now
    if (code.startsWith("08") || code === "57P01" || code === "57P02" || code === "57P03") return true;
  }
  return error instanceof Error && /Connection terminated|timeout exceeded when trying to connect/.test(error.message);
}

async function retrying<T>(attempt: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await attempt();
    } catch (error) {
      if (tries >= ATTEMPTS || !unreachable(error)) throw error;
      log.warn(`[fastagent] the database is unreachable (${String(error)}); retrying`);
      await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** (tries - 1)));
    }
  }
}

export interface PostgresPoolOptions {
  /** Maximum number of clients in the underlying PostgreSQL pool (node-postgres default: 10). */
  max?: number;
  /** Milliseconds an idle client stays open before being closed (node-postgres default: 10,000). */
  idleTimeoutMillis?: number;
}

/** Extract an actionable message from a PostgreSQL error, including Node `AggregateError` with empty `.message`. */
export function formatPgErrorMessage(error: unknown): string {
  if (error instanceof AggregateError && error.message === "" && error.errors.length > 0) {
    const parts = [
      ...new Set(
        error.errors
          .map((item) => (item instanceof Error ? item.message : String(item)).trim())
          .filter((text) => text !== ""),
      ),
    ];
    if (parts.length > 0) return parts.join("; ");
  }
  if (error instanceof Error && error.message !== "") return error.message;
  return String(error);
}

/**
 * A pool on `connectionString` (`postgres://user:password@host:port/database?sslmode=require`); `password`, when given,
 * makes the password of each new connection (for short-lived IAM / workload-identity tokens).
 */
export function openPgDatabase(
  connectionString: string,
  options: PostgresPoolOptions & { password?: () => Promise<string> } = {},
): PgDatabase {
  if (typeof connectionString !== "string" || connectionString.trim() === "") {
    throw new Error("PostgreSQL connection URL must be a non-empty string");
  }
  if (options.max !== undefined && (!Number.isInteger(options.max) || options.max <= 0)) {
    throw new Error(`Postgres pool max must be a positive integer, got ${String(options.max)}`);
  }
  if (
    options.idleTimeoutMillis !== undefined &&
    (!Number.isFinite(options.idleTimeoutMillis) || options.idleTimeoutMillis < 0)
  ) {
    throw new Error(
      `Postgres pool idleTimeoutMillis must be a non-negative number, got ${String(options.idleTimeoutMillis)}`,
    );
  }
  let poolPromise: Promise<pg.Pool> | undefined;
  let closed = false;
  const getPool = (): Promise<pg.Pool> => {
    if (closed) return Promise.reject(new Error("Postgres pool is closed"));
    if (poolPromise !== undefined) return poolPromise;
    poolPromise = (async () => {
      const [{ default: pgModule }, connStrMod] = await Promise.all([
        import("pg"),
        options.password === undefined ? Promise.resolve(undefined) : import("pg-connection-string"),
      ]);
      const connection =
        options.password === undefined
          ? { connectionString }
          : { ...(connStrMod?.parseIntoClientConfig(connectionString) as pg.PoolConfig), password: options.password };
      const pool = new pgModule.Pool({
        ...connection,
        ...(options.max === undefined ? {} : { max: options.max }),
        ...(options.idleTimeoutMillis === undefined ? {} : { idleTimeoutMillis: options.idleTimeoutMillis }),
        connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
        types: {
          getTypeParser: ((oid: number, format?: "text" | "binary") =>
            oid === INT8
              ? (value: string) => Number(value)
              : pgModule.types.getTypeParser(oid, format)) as typeof pgModule.types.getTypeParser,
        },
      });
      pool.on("error", (error) => log.warn(`[fastagent] a database connection failed: ${String(error)}`));
      return pool;
    })();
    return poolPromise;
  };
  return {
    query: (text, params) => retrying(async () => (await (await getPool()).query(text, params as unknown[])).rows),
    async transaction(work) {
      const client = await retrying(async () => (await getPool()).connect());
      let broken: Error | undefined;
      try {
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        const result = await work({
          query: async (text, params) => (await client.query(text, params as unknown[])).rows,
        });
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch((rollback: Error) => {
          broken = rollback;
        });
        throw error;
      } finally {
        client.release(broken);
      }
    },
    async close() {
      closed = true;
      if (poolPromise === undefined) return;
      const pool = await poolPromise.catch(() => undefined);
      if (pool !== undefined) await pool.end();
    },
  };
}

/** Where `connectionString` points, without its credentials: what a log line or a refusal may say. */
export function describeDatabase(connectionString: string): string {
  try {
    const url = new URL(connectionString);
    return `${url.host}${url.pathname === "/" ? "" : url.pathname}`;
  } catch {
    return "(an unparsable database URL)";
  }
}

/** Connection options beyond `url`. */
export interface PostgresOptions {
  /** Dynamic password / token provider invoked for each new connection. */
  password?: () => Promise<string>;
}

/** A PostgreSQL database an instance's storage lives in. */
export interface PostgresDatabase extends PostgresOptions {
  url: string;
}

const SHARED_DB = Symbol("fastagent.sharedPostgres");

export interface SharedPostgresHandle {
  readonly borrowed: PgDatabase;
  isClosed(): boolean;
  assertOpen(): void;
  ensureMigrated(key: string, run: (db: PgDatabase) => Promise<void>): Promise<void>;
  /** Register a cleanup listener invoked once when the shared pool begins closing. */
  onClose(listener: () => void): () => void;
}

/**
 * A shared PostgreSQL connection pool handle reusable across multiple `openAgent` instances in one process:
 * schema migration runs once (single-flight), and each `agent.close()` releases only that instance's lease without
 * closing the underlying pool. Call `close()` once on host shutdown.
 */
export interface SharedPostgresDatabase extends PostgresDatabase {
  close(): Promise<void>;
}

type SharedPostgresInternal = SharedPostgresDatabase & { readonly [SHARED_DB]: SharedPostgresHandle };

export function sharedHandleOf(database: PostgresDatabase): SharedPostgresHandle | undefined {
  return (database as Partial<SharedPostgresInternal>)[SHARED_DB];
}

export function isSharedPostgresDatabase(database: PostgresDatabase): database is SharedPostgresDatabase {
  return sharedHandleOf(database) !== undefined;
}

/** Borrow a shared `PgDatabase` pool or open a dedicated one for a caller-managed store. */
export function acquirePgDatabase(database: PostgresDatabase): { readonly db: PgDatabase; readonly owned: boolean } {
  const shared = sharedHandleOf(database);
  if (shared !== undefined) {
    shared.assertOpen();
    return { db: shared.borrowed, owned: false };
  }
  const db = openPgDatabase(database.url, database.password === undefined ? {} : { password: database.password });
  return { db, owned: true };
}

/**
 * Open a shared PostgreSQL connection pool for reuse across multiple `openAgent` instances in one process.
 */
export function openPostgresDatabase(
  database: PostgresDatabase,
  options: PostgresPoolOptions = {},
): SharedPostgresDatabase {
  if (
    typeof database !== "object" ||
    database === null ||
    typeof database.url !== "string" ||
    database.url.trim() === ""
  ) {
    const received =
      typeof database === "object" && database !== null
        ? typeof database.url === "string"
          ? "empty url"
          : `url: ${typeof database.url}`
        : typeof database;
    throw new Error(`openPostgresDatabase expects { url: string, password?: () => Promise<string> } (got ${received})`);
  }
  const { url, password } = database;
  const db = openPgDatabase(url, {
    ...options,
    ...(password === undefined ? {} : { password }),
  });
  let closed = false;
  let closing: Promise<void> | undefined;
  const migrations = new Map<string, Promise<void>>();
  const closeListeners = new Set<() => void>();

  const assertOpen = () => {
    if (closed) throw new Error(`the shared database ${describeDatabase(url)} is closed`);
  };
  const borrowed: PgDatabase = {
    query: (text, params) => db.query(text, params),
    transaction: (work) => db.transaction(work),
    close: async () => {},
  };
  const handle: SharedPostgresHandle = {
    borrowed,
    isClosed: () => closed,
    assertOpen,
    ensureMigrated(key, run) {
      assertOpen();
      let pending = migrations.get(key);
      if (pending === undefined) {
        pending = run(borrowed).catch((error) => {
          migrations.delete(key);
          throw error;
        });
        migrations.set(key, pending);
      }
      return pending;
    },
    onClose(listener) {
      if (closed) {
        listener();
        return () => {};
      }
      closeListeners.add(listener);
      return () => {
        closeListeners.delete(listener);
      };
    },
  };

  const shared: SharedPostgresInternal = {
    [SHARED_DB]: handle,
    url,
    ...(password === undefined ? {} : { password }),
    close() {
      if (!closed) {
        closed = true;
        for (const listener of [...closeListeners]) {
          closeListeners.delete(listener);
          listener();
        }
      }
      closing ??= db.close();
      return closing;
    },
  };
  return shared;
}
