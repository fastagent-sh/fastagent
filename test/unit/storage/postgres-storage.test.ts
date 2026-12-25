import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { Storage, StorageWrite } from "@earendil-works/pi-durable";
import { registerStorageConformance } from "@earendil-works/pi-durable/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DEFINITION_FORMAT, defineDefinition } from "../../../packages/fastagent/src/definition/definition.ts";
import { openAgent } from "../../../packages/fastagent/src/harnesses/local-agent.ts";
import { defineTool } from "../../../packages/fastagent/src/harnesses/tool.ts";
import {
  type PgDatabase,
  openPgDatabase,
  openPostgresDatabase,
  sharedHandleOf,
} from "../../../packages/fastagent/src/postgres.ts";
import {
  acquirePgInstanceLease,
  isPgConflict,
  migratePgSchema,
} from "../../../packages/fastagent/src/storage/postgres-kit.ts";
import { migrate } from "../../../packages/fastagent/src/harnesses/pi-durable/postgres/schema.ts";
import {
  InstanceHeld,
  PostgresStorage,
  openPostgresStorage,
} from "../../../packages/fastagent/src/harnesses/pi-durable/postgres/storage.ts";
import { fauxAgent } from "../../doubles/cli-run.ts";
import { type ServedPostgres, freshInstance, servedPostgres } from "../../doubles/postgres-double.ts";
import { openSource } from "../../harnesses/open-source.ts";

let postgres: ServedPostgres;
beforeAll(async () => {
  postgres = await servedPostgres();
});
afterAll(() => postgres.close());

registerStorageConformance({ describe, expect, it }, "pi-durable's storage contract, on PostgreSQL", async (use) => {
  const storage = await openPostgresStorage(postgres.url, freshInstance());
  try {
    await use(storage);
  } finally {
    await storage.close(BACKGROUND_CONTEXT);
  }
});

/** Commit a new conversation: what a Session's first write is. */
async function newConversation(storage: Storage): Promise<number> {
  const id = await storage.mintId();
  const write = { type: "conversation", value: { id } } as unknown as StorageWrite;
  const { stored } = await storage.commit([[write]], () => {}, BACKGROUND_CONTEXT);
  expect(stored).toBe(1);
  return id;
}

/** The instance opened with a lease of its own, as a test can stall it. */
async function leased(instance: string, lease: { leaseMs: number; waitMs: number }, holders?: string, agent?: string) {
  const db = openPgDatabase(postgres.url);
  await migrate(db);
  const named = { ...(holders === undefined ? {} : { holders }), ...(agent === undefined ? {} : { agent }) };
  return PostgresStorage.open(db, instance, { lease, ...named }).catch(async (error: unknown) => {
    await db.close();
    throw error;
  });
}

describe("an instance in a shared database", () => {
  it("keeps its sessions and ids across a reopen", async () => {
    const instance = freshInstance();
    const first = await openPostgresStorage(postgres.url, instance);
    const id = await newConversation(first);
    await first.close(BACKGROUND_CONTEXT);
    const again = await openPostgresStorage(postgres.url, instance);
    expect(await again.conversation(id as never, BACKGROUND_CONTEXT)).toEqual({ id });
    expect(await again.mintId()).toBeGreaterThan(id);
    await again.close(BACKGROUND_CONTEXT);
  });

  it("is apart from every other instance in it", async () => {
    const [a, b] = await Promise.all([
      openPostgresStorage(postgres.url, freshInstance()),
      openPostgresStorage(postgres.url, freshInstance()),
    ]);
    const id = await newConversation(a);
    expect(await b.conversation(id as never, BACKGROUND_CONTEXT)).toBeUndefined();
    expect((await b.scanConversations({}, 10, undefined, BACKGROUND_CONTEXT)).items).toEqual([]);
    await Promise.all([a.close(BACKGROUND_CONTEXT), b.close(BACKGROUND_CONTEXT)]);
  });
});

describe("commit atomicity and garbage collection", () => {
  it("returns tagged refused CommitResult after storing earlier valid batches, and collects superseded current-only revisions", async () => {
    const instance = freshInstance();
    const storage = await openPostgresStorage(postgres.url, instance);
    const validId = await storage.mintId();
    const validBatch: StorageWrite[] = [{ type: "conversation", value: { id: validId } } as unknown as StorageWrite];
    const missingDocId = await storage.mintId();
    const invalidBatch: StorageWrite[] = [
      { type: "document.change", id: missingDocId, content: { version: 1, kind: "base", value: {} } } as StorageWrite,
    ];
    const result = await storage.commit([validBatch, invalidBatch], () => {}, BACKGROUND_CONTEXT);
    expect(result).toMatchObject({ kind: "refused", stored: 1 });
    if (result.kind === "refused") expect(result.refused).toBeInstanceOf(Error);

    const base = (n: number) => ({ version: 1, kind: "base" as const, value: { n } });
    const docId = await storage.mintId();
    await storage.commit(
      [
        [
          {
            type: "document.create",
            record: { id: docId, kind: "test.a", scope: { kind: "session" } },
            content: base(1),
          } as unknown as StorageWrite,
        ],
      ],
      () => {},
      BACKGROUND_CONTEXT,
    );
    await storage.commit(
      [[{ type: "document.change", id: docId, content: base(2) } as unknown as StorageWrite]],
      () => {},
      BACKGROUND_CONTEXT,
    );
    expect((await storage.document(docId as never, "current", BACKGROUND_CONTEXT))?.value).toEqual({ n: 2 });
    const db = openPgDatabase(postgres.url);
    const [left] = await db.query<{ revisions: number }>(
      "SELECT count(*)::int AS revisions FROM durable_document_revisions WHERE instance = $1",
      [instance],
    );
    await db.close();
    expect(left?.revisions).toBe(1);
    await storage.close(BACKGROUND_CONTEXT);
  });
});

describe("an instance belongs to the agent that made it", () => {
  it("refuses another agent that opens it by the same name, naming both, and changes nothing", async () => {
    const instance = freshInstance();
    const made = await openPostgresStorage(postgres.url, instance, { agent: "@acme/support" });
    const id = await newConversation(made);
    await made.close(BACKGROUND_CONTEXT);
    await expect(openPostgresStorage(postgres.url, instance, { agent: "@acme/sales" })).rejects.toThrow(
      `the instance "${instance}" belongs to the agent "@acme/support", not "@acme/sales": give this one another name (FASTAGENT_NAME)`,
    );
    // The refused open took no lease: the owner opens it again at once, as it left it.
    const again = await leased(instance, { leaseMs: 60_000, waitMs: 0 }, undefined, "@acme/support");
    expect(await again.conversation(id as never, BACKGROUND_CONTEXT)).toEqual({ id });
    await again.close(BACKGROUND_CONTEXT);
  });

  it("refuses a separate program store only for its owner without modifying it", async () => {
    const dir = await fauxAgent("fa-program-store-");
    const db = openPgDatabase(postgres.url);
    const name = freshInstance();
    try {
      await db.query("CREATE TABLE fastagent_codemode_store (instance TEXT, saved TEXT)");
      await db.query("INSERT INTO fastagent_codemode_store VALUES ($1, 'cedar')", [name]);
      const database = { url: postgres.url };
      await expect(openSource(dir, { name, database })).rejects.toThrow(/separate Code Mode store/);
      const other = await openSource(dir, { name: freshInstance(), database });
      await other.close();
      expect(await db.query("SELECT * FROM fastagent_codemode_store")).toEqual([{ instance: name, saved: "cedar" }]);
    } finally {
      await db.close();
    }
  });

  it("is opened only by the name it is given: an app that names none is refused", async () => {
    const dir = await fauxAgent("fa-postgres-unnamed-");
    await expect(
      openSource(dir, { secrets: { ...process.env, FASTAGENT_DATABASE_URL: postgres.url } }),
    ).rejects.toThrow(
      "an instance in a database is opened by its name, and none was given: set FASTAGENT_NAME (an app: openAgent's name)",
    );
  });
});

describe("one process writes an instance at a time", () => {
  it("refuses a second opener while the first holds it, naming what else opens it", async () => {
    const instance = freshInstance();
    const first = await leased(instance, { leaseMs: 60_000, waitMs: 0 });
    await expect(leased(instance, { leaseMs: 60_000, waitMs: 300 }, "another `fastagent start`")).rejects.toThrow(
      new RegExp(
        `^the instance "${instance}" is held by another process until .+: another \`fastagent start\` is running`,
      ),
    );
    await expect(leased(instance, { leaseMs: 60_000, waitMs: 0 })).rejects.toBeInstanceOf(InstanceHeld);
    await first.close(BACKGROUND_CONTEXT);
  });

  it("hands the instance over at close at once", async () => {
    const instance = freshInstance();
    const first = await leased(instance, { leaseMs: 60_000, waitMs: 0 });
    await first.close(BACKGROUND_CONTEXT);
    const second = await leased(instance, { leaseMs: 60_000, waitMs: 0 });
    await second.close(BACKGROUND_CONTEXT);
  });

  it("refuses the commit of a holder that stalled past its lease once another took the instance over", async () => {
    const instance = freshInstance();
    const stalled = await leased(instance, { leaseMs: 60_000, waitMs: 0 });
    await newConversation(stalled);
    // The holder stalled: its lease ran out without a renewal.
    const db = openPgDatabase(postgres.url);
    await db.query("UPDATE durable_leases SET lease_until = now() - interval '1 second' WHERE instance = $1", [
      instance,
    ]);
    await db.close();
    const successor = await leased(instance, { leaseMs: 60_000, waitMs: 0 });
    await expect(newConversation(stalled)).rejects.toThrow(
      `the instance "${instance}" was taken over by another process`,
    );
    await newConversation(successor);
    await successor.close(BACKGROUND_CONTEXT);
    await stalled.close(BACKGROUND_CONTEXT);
  });
});

describe("a holder cut off from the database", () => {
  it("gives the instance up, saying so, while its lease still keeps a successor out", async () => {
    const instance = freshInstance();
    const base = openPgDatabase(postgres.url);
    await migrate(base);
    let cut = false;
    const unreachable = () =>
      Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
    const db: PgDatabase = {
      query: (text, params) => (cut ? unreachable() : base.query(text, params)),
      transaction: (work) => (cut ? unreachable() : base.transaction(work)),
      close: () => base.close(),
    };
    const lost: Error[] = [];
    const leaseMs = 3_000;
    const holder = await PostgresStorage.open(db, instance, {
      lease: { leaseMs, waitMs: 0 },
      onLost: (error) => lost.push(error),
    });
    cut = true;
    await vi.waitFor(() => expect(lost).toHaveLength(1), { timeout: 10_000 });
    expect(lost[0]?.message).toMatch(
      new RegExp(`^the instance "${instance}" was given up: its lease went \\d+s without`),
    );
    const watcher = openPgDatabase(postgres.url);
    const [lease] = await watcher.query<{ current: boolean }>(
      "SELECT lease_until > now() AS current FROM durable_leases WHERE instance = $1",
      [instance],
    );
    await watcher.close();
    expect(lease?.current).toBe(true);
    cut = false;
    await expect(newConversation(holder)).rejects.toThrow(`the instance "${instance}" was given up`);
    await holder.close(BACKGROUND_CONTEXT);
  });
});

it("an open agent stops its runs once another process takes its instance over", async () => {
  // Only the lease's renewal ticks are driven by hand; everything else runs on real time.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const dir = await fauxAgent("fa-postgres-taken-");
    const agent = await openSource(dir, {
      name: "taken",
      secrets: { ...process.env, FASTAGENT_DATABASE_URL: postgres.url },
    });
    let closed = false;
    void agent.closed?.then(() => {
      closed = true;
    });
    const db = openPgDatabase(postgres.url);
    await db.query("UPDATE durable_leases SET lease_until = now() - interval '1 second' WHERE instance = 'taken'");
    await db.close();
    const successor = await leased("taken", { leaseMs: 60_000, waitMs: 0 });
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(closed).toBe(true), { timeout: 5_000 });
    await successor.close(BACKGROUND_CONTEXT);
    await agent.close();
  } finally {
    vi.useRealTimers();
  }
});

it("names an unreachable database without its credentials", async () => {
  const opening = openPostgresStorage("postgres://agent:s3cret@127.0.0.1:1/agents", freshInstance());
  await expect(opening).rejects.toThrow(/^the database 127\.0\.0\.1:1\/agents: /);
  await expect(opening).rejects.not.toThrow(/s3cret/);
});

describe("openPostgresDatabase: shared connection pool across multiple instances", () => {
  it("migrates once across concurrent opens, keeps the pool alive when individual instances close, and refuses opens after close", async () => {
    const fresh = await servedPostgres();
    const shared = openPostgresDatabase({ url: fresh.url }, { max: 4, idleTimeoutMillis: 1_000 });
    const handle = sharedHandleOf(shared)!;
    const origQuery = handle.borrowed.query.bind(handle.borrowed);
    let schemaVersionInserts = 0;
    (handle.borrowed as { query: PgDatabase["query"] }).query = async (text, params) => {
      if (text.includes("INSERT INTO durable_schema")) schemaVersionInserts += 1;
      return origQuery(text, params);
    };
    try {
      const dir = await fauxAgent("fa-shared-pg-");
      const [a, b, c] = await Promise.all([
        openSource(dir, { name: "tenant-a", database: shared }),
        openSource(dir, { name: "tenant-b", database: shared }),
        openSource(dir, { name: "tenant-c", database: shared }),
      ]);
      // Single-flight migration ran once across all three concurrent opens.
      expect(schemaVersionInserts).toBe(1);

      const sessionA = await a.sessions.create();
      const sessionB = await b.sessions.create();
      expect((await a.messages.send({ sessionId: sessionA.id, content: "hi a" }, { wait: 15 })).status).toBe(
        "completed",
      );

      // Closing instance A releases its lease immediately without closing the shared pool or disturbing B.
      await a.close();
      expect((await b.messages.send({ sessionId: sessionB.id, content: "hi b" }, { wait: 15 })).status).toBe(
        "completed",
      );

      // Named conversations persist in PostgreSQL and stay isolated per instance.
      const convB = await b.invoke({ conversation: "ops", content: "from b" }, { wait: 15 });
      expect(convB.status).toBe("completed");

      // Reopening tenant-a reuses the shared pool and runs zero additional migrations.
      const aAgain = await openSource(dir, { name: "tenant-a", database: shared });
      expect(schemaVersionInserts).toBe(1);
      expect((await aAgain.sessions.get(sessionA.id)).id).toBe(sessionA.id);
      const convA1 = await aAgain.invoke({ conversation: "ops", content: "from a 1" }, { wait: 15 });
      expect(convA1.sessionId).not.toBe(convB.sessionId);
      await aAgain.close();

      const aThird = await openSource(dir, { name: "tenant-a", database: shared });
      const convA2 = await aThird.invoke({ conversation: "ops", content: "from a 2" }, { wait: 15 });
      expect(convA2.sessionId).toBe(convA1.sessionId);
      await aThird.close();
      await b.close();
      await c.close();

      // Closing the shared handle is idempotent and rejects later opens.
      await shared.close();
      await shared.close();
      await expect(openPostgresStorage(shared, "tenant-d")).rejects.toThrow(/is closed/);
    } finally {
      await shared.close();
      await fresh.close();
    }
  });

  it("refuses invalid pool options up front", () => {
    expect(() => openPostgresDatabase({ url: postgres.url }, { max: 0 })).toThrow(/max must be a positive integer/);
    expect(() => openPostgresDatabase({ url: postgres.url }, { max: 1.5 })).toThrow(/max must be a positive integer/);
    expect(() => openPostgresDatabase({ url: postgres.url }, { idleTimeoutMillis: -1 })).toThrow(
      /idleTimeoutMillis must be a non-negative number/,
    );
  });
});

describe("postgres-kit shared storage primitives", () => {
  it("migrates tables + UNIQUE indexes, tolerates concurrent DDL codes, rejects newer or incompatible older schema versions, and classifies only 40001 as OCC conflict", async () => {
    expect(isPgConflict({ code: "40001" })).toBe(true);
    expect(isPgConflict({ code: "40P01" })).toBe(false);

    const executed: string[] = [];
    let version = 0;
    const db = {
      query: async <T extends object>(text: string) => {
        executed.push(text);
        if (text.startsWith("SELECT max(version)")) return [{ version }] as T[];
        if (text.includes("table_race")) throw Object.assign(new Error("duplicate"), { code: "42P07" });
        if (text.startsWith("INSERT INTO kit_schema")) version = 2;
        return [] as T[];
      },
    };
    await migratePgSchema(
      db,
      [
        "CREATE TABLE IF NOT EXISTS table_race (id INT PRIMARY KEY)",
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_u ON table_race (id)",
      ],
      {
        version: { table: "kit_schema", current: 2, minimum: 2 },
      },
    );
    expect(executed).toContain("CREATE UNIQUE INDEX IF NOT EXISTS idx_u ON table_race (id)");

    version = 1;
    await expect(migratePgSchema(db, [], { version: { table: "kit_schema", current: 2, minimum: 2 } })).rejects.toThrow(
      "the database holds incompatible storage of version 1 (this FastAgent requires version 2)",
    );

    version = 3;
    await expect(migratePgSchema(db, [], { version: { table: "kit_schema", current: 2, minimum: 2 } })).rejects.toThrow(
      /holds storage of version 3, newer than this FastAgent's 2/,
    );
  });

  it("rolls back the lease row when onTake throws and leaves the instance immediately claimable", async () => {
    const db = openPgDatabase(postgres.url);
    try {
      await migratePgSchema(db, [
        "CREATE TABLE IF NOT EXISTS kit_test_leases (instance TEXT PRIMARY KEY, owner TEXT, lease_until TIMESTAMPTZ, handoff_requested_at TIMESTAMPTZ)",
      ]);
      const name = freshInstance();
      await expect(
        acquirePgInstanceLease(db, {
          table: "kit_test_leases",
          instance: name,
          waitMs: 0,
          onTake: async () => {
            throw new Error("rejected by onTake");
          },
        }),
      ).rejects.toThrow("rejected by onTake");

      const claimed = await acquirePgInstanceLease(db, {
        table: "kit_test_leases",
        instance: name,
        waitMs: 0,
      });
      await expect(
        acquirePgInstanceLease(db, { table: "kit_test_leases", instance: name, waitMs: 0 }),
      ).rejects.toBeInstanceOf(InstanceHeld);
      await claimed.release();
    } finally {
      await db.close();
    }
  });

  it("coalesces lease renewals on a SharedPostgresDatabase into one batched SQL query per tick", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const shared = openPostgresDatabase({ url: postgres.url }, { max: 4 });
    const handle = sharedHandleOf(shared)!;
    const origQuery = handle.borrowed.query.bind(handle.borrowed);
    let renewQueries = 0;
    let renewedMaxBatch = 0;
    (handle.borrowed as { query: PgDatabase["query"] }).query = async (text, params) => {
      if (text.includes("UPDATE durable_leases") && text.includes("unnest(")) {
        renewQueries += 1;
        const instances = Array.isArray(params?.[0]) ? params[0].length : 0;
        renewedMaxBatch = Math.max(renewedMaxBatch, instances);
      }
      return origQuery(text, params);
    };
    const storages: PostgresStorage[] = [];
    try {
      for (let i = 0; i < 5; i++) {
        storages.push(await openPostgresStorage(shared, freshInstance()));
      }
      expect(renewQueries).toBe(0);
      await vi.advanceTimersByTimeAsync(8_000);
      await vi.waitFor(() => expect(renewQueries).toBe(1), { timeout: 5_000 });
      expect(renewedMaxBatch).toBe(5);
    } finally {
      await Promise.all(storages.map((s) => s.close(BACKGROUND_CONTEXT)));
      await shared.close();
      vi.useRealTimers();
    }
  });

  it("cooperatively hands off an idle lease without interrupting busy holders or zero-wait probes", async () => {
    const db = openPgDatabase(postgres.url);
    try {
      await migratePgSchema(db, [
        "CREATE TABLE IF NOT EXISTS kit_handoff_leases (instance TEXT PRIMARY KEY, owner TEXT, lease_until TIMESTAMPTZ, handoff_requested_at TIMESTAMPTZ)",
      ]);
      const name = freshInstance();
      let busy = true;
      let lostError: Error | undefined;
      let handedOff = false;
      let holder!: Awaited<ReturnType<typeof acquirePgInstanceLease>>;
      holder = await acquirePgInstanceLease(db, {
        table: "kit_handoff_leases",
        instance: name,
        leaseMs: 1_200,
        waitMs: 0,
        handoff: {
          canYield: () => !busy,
          onHandoff: () => {
            handedOff = true;
            void holder.release();
          },
        },
        onLost: (err) => {
          lostError = err;
        },
      });

      // A zero-wait probe fails immediately and never sets handoff_requested_at.
      await expect(
        acquirePgInstanceLease(db, { table: "kit_handoff_leases", instance: name, leaseMs: 1_200, waitMs: 0 }),
      ).rejects.toBeInstanceOf(InstanceHeld);
      const [probeRow] = await db.query<{ handoff_requested_at: Date | null }>(
        "SELECT handoff_requested_at FROM kit_handoff_leases WHERE instance = $1",
        [name],
      );
      expect(probeRow?.handoff_requested_at).toBeNull();

      // While busy === true, a waiting contender requests handoff but must NOT preempt the active holder.
      const contender = acquirePgInstanceLease(db, {
        table: "kit_handoff_leases",
        instance: name,
        leaseMs: 1_200,
        waitMs: 5_000,
      });
      await vi.waitFor(
        async () => {
          const [row] = await db.query<{ handoff_requested_at: Date | null }>(
            "SELECT handoff_requested_at FROM kit_handoff_leases WHERE instance = $1",
            [name],
          );
          expect(row?.handoff_requested_at).not.toBeNull();
        },
        { timeout: 3_000 },
      );
      await new Promise((resolve) => setTimeout(resolve, 450));
      expect(handedOff).toBe(false);
      expect(lostError).toBeUndefined();

      // Once idle (busy = false), the holder yields via onHandoff (never onLost) and fences local writes.
      busy = false;
      const successor = await contender;
      expect(handedOff).toBe(true);
      expect(lostError).toBeUndefined();
      expect(holder.lost?.message).toMatch(/handed off while idle/);
      await successor.release();
      await holder.release();
    } finally {
      await db.close();
    }
  });

  it("hands off an idle pi-durable openAgent instance cooperatively to a successor process", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const shared = openPostgresDatabase({ url: postgres.url }, { max: 4 });
    let first: Awaited<ReturnType<typeof openSource>> | undefined;
    let second: Awaited<ReturnType<typeof openSource>> | undefined;
    try {
      const dir = await fauxAgent("fa-pg-handoff-");
      const name = freshInstance();
      let firstClosed = false;
      first = await openSource(dir, { name, database: shared });
      void first.closed?.then(() => {
        firstClosed = true;
      });
      const openingSecond = openSource(dir, {
        name,
        secrets: { ...process.env, FASTAGENT_DATABASE_URL: postgres.url },
      });
      await vi.waitFor(
        async () => {
          const db = openPgDatabase(postgres.url);
          try {
            const [row] = await db.query<{ handoff_requested_at: Date | null }>(
              "SELECT handoff_requested_at FROM durable_leases WHERE instance = $1",
              [name],
            );
            expect(row?.handoff_requested_at).not.toBeNull();
          } finally {
            await db.close();
          }
        },
        { timeout: 5_000 },
      );
      await vi.advanceTimersByTimeAsync(8_000);
      second = await openingSecond;
      await vi.waitFor(() => expect(firstClosed).toBe(true), { timeout: 5_000 });
      const session = await second.sessions.create();
      expect(
        (await second.messages.send({ sessionId: session.id, content: "after handoff" }, { wait: 15 })).status,
      ).toBe("completed");
    } finally {
      await second?.close();
      await first?.close();
      await shared.close();
      vi.useRealTimers();
    }
  });

  it("serializes same-process close() -> openAgent() handoff on a shared PostgreSQL pool", async () => {
    const shared = openPostgresDatabase({ url: postgres.url }, { max: 4 });
    const dir = await fauxAgent("fa-pg-reopen-");
    const rootA = await mkdtemp(join(tmpdir(), "fa-pg-reopen-a-"));
    const rootB = await mkdtemp(join(tmpdir(), "fa-pg-reopen-b-"));
    const rootOther = await mkdtemp(join(tmpdir(), "fa-pg-reopen-other-"));
    let markStarted!: () => void;
    const toolStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let releaseCleanup!: () => void;
    const holdCleanup = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    const holdTool = defineTool({
      name: "hold_pg_reopen",
      description: "Holds close open until released.",
      parameters: { type: "object", properties: {} } as const,
      execute: async () => {
        markStarted();
        await holdCleanup;
        return { output: [{ type: "text", text: "done" }] };
      },
    });
    const faux = fauxProvider({ provider: "gw", models: [{ id: "m1" }] });
    faux.setResponses([
      () => fauxAssistantMessage([fauxToolCall("hold_pg_reopen", {})], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("done"),
    ]);
    const definition = defineDefinition({
      format: DEFINITION_FORMAT,
      builtWith: "0.0.0",
      name: "pg-reopen-test",
      version: "0.0.0",
      dir,
      config: { model: "gw/m1", providers: [faux.provider] },
      registry: { tools: [{ file: "src/tools/hold.ts", name: "hold", value: holdTool }] },
    });

    const name = freshInstance();
    const otherName = freshInstance();
    let first: Awaited<ReturnType<typeof openAgent>> | undefined;
    let second: Awaited<ReturnType<typeof openAgent>> | undefined;
    let unrelated: Awaited<ReturnType<typeof openAgent>> | undefined;
    try {
      first = await openAgent(definition, { root: rootA, name, database: shared });
      const session = await first.sessions.create({ title: "before-close" });
      void first.messages.send({ sessionId: session.id, content: "hold" });
      await toolStarted;

      // Start closing without awaiting, then reopen immediately on the same shared pool and instance name.
      const closing = first.close();
      expect(first.ready()).toBe(false);

      let reopenedSettled = false;
      const reopening = openAgent(definition, { root: rootB, name, database: shared }).then((agent) => {
        reopenedSettled = true;
        return agent;
      });

      // Unrelated instance opens immediately; same-instance reopen waits in-process without spinning on durable_leases.
      unrelated = await openAgent(definition, { root: rootOther, name: otherName, database: shared });
      expect(unrelated.ready()).toBe(true);
      expect(reopenedSettled).toBe(false);
      const db = openPgDatabase(postgres.url);
      try {
        const [row] = await db.query<{ handoff_requested_at: Date | null }>(
          "SELECT handoff_requested_at FROM durable_leases WHERE instance = $1",
          [name],
        );
        expect(row?.handoff_requested_at).toBeNull();
      } finally {
        await db.close();
      }

      releaseCleanup();
      await closing;
      second = await reopening;

      expect(second.ready()).toBe(true);
      expect((await second.sessions.get(session.id)).title).toBe("before-close");
    } finally {
      releaseCleanup();
      await unrelated?.close();
      await second?.close();
      await first?.close();
      await shared.close();
    }
  });

  it("hibernates awaiting_approval with busy() === false on PostgreSQL and resumes cleanly on a new replica across pi-durable and dsh", async () => {
    const shared = openPostgresDatabase({ url: postgres.url });
    try {
      for (const harnessName of ["pi-durable", "dsh"] as const) {
        const dir = await mkdtemp(join(tmpdir(), `fa-pg-int-${harnessName}-`));
        const root1 = await mkdtemp(join(tmpdir(), `fa-pg-int-r1-${harnessName}-`));
        const root2 = await mkdtemp(join(tmpdir(), `fa-pg-int-r2-${harnessName}-`));
        let executedCount = 0;
        const gateTool = defineTool({
          name: "merge_pr",
          description: "Merge pull request",
          parameters: { type: "object", properties: { pr: { type: "integer" } }, required: ["pr"] } as const,
          requiresApproval: (args) => `Merge PR #${args.pr}`,
          execute: async (args) => {
            executedCount++;
            return `merged:#${args.pr}:${executedCount}`;
          },
        });
        const faux = fauxProvider({ provider: "gw", models: [{ id: "m1" }] });
        faux.setResponses([
          () => fauxAssistantMessage([fauxToolCall("merge_pr", { pr: 42 })], { stopReason: "toolUse" }),
          () => fauxAssistantMessage("PR #42 merged after approval"),
        ]);
        const definition = defineDefinition({
          format: DEFINITION_FORMAT,
          builtWith: "0.0.0",
          name: `pg-int-${harnessName}`,
          version: "0.0.0",
          dir,
          config: {
            model: "gw/m1",
            harness: harnessName,
            ...(harnessName === "dsh" ? { sandbox: "off" as const } : {}),
            providers: [faux.provider],
          },
          registry: { tools: [{ file: "src/tools/merge_pr.ts", name: "merge_pr", value: gateTool }] },
        });

        const instance = freshInstance();
        const replica1 = await openAgent(definition, { root: root1, name: instance, database: shared });
        let sessionId!: string;
        let interruptId!: string;
        let messageId!: string;
        try {
          const session = await replica1.sessions.create();
          sessionId = session.id;
          const parked = await replica1.messages.send({ sessionId, content: "merge 42" }, { wait: 15 });
          expect(parked.status).toBe("awaiting_approval");
          expect(executedCount).toBe(0);
          await vi.waitFor(() => expect(replica1.busy()).toBe(false), { interval: 5 });
          const firstInt = parked.interrupts?.[0];
          if (!firstInt) throw new Error("expected interrupt on parked message");
          interruptId = firstInt.id;
          messageId = parked.id;
        } finally {
          await replica1.close();
        }

        // Replica 2 wakes on a fresh root against the shared PostgreSQL pool and resolves the parked approval!
        const replica2 = await openAgent(definition, { root: root2, name: instance, database: shared });
        try {
          expect(replica2.busy()).toBe(false);
          expect((await replica2.sessions.get(sessionId)).status).toBe("awaiting_approval");
          const settled = await replica2.messages.resolve(
            {
              sessionId,
              interruptId,
              resolution: { action: "approve" },
              idempotencyKey: "pg-approve-42",
            },
            { wait: 15 },
          );
          expect(settled).toMatchObject({
            id: messageId,
            status: "completed",
            answer: { text: "PR #42 merged after approval" },
          });
          expect(executedCount).toBe(1);
        } finally {
          await replica2.close();
        }
      }
    } finally {
      await shared.close();
    }
  });

  it("stores indexed string columns as plain text under schema version 3", async () => {
    const instance = freshInstance();
    const storage = await openPostgresStorage(postgres.url, instance);
    try {
      const convId = await newConversation(storage);
      const taskId = await storage.mintId();
      const subId = await storage.mintId();
      const docId = await storage.mintId();
      await storage.commit(
        [
          [
            {
              type: "task",
              value: {
                id: taskId,
                conversationId: convId,
                kind: "pi.tool",
                state: { status: "pending" },
                abortRequested: false,
                background: false,
              },
            } as unknown as StorageWrite,
            {
              type: "submission",
              value: {
                id: subId,
                conversationId: convId,
                requestId: "key:plain-req-1",
                type: "input",
                status: "queued",
              },
            } as unknown as StorageWrite,
            {
              type: "document.create",
              record: { id: docId, kind: "fastagent.meta", key: "item-1", scope: { kind: "session" } },
              content: { kind: "base", version: 1, value: { ok: true } },
            } as unknown as StorageWrite,
          ],
        ],
        () => {},
        BACKGROUND_CONTEXT,
      );
    } finally {
      await storage.close(BACKGROUND_CONTEXT);
    }

    const db = openPgDatabase(postgres.url);
    try {
      const [ver] = await db.query<{ version: number }>("SELECT max(version) AS version FROM durable_schema");
      expect(ver?.version).toBe(3);
      const [taskRow] = await db.query<{ kind: string }>("SELECT kind FROM durable_tasks WHERE instance = $1", [
        instance,
      ]);
      expect(taskRow?.kind).toBe("pi.tool");
      const [subRow] = await db.query<{ request_id: string }>(
        "SELECT request_id FROM durable_submissions WHERE instance = $1",
        [instance],
      );
      expect(subRow?.request_id).toBe("key:plain-req-1");
      const [docRow] = await db.query<{ kind: string; key_value: string }>(
        "SELECT kind, key_value FROM durable_documents WHERE instance = $1",
        [instance],
      );
      expect(docRow).toEqual({ kind: "fastagent.meta", key_value: "item-1" });
    } finally {
      await db.close();
    }
  });

  it("openPostgresDatabase validates input shape and formatPgErrorMessage flattens AggregateError", async () => {
    const { formatPgErrorMessage } = await import("../../../packages/fastagent/src/postgres.ts");
    expect(() => openPostgresDatabase("postgres://localhost/db" as never)).toThrow(
      /openPostgresDatabase expects \{ url: string/,
    );
    expect(() => openPostgresDatabase({ url: "   " })).toThrow(/openPostgresDatabase expects \{ url: string/);
    const agg = new AggregateError(
      [new Error("connect ECONNREFUSED ::1:5432"), new Error("connect ECONNREFUSED 127.0.0.1:5432")],
      "",
    );
    expect(formatPgErrorMessage(agg)).toBe("connect ECONNREFUSED ::1:5432; connect ECONNREFUSED 127.0.0.1:5432");
  });
});
