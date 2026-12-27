/**
 * The PostgreSQL double against a real server, `FASTAGENT_TEST_POSTGRES_URL` (CI runs one; locally, any server you may
 * make databases on): pi-durable's storage contract holds on the server too, and the server answers what the unit
 * tests rely on as the double does. What only a server of many backends can show is tested here alone: two instances
 * making the tables of a new database at once.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Storage, StorageWrite } from "@earendil-works/pi-durable";
import { registerStorageConformance } from "@earendil-works/pi-durable/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SessionId } from "@fastagent-sh/client/agent-api";
import { openPostgresDshStore } from "../../../packages/harness-dsh/src/postgres-store.ts";
import { postgresInterruptStore, emptySessionState } from "../../../packages/fastagent/src/interrupts/store.ts";
import { openPgDatabase } from "../../../packages/fastagent/src/postgres.ts";
import { migrate } from "../../../packages/fastagent/src/harnesses/pi-durable/postgres/schema.ts";
import {
  PostgresStorage,
  openPostgresStorage,
} from "../../../packages/fastagent/src/harnesses/pi-durable/postgres/storage.ts";
import { type ServedPostgres, freshInstance, servedPostgres } from "../../doubles/postgres-double.ts";

const SERVER = process.env.FASTAGENT_TEST_POSTGRES_URL;

it("has a server to compare with in CI", () => {
  if (process.env.CI !== undefined) expect(SERVER, "set FASTAGENT_TEST_POSTGRES_URL").toBeDefined();
});

/** A new database on the server, dropped after the file: each run starts from no tables. */
async function freshDatabase(server: string): Promise<{ url: string; drop(): Promise<void> }> {
  const name = `fastagent_${crypto.randomUUID().replaceAll("-", "")}`;
  const admin = openPgDatabase(server);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.close();
  const url = new URL(server);
  url.pathname = `/${name}`;
  return {
    url: url.toString(),
    drop: async () => {
      const admin = openPgDatabase(server);
      await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await admin.close();
    },
  };
}

async function newConversation(storage: Storage): Promise<number> {
  const id = await storage.mintId();
  const write = { type: "conversation", value: { id } } as unknown as StorageWrite;
  await storage.commit([[write]], () => {}, BACKGROUND_CONTEXT);
  return id;
}

/** What one process sees of another that holds, then stalls past, the instance's lease. */
async function leaseOutcomes(url: string) {
  const instance = freshInstance();
  const open = async (waitMs: number) => {
    const db = openPgDatabase(url);
    await migrate(db);
    return PostgresStorage.open(db, instance, { lease: { leaseMs: 60_000, waitMs }, holders: "the other" }).catch(
      async (error: unknown) => {
        await db.close();
        throw error;
      },
    );
  };
  const settle = (promise: Promise<unknown>) =>
    promise.then(
      () => "ok",
      (error: Error) => error.message.replace(instance, "<instance>").replace(/until \S+:/, "until <time>:"),
    );
  const first = await open(0);
  await newConversation(first);
  const refused = await settle(open(0));
  const db = openPgDatabase(url);
  await db.query("UPDATE durable_leases SET lease_until = now() - interval '1 second' WHERE instance = $1", [instance]);
  await db.close();
  const successor = await open(0);
  const fenced = await settle(newConversation(first));
  const successorWrites = await settle(newConversation(successor));
  await successor.close(BACKGROUND_CONTEXT);
  await first.close(BACKGROUND_CONTEXT);
  return { refused, fenced, successorWrites };
}

describe.runIf(SERVER !== undefined)("PostgreSQL, the double against a real server", () => {
  let database: Awaited<ReturnType<typeof freshDatabase>>;
  let double: ServedPostgres;
  beforeAll(async () => {
    database = await freshDatabase(SERVER as string);
    double = await servedPostgres();
  });
  afterAll(async () => {
    await double?.close();
    await database?.drop();
  });

  it("refuses unmarked and incompatible DSH stores without initializing them", async () => {
    const fresh = await freshDatabase(SERVER as string);
    const db = openPgDatabase(fresh.url);
    try {
      await db.query("CREATE TABLE dsh_sessions (id text)");
      await expect(openPostgresDshStore(db, "test")).rejects.toThrow(/Missing schema version/);
      await db.query("CREATE TABLE dsh_schema (version integer PRIMARY KEY)");
      await db.query("INSERT INTO dsh_schema VALUES (2)");
      await expect(openPostgresDshStore(db, "test")).rejects.toThrow(/Incompatible DSH storage/);
      expect(await db.query("SELECT version, to_regclass('dsh_events') AS events FROM dsh_schema")).toEqual([
        { version: 2, events: null },
      ]);
    } finally {
      await db.close();
      await fresh.drop();
    }
  });

  it("keeps the same Pi owner across overlapping native commits and interrupt writes", async () => {
    const instance = freshInstance();
    const storage = await openPostgresStorage(database.url, instance);
    const sidecar = postgresInterruptStore({ url: database.url }, instance, storage.workWriter);
    const id = SessionId.make("overlap");
    try {
      await sidecar.put(emptySessionState(id));
      for (const index of [1, 2, 3, 4]) {
        const value = { ...emptySessionState(id), hiddenEntryIds: [String(index)] };
        const [conversation] = await Promise.all([newConversation(storage), sidecar.put(value)]);
        expect(await sidecar.get(id)).toEqual(value);
        expect(conversation).toBeGreaterThan(0);
      }
    } finally {
      await sidecar.close();
      await storage.close(BACKGROUND_CONTEXT);
    }
  });

  it.each(["dsh", "durable"])("orders interrupt writes with %s takeover in the mutation transaction", async (name) => {
    const instance = freshInstance();
    const { url } = database;
    const control = openPgDatabase(url);
    const open = async () => {
      if (name === "durable") {
        const store = await openPostgresStorage(url, instance);
        return { writer: store.workWriter, close: () => store.close(BACKGROUND_CONTEXT) };
      }
      const store = await openPostgresDshStore(control, instance);
      return { writer: store.workWriter, close: () => store.close() };
    };
    const first = await open();
    const old = postgresInterruptStore({ url }, instance, first.writer);
    const id = SessionId.make("session");
    const initial = emptySessionState(id);
    const late = { ...initial, hiddenEntryIds: ["old"] };
    try {
      await old.put(initial);
      let pending: Promise<void> | undefined;
      await control.transaction(async (tx) => {
        const [lock] = await tx.query<{ pid: number }>(
          "SELECT pg_backend_pid() AS pid FROM fastagent_interrupts WHERE instance=$1 FOR UPDATE",
          [instance],
        );
        if (!lock) throw new Error("Missing interrupt row");
        pending = old.put(late);
        await vi.waitFor(async () => {
          const blockers = await control.query("SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))", [
            lock.pid,
          ]);
          expect(blockers.length).toBeGreaterThan(0);
        });
        // The mutation is still waiting on its data row. Takeover must be excluded until it commits.
        await expect(
          control.query(`SELECT instance FROM ${name}_metadata WHERE instance=$1 FOR UPDATE NOWAIT`, [instance]),
        ).rejects.toMatchObject({ code: "55P03" });
      });
      await pending;
      await control.query(`UPDATE ${name}_leases SET lease_until=now()-interval '1 second' WHERE instance=$1`, [
        instance,
      ]);
      const next = await open();
      const current = postgresInterruptStore({ url }, instance, next.writer);
      try {
        expect(await current.get(id)).toEqual(late);
        await current.put(initial);
        await expect(old.put(late)).rejects.toThrow(/taken over/);
        await expect(old.delete(id)).rejects.toThrow(/taken over/);
        const fresh = postgresInterruptStore({ url }, instance, next.writer);
        try {
          expect(await fresh.get(id)).toEqual(initial);
        } finally {
          await fresh.close();
        }
      } finally {
        await current.close();
        await next.close();
      }
    } finally {
      await old.close();
      await first.close();
      await control.close();
    }
  });

  registerStorageConformance({ describe, expect, it }, "pi-durable's storage contract, on the server", async (use) => {
    const storage = await openPostgresStorage(database.url, freshInstance());
    try {
      await use(storage);
    } finally {
      await storage.close(BACKGROUND_CONTEXT);
    }
  });

  it("signs each new connection in with the password it is given when the URL has none", async () => {
    const url = new URL(database.url);
    const password = decodeURIComponent(url.password);
    url.password = "";
    let made = 0;
    const storage = await openPostgresStorage(url.toString(), freshInstance(), {
      password: async () => {
        made++;
        return password;
      },
    });
    expect(made).toBeGreaterThan(0);
    await storage.close(BACKGROUND_CONTEXT);
  });

  it("holds and hands over an instance's lease as the double does", async () => {
    const real = await leaseOutcomes(database.url);
    expect(real).toEqual({
      refused:
        'the instance "<instance>" is held by another process until <time>: the other is running. Stop that one first',
      fenced: 'the instance "<instance>" was taken over by another process',
      successorWrites: "ok",
    });
    expect(await leaseOutcomes(double.url)).toEqual(real);
  });

  it("handles concurrent parameterized queries alongside an open transaction without protocol desync", async () => {
    const runConcurrent = async (url: string) => {
      const db = openPgDatabase(url);
      try {
        const tx = db.transaction(async (client) => {
          const [a] = await client.query<{ v: number }>("SELECT $1::int + $2::int AS v", [10, 20]);
          const [b] = await client.query<{ v: string }>("SELECT $1::text AS v", ["in-tx"]);
          return [a?.v, b?.v] as const;
        });
        const reads = Promise.all(
          Array.from({ length: 12 }, (_, i) =>
            db.query<{ v: number }>("SELECT $1::int AS v", [i]).then((rows) => rows[0]?.v),
          ),
        );
        return { tx: await tx, reads: await reads };
      } finally {
        await db.close();
      }
    };
    const real = await runConcurrent(database.url);
    expect(await runConcurrent(double.url)).toEqual(real);
  });

  it("makes the tables of a new database once when two instances open it together", async () => {
    const fresh = await freshDatabase(SERVER as string);
    try {
      const opened = await Promise.all(
        Array.from({ length: 4 }, () => openPostgresStorage(fresh.url, freshInstance())),
      );
      await Promise.all(opened.map((storage) => storage.close(BACKGROUND_CONTEXT)));
    } finally {
      await fresh.drop();
    }
  });
});
