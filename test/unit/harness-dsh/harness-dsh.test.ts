import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import * as EffectSchema from "effect/Schema";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { defineTool, sessionIdOf } from "@fastagent-sh/fastagent";
import {
  InstanceHeld,
  classifyPiAiError,
  createEventChannel,
  createLocalSandboxProvider,
  resolveConfinedPath,
} from "@fastagent-sh/fastagent/harness";
import { MemoryDshEventStore, openDshAgent, openSqliteDshStore } from "@fastagent-sh/harness-dsh";
import type { DshEventStoreBackend } from "../../../packages/harness-dsh/src/types.ts";
import { openPostgresDshStore } from "../../../packages/harness-dsh/src/postgres-store.ts";
import { harnessProvider } from "@fastagent-sh/harness-dsh/provider";
import { classifyLlmFailure, isRetryableLlmFailure } from "../../../packages/harness-dsh/src/projection.ts";
import { bridgeDshRuntimeTool } from "../../../packages/harness-dsh/src/tools.ts";
import { openPgDatabase, openPostgresDatabase } from "../../../packages/fastagent/src/postgres.ts";
import { loadSourceDefinition } from "../../../packages/fastagent/src/harnesses/assembly.ts";
import { resolveHarnessProvider } from "../../../packages/fastagent/src/harnesses/harness-loader.ts";
import { openAgent } from "../../../packages/fastagent/src/harnesses/local-agent.ts";
import { type ServedPostgres, freshInstance, servedPostgres } from "../../doubles/postgres-double.ts";
import { agentApiConformance } from "../../harnesses/agent-api-conformance.ts";
import { dshSubject } from "../../harnesses/dsh-subject.ts";

async function nativeFixture(maxRetries = 1) {
  const { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const models = createModels();
  const faux = fauxProvider({ provider: "p", models: [{ id: "m" }] });
  models.setProvider(faux.provider);
  const storage = new MemoryDshEventStore();
  const execute = vi.fn(async () => "done");
  const mark = defineTool({
    name: "mark",
    description: "record",
    parameters: { type: "object", properties: {} } as const,
    execute,
  });
  const open = (backend = storage) =>
    openDshAgent({
      name: "native",
      retry: { maxRetries, baseDelayMs: 1 },
      workdir: process.cwd(),
      storage: backend,
      models,
      model: { provider: "p", modelId: "m" },
      codingTools: false,
      tools: [mark],
      sandbox: "off",
    });
  const create = storage.create.bind(storage);
  const created = Promise.withResolvers<Awaited<ReturnType<typeof create>>>();
  storage.create = async (...args) => {
    const h = await create(...args);
    created.resolve(h);
    return h;
  };
  const agent = await open();
  const { id: sessionId } = await agent.sessions.create();
  const writer = await created.promise;
  return {
    agent,
    sessionId,
    storage,
    writer,
    open,
    models,
    faux,
    answer: fauxAssistantMessage,
    call: fauxToolCall,
    execute,
  };
}

async function checkAdmissionTransaction(store: DshEventStoreBackend) {
  const id = "admission";
  const handle = await store.create({ id, version: 4, createdAt: 1, isSeeded: false });
  try {
    await store.putSessionMeta({
      id,
      order: 0,
      deleted: false,
      inheritedEntryCount: 0,
      createdAt: 1,
      updatedAt: 1,
    });
    const row = {
      sessionId: id,
      id: "a",
      inputSeq: 0,
      status: "running" as const,
      whenBusy: "queue" as const,
      idempotencyKey: "once",
      createdAt: 1,
      updatedAt: 1,
    };
    const event = {
      seq: 0,
      type: "agent/inbox/spliced",
      data: { target: "next-turn", start: 0, inserted: [{ id: "a" }] },
    };
    await handle.accept(event, row);
    const next = { ...event, seq: 1, data: { ...event.data, inserted: [{ id: "b" }] } };
    await expect(handle.accept(next, { ...row, id: "b", inputSeq: 1 })).rejects.toThrow(/unique|duplicate/i);
    expect((await handle.read()).events).toEqual([event]);
    expect(await store.listMessages(id)).toEqual([row]);
    const stop = { ...row, status: "canceled" as const };
    await expect(store.settleMessages(id, [stop, { ...stop, id: "missing" }])).rejects.toThrow(
      "Cannot settle this receipt",
    );
    expect(await store.listMessages(id)).toEqual([row]);
    await store.settleMessages(id, [stop]);
    await expect(store.settleMessages(id, [{ ...row, status: "completed" }])).rejects.toThrow(
      "Cannot settle this receipt",
    );
    expect(await store.listMessages(id)).toEqual([stop]);
    await store.updateSessionMeta(id, (m) => ({ ...m, deleted: true }));
    await expect(store.updateSessionMeta(id, (m) => ({ ...m, deleted: false }))).rejects.toThrow(
      "Session is not writable",
    );
    expect((await store.getSessionMeta(id))?.deleted).toBe(true);
    await expect(handle.append([next])).rejects.toThrow(/not writable|retired/);
  } finally {
    await handle.close();
  }
}

describe("DSH native lifecycle", () => {
  it("refuses remote PTC before opening a sandbox or creating sessions", async () => {
    const open = vi.fn(async () => {
      throw Error("must not open");
    });
    const tool = defineTool({
      name: "lookup",
      description: "read",
      parameters: { type: "object", properties: {} } as const,
      execute: async () => "ok",
    });
    await expect(
      openDshAgent({
        name: "direct",
        workdir: process.cwd(),
        tools: [tool],
        ptc: ["lookup"],
        codingTools: false,
        sandboxProvider: { name: "remote", open },
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect(open).not.toHaveBeenCalled();
  });
  it.each(["rollback", "lost reply"])("publishes a new session only after confirmed creation: %s", async (fault) => {
    const { agent, storage } = await nativeFixture();
    const save = storage.putSessionMeta.bind(storage);
    vi.spyOn(storage, "putSessionMeta").mockImplementationOnce(async (meta) => {
      if (fault === "lost reply") await save(meta);
      throw Error("private backend failure");
    });
    try {
      const creation = agent.sessions.create();
      if (fault === "rollback")
        await expect(creation).rejects.toMatchObject({
          code: "unconfirmed",
          message: expect.not.stringContaining("private"),
        });
      else await expect(creation).resolves.toMatchObject({ status: "idle" });
      expect((await agent.sessions.list()).data.map((s) => s.id).toSorted()).toEqual(
        (await storage.listSessionMetas()).map((s) => s.id).toSorted(),
      );
    } finally {
      await agent.close();
    }
  });
  it("stops manual compaction even without a message in flight", async () => {
    const { agent, sessionId, faux, answer } = await nativeFixture();
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    faux.setResponses([
      answer("noted"),
      async () => {
        entered.resolve();
        await release.promise;
        return answer("short");
      },
    ]);
    try {
      await agent.messages.send({ sessionId, content: "source ".repeat(900) }, { wait: 3 });
      const work = agent.sessions.compact(sessionId);
      await entered.promise;
      expect((await agent.sessions.get(sessionId)).compacting).toBe(true);
      await agent.sessions.cancel(sessionId);
      release.resolve();
      await expect(work).rejects.toMatchObject({ code: "conflict" });
      expect((await agent.sessions.entries(sessionId)).data.map((e) => e.kind)).not.toContain("compaction");
    } finally {
      release.resolve();
      await agent.close();
    }
  });
  it("preserves session activity time on reopen", async () => {
    const { agent, sessionId, open, faux, answer, storage } = await nativeFixture();
    faux.setResponses([answer("saved")]);
    await agent.messages.send({ sessionId, content: "A" }, { wait: 2 });
    const before = await agent.sessions.get(sessionId);
    expect(before.updatedAt).toBe((await storage.listMessages(sessionId))[0]?.updatedAt);
    await agent.close();
    const next = await open();
    try {
      expect((await next.sessions.get(sessionId)).updatedAt).toBe(before.updatedAt);
    } finally {
      await next.close();
    }
  });
  it("summarizes actual context with scoped instructions and restores the checkpoint after reopening", async () => {
    const { agent, sessionId, open, answer, faux } = await nativeFixture();
    const observed: string[] = [];
    const fact = "FACT=cedar-42";
    const old = "obsolete ".repeat(500);
    const instructions = "Keep the exact FACT value.";
    faux.setResponses([
      answer("noted"),
      ({ messages }) => {
        observed.push(JSON.stringify(messages));
        return answer(fact);
      },
      ({ messages }) => {
        observed.push(JSON.stringify(messages));
        return answer("read back");
      },
    ]);
    try {
      await agent.messages.send({ sessionId, content: fact + old }, { wait: 5 });
      const before = await agent.usage();
      await agent.sessions.compact(sessionId, { instructions });
      expect(observed[0]).toContain(fact);
      expect(observed[0]).toContain(instructions);
      expect((await agent.usage()).models["p/m"]?.outputTokens).toBeGreaterThan(
        before.models["p/m"]?.outputTokens ?? 0,
      );
    } finally {
      await agent.close();
    }
    const next = await open();
    try {
      const history = (await next.sessions.entries(sessionId)).data;
      expect(JSON.stringify(history.find((e) => e.kind === "user"))).toContain(old);
      expect(JSON.stringify(history.find((e) => e.kind === "compaction"))).toContain(fact);
      await next.messages.send({ sessionId, content: "recall" }, { wait: 5 });
      expect(observed[1]).toContain(fact);
      expect(observed[1]).not.toContain(old);
      expect(observed[1]).not.toContain(instructions);
    } finally {
      await next.close();
    }
  });
  it("refuses a non-shrinking checkpoint without replacing the original context", async () => {
    const { agent, sessionId, faux, answer } = await nativeFixture();
    const observed: string[] = [];
    faux.setResponses([
      answer("saved"),
      answer("too large ".repeat(50)),
      ({ messages }) => {
        observed.push(JSON.stringify(messages));
        return answer("recalled");
      },
    ]);
    try {
      await agent.messages.send({ sessionId, content: "FACT=cedar-42" }, { wait: 5 });
      const before = await agent.sessions.entries(sessionId);
      await expect(agent.sessions.compact(sessionId)).rejects.toMatchObject({ code: "model_error" });
      expect(await agent.sessions.entries(sessionId)).toEqual(before);
      await agent.messages.send({ sessionId, content: "recall" }, { wait: 5 });
      expect(observed[0]).toContain("FACT=cedar-42");
    } finally {
      await agent.close();
    }
  });
  it.each(["retry", "failed", "aborted"] as const)(
    "preserves reported %s usage across replay, fork and retirement",
    async (mode) => {
      const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
      const { agent, models, sessionId, open, answer } = await nativeFixture();
      const calls = vi.spyOn(models, "streamSimple").mockImplementation(() => {
        const events = createAssistantMessageEventStream();
        const ok = calls.mock.calls.length === 2;
        const reason = mode === "aborted" ? "aborted" : "error";
        const msg = answer(ok ? "saved" : "", {
          stopReason: ok ? "stop" : reason,
          errorMessage: mode === "retry" ? "503 overloaded" : "bad input",
        });
        msg.usage = {
          input: 100,
          output: 17,
          totalTokens: 177,
          cacheRead: 40,
          cacheWrite: 20,
          cost: { input: 0.125, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.125 },
        };
        if (ok) events.push({ type: "done", reason: "stop", message: msg });
        else events.push({ type: "error", reason, error: msg });
        return events;
      });
      const n = mode === "retry" ? 2 : 1;
      const usage = {
        models: {
          "p/m": {
            inputTokens: 100 * n,
            outputTokens: 17 * n,
            cacheReadTokens: 40 * n,
            cacheWriteTokens: 20 * n,
            cost: 0.125 * n,
          },
        },
        tools: {},
      };
      const request = { sessionId, content: "measure", idempotencyKey: "one" };
      try {
        await agent.messages.send(request, { wait: 3 });
        await agent.messages.send(request, { wait: 3 });
        expect(calls).toHaveBeenCalledTimes(n);
        expect(await agent.usage()).toEqual(usage);
      } finally {
        await agent.close();
      }
      const next = await open();
      try {
        expect((await next.sessions.get(sessionId)).usage).toEqual(usage);
        const fork = await next.sessions.create({ forkFrom: { sessionId } });
        expect(fork.usage.models).toEqual({});
        if (mode === "retry")
          for (const id of [sessionId, fork.id])
            expect((await next.sessions.entries(id)).data.find((e) => e.kind === "assistant")?.data).toMatchObject({
              usage: { cost: 0.125, outputTokens: 17 },
            });
        await next.sessions.delete(sessionId);
        expect(await next.usage()).toEqual(usage);
      } finally {
        await next.close();
      }
      const last = await open();
      try {
        expect(await last.usage()).toEqual(usage);
      } finally {
        await last.close();
      }
    },
  );

  it.each([0, 1, 2])("limits provider retries to %i within one model step", async (maxRetries) => {
    const { agent, sessionId, faux, answer, writer } = await nativeFixture(maxRetries);
    const fail = vi.fn(() => answer("", { stopReason: "error", errorMessage: "503 overloaded" }));
    const success = vi.fn(() => answer("done"));
    faux.setResponses([fail, fail, success]);
    try {
      await agent.sessions.update(sessionId, { maxSteps: 1 });
      const row = await agent.messages.send({ sessionId, content: "try" }, { wait: 5 });
      expect(row.status).toBe(maxRetries === 2 ? "completed" : "failed");
      expect(fail.mock.calls.length + success.mock.calls.length).toBe(1 + maxRetries);
      const { events } = await writer.read();
      expect(events.filter((e) => e.type === "llm/retry")).toHaveLength(maxRetries);
      expect(events.filter((e) => e.type === "step/start")).toHaveLength(1);
    } finally {
      await agent.close();
    }
  });
  it.each(["ack", "rollback", "unreadable"])(
    "commits an Inbox insertion with exactly one receipt: %s",
    async (fault) => {
      const { agent, writer, storage, open, sessionId, answer, faux } = await nativeFixture();
      const accept = writer.accept.bind(writer);
      writer.accept = async (event, row) => {
        if (fault !== "rollback") await accept(event, row);
        if (fault === "unreadable")
          vi.spyOn(storage, "getMessage").mockImplementationOnce(() => {
            throw Error("private reason");
          });
        throw Error("lost acknowledgment");
      };
      const key = { sessionId, idempotencyKey: "same" };
      const request = { ...key, content: "A", metadata: { channel: "private" } };
      faux.setResponses([answer("done")]);
      try {
        const submission = agent.messages.send(request, { wait: 3 });
        if (fault === "ack") {
          const [a, b] = await Promise.all([submission, agent.messages.send(request, { wait: 3 })]);
          expect(a).toEqual(b);
          expect(a.answer?.text).toBe("done");
        } else {
          await expect(submission).rejects.toMatchObject({
            code: "unconfirmed",
            details: { ...key, messageId: expect.any(String) },
          });
          await expect(agent.messages.get(key)).rejects.toMatchObject({ code: "unconfirmed" });
          await expect(agent.messages.send(request)).rejects.toMatchObject({ code: "unavailable" });
          expect(faux.state.callCount).toBe(0);
        }
        const rows = await storage.listMessages(sessionId);
        const { events } = await writer.read();
        expect(rows).toHaveLength(fault === "rollback" ? 0 : 1);
        expect(JSON.stringify(events)).not.toContain("private");
        if (rows[0])
          expect(events[rows[0].inputSeq]).toMatchObject({
            type: "agent/inbox/spliced",
            data: { inserted: [{ id: rows[0].id }] },
          });
        else expect(events.some((e) => e.type === "agent/inbox/spliced")).toBe(false);
      } finally {
        await agent.close();
      }
      const next = await open();
      try {
        expect((await next.messages.send(request, { wait: 3 })).answer?.text).toBe("done");
        expect(faux.state.callCount).toBe(1);
        expect(await storage.listMessages(sessionId)).toHaveLength(1);
      } finally {
        await next.close();
      }
    },
  );

  it("does not publish failed settings or deletion through later writes", async () => {
    const { agent, storage, sessionId, open, answer, faux } = await nativeFixture();
    const reject = () => vi.spyOn(storage, "updateSessionMeta").mockRejectedValueOnce(new Error("private write"));
    try {
      reject();
      await expect(agent.sessions.update(sessionId, { instructions: "stale", tools: [] })).rejects.toMatchObject({
        code: "unconfirmed",
      });
      reject();
      await expect(agent.sessions.delete(sessionId)).rejects.toMatchObject({ code: "unconfirmed" });
      expect(await agent.sessions.update(sessionId, { title: "kept" })).not.toHaveProperty("instructions");
    } finally {
      await agent.close();
    }
    const next = await open();
    try {
      const seen: unknown[] = [];
      faux.setResponses([
        ({ messages }) => {
          seen.push(...messages);
          return answer("ok");
        },
      ]);
      expect((await next.messages.send({ sessionId, content: "A" }, { wait: 2 })).status).toBe("completed");
      expect(JSON.stringify(seen)).not.toContain("stale");
      expect(await next.sessions.get(sessionId)).toMatchObject({ title: "kept" });
    } finally {
      await next.close();
    }
  });

  it("prevents dispatch after retirement even before the writer acknowledges deletion", async () => {
    const { agent, sessionId, storage, execute, faux, call, answer } = await nativeFixture();
    const started = Promise.withResolvers<void>(),
      finish = Promise.withResolvers<void>(),
      committed = Promise.withResolvers<void>(),
      ack = Promise.withResolvers<void>();
    faux.setResponses([
      async () => {
        started.resolve();
        await finish.promise;
        return answer([call("mark", {})], { stopReason: "toolUse" });
      },
      answer("wrong"),
    ]);
    try {
      await agent.messages.send({ sessionId, content: "start" });
      await started.promise;
      const update = storage.updateSessionMeta.bind(storage);
      vi.spyOn(storage, "updateSessionMeta").mockImplementationOnce(async (...args) => {
        await update(...args);
        committed.resolve();
        await ack.promise;
      });
      const deletion = agent.sessions.delete(sessionId);
      await committed.promise;
      finish.resolve();
      await vi.waitFor(() => expect(agent.busy()).toBe(false));
      ack.resolve();
      await deletion;
      expect(execute).not.toHaveBeenCalled();
      expect(faux.state.callCount).toBe(1);
    } finally {
      finish.resolve();
      ack.resolve();
      await agent.close();
    }
  });
  it("retains usage committed while deletion is waiting for storage", async () => {
    const { agent, sessionId, storage, open, faux, answer } = await nativeFixture();
    const started = Promise.withResolvers<void>(),
      finish = Promise.withResolvers<void>(),
      held = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    faux.setResponses([
      async () => {
        started.resolve();
        await finish.promise;
        return answer("saved");
      },
    ]);
    try {
      const message = await agent.messages.send({ sessionId, content: "start" });
      await started.promise;
      const update = storage.updateSessionMeta.bind(storage);
      vi.spyOn(storage, "updateSessionMeta").mockImplementationOnce(async (...args) => {
        held.resolve();
        await release.promise;
        await update(...args);
      });
      const deletion = agent.sessions.delete(sessionId);
      await held.promise;
      finish.resolve();
      expect((await agent.messages.get({ sessionId, messageId: message.id }, { wait: 2 })).status).toBe("completed");
      const before = await agent.usage();
      expect(before.models["p/m"]?.outputTokens).toBeGreaterThan(0);
      release.resolve();
      await deletion;
      expect(await agent.usage()).toEqual(before);
      await agent.close();
      const next = await open();
      try {
        expect(await next.usage()).toEqual(before);
      } finally {
        await next.close();
      }
    } finally {
      finish.resolve();
      release.resolve();
      await agent.close();
    }
  });
  it("does not let delayed settlement revive a retired session", async () => {
    const { agent, storage, sessionId, open, answer, faux } = await nativeFixture();
    const held = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const update = storage.settleMessages.bind(storage);
    await agent.sessions.update(sessionId, { model: { provider: "p", modelId: "m" } });
    vi.spyOn(storage, "settleMessages").mockImplementationOnce(async (...args) => {
      held.resolve();
      await release.promise;
      await update(...args);
    });
    faux.setResponses([answer("A")]);
    try {
      await agent.messages.send({ sessionId, content: "A" });
      await held.promise;
      const deletion = agent.sessions.delete(sessionId);
      await vi.waitFor(async () => expect((await storage.getSessionMeta(sessionId))?.deleted).toBe(true));
      release.resolve();
      await deletion;
    } finally {
      release.resolve();
      await agent.close();
    }
    const next = await open();
    try {
      await expect(next.sessions.get(sessionId)).rejects.toMatchObject({ code: "not_found" });
    } finally {
      await next.close();
    }
  });
  it.each(["model", "tool", "closed", "append"])("blocks dispatch if storage fails at %s", async (fault) => {
    const { agent, sessionId, writer, execute, faux, call, answer } = await nativeFixture();
    const append = writer.append.bind(writer);
    const flush = writer.flush.bind(writer);
    let reached = false;
    let status: string | undefined;
    const broken = () => new Error("fixture private storage fault");
    writer.append = async (events) => {
      const tool = events.some((e) => e.type === "tool/call");
      if (tool && fault === "append") throw broken();
      await append(events);
      if (tool && fault === "closed") await writer.close();
    };
    writer.flush = async () => {
      const target = fault === "model" ? "request/context" : "tool/call";
      if (!writer.closed && !reached && (await writer.read()).events.at(-1)?.type === target) {
        reached = true;
        status = (await agent.sessions.get(sessionId)).activeTools?.[0]?.status;
        throw broken();
      }
      await flush();
    };
    faux.setResponses([answer([call("mark", {})], { stopReason: "toolUse" }), answer("done")]);
    try {
      await expect(agent.messages.send({ sessionId, content: "A" }, { wait: 2 })).rejects.toMatchObject({
        code: "unconfirmed",
        message: expect.not.stringContaining("fixture private"),
      });
      await vi.waitFor(() => expect(agent.busy()).toBe(false));
      if (fault === "model") expect(faux.state.callCount).toBe(0);
      if (fault === "tool" || fault === "model") expect(reached).toBe(true);
      if (fault === "tool") expect(status).toBe("pending");
      expect(execute).not.toHaveBeenCalled();
      if (fault === "closed" || fault === "append")
        await expect(agent.messages.send({ sessionId, content: "B" })).rejects.toMatchObject({ code: "unavailable" });
    } finally {
      await agent.close();
    }
  });
  it.each(["confirmed", "unreadable", "rollback"])(
    "checks all original IDs after losing a stop response: %s",
    async (fault) => {
      const { agent, sessionId, storage, faux, answer, open } = await nativeFixture();
      const started = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      faux.setResponses([
        async () => {
          started.resolve();
          await release.promise;
          return answer("late");
        },
      ]);
      const settle = storage.settleMessages.bind(storage);
      const write = vi.spyOn(storage, "settleMessages").mockImplementationOnce(async (id, rows) => {
        if (fault !== "rollback") await settle(id, rows);
        if (fault === "unreadable")
          vi.spyOn(storage, "getMessage").mockImplementationOnce(() => {
            throw Error("private read");
          });
        throw Error("private stop");
      });
      try {
        const a = await agent.messages.send({ sessionId, content: "A" });
        await started.promise;
        const b = await agent.messages.send({ sessionId, content: "B" });
        const result = agent.sessions.cancel(sessionId);
        if (fault === "confirmed") await expect(result).resolves.toEqual({ stopped: [a.id, b.id] });
        else
          await expect(result).rejects.toMatchObject({
            code: "unconfirmed",
            message: expect.not.stringContaining("private"),
          });
        release.resolve();
        await vi.waitFor(() => expect(agent.busy()).toBe(false));
        expect((await storage.listMessages(sessionId)).map((r) => r.status)).toEqual(
          fault === "rollback" ? ["running", "queued"] : ["canceled", "canceled"],
        );
        if (fault === "confirmed")
          expect((await agent.messages.get({ sessionId, messageId: a.id })).status).toBe("canceled");
        else await expect(agent.sessions.cancel(sessionId)).rejects.toMatchObject({ code: "unconfirmed" });
        expect(write).toHaveBeenCalledTimes(1);
        await agent.close();
        faux.setResponses([answer("resumed A"), answer("resumed B")]);
        const next = await open();
        try {
          await vi.waitFor(() => expect(next.busy()).toBe(false));
          expect((await storage.listMessages(sessionId)).map((m) => m.status)).toEqual(
            fault === "rollback" ? ["completed", "completed"] : ["canceled", "canceled"],
          );
        } finally {
          await next.close();
        }
      } finally {
        release.resolve();
        await agent.close();
      }
    },
  );

  it("only persists stop cursors that survived the checkpoint", async () => {
    const { agent, sessionId, storage, writer } = await nativeFixture();
    const blocked = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const append = writer.append.bind(writer);
    writer.append = async (events) => {
      if (events.some((e) => e.type === "user/message")) {
        blocked.resolve();
        await release.promise;
      }
      await append(events);
    };
    try {
      const a = await agent.messages.send({ sessionId, content: "A" });
      await blocked.promise;
      await expect(agent.sessions.cancel(sessionId)).resolves.toEqual({ stopped: [a.id] });
      const stored = await storage.getMessage(sessionId, a.id);
      expect(stored?.status).toBe("canceled");
      expect(stored?.entryId).toBeUndefined();
      release.resolve();
      expect((await agent.messages.get({ sessionId, messageId: a.id }, { wait: 2 })).entryId).toBeUndefined();
    } finally {
      release.resolve();
      await agent.close();
    }
  });
  it.each(["assistant/message", "turn/end"])(
    "preserves the last answer and capped steering order after %s",
    async (cut) => {
      const { agent, sessionId, writer, storage, open, faux, answer } = await nativeFixture();
      const started = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      const nextStore = new MemoryDshEventStore();
      const seen: string[] = [];
      const replies = () =>
        Array.from({ length: 5 }, () => ({ messages }: { messages: readonly { role: string; content: unknown }[] }) => {
          const text = String(messages.findLast((m) => m.role === "user")?.content);
          seen.push(text);
          return answer(text);
        });
      try {
        await agent.sessions.update(sessionId, { maxSteps: 1 });
        faux.setResponses([
          async () => {
            started.resolve();
            await release.promise;
            return answer("saved");
          },
          ...replies(),
        ]);
        for (const content of ["A", "B", "S1", "S2"]) {
          await agent.messages.send({
            sessionId,
            content,
            idempotencyKey: content,
            whenBusy: content.startsWith("S") ? "steer" : "queue",
          });
          if (content === "A") await started.promise;
        }
        release.resolve();
        await vi.waitFor(() => expect(agent.busy()).toBe(false));
        expect(seen).toEqual(["S1", "S2", "B"]);
        const { events } = await writer.read();
        const index = events.findIndex((e) => e.type === cut);
        expect(index).toBeGreaterThan(0);
        const h = await nextStore.create(writer.header);
        for (const meta of await storage.listSessionMetas()) await nextStore.putSessionMeta(meta);
        const rows = await storage.listMessages();
        for (const event of events.slice(0, index + 1)) {
          const row = rows.find((m) => m.inputSeq === event.seq);
          if (row) {
            const { entryId, answer, ...input } = row;
            await h.accept(event, { ...input, status: row.idempotencyKey === "A" ? "running" : "queued" });
          } else await h.append([event]);
        }
        await h.close();
      } finally {
        release.resolve();
        await agent.close();
      }
      seen.length = 0;
      faux.setResponses(replies());
      const next = await open(nextStore);
      try {
        await vi.waitFor(() => expect(next.busy()).toBe(false));
        expect(await next.messages.get({ sessionId, idempotencyKey: "A" })).toMatchObject({
          status: "completed",
          answer: { text: "saved" },
        });
        expect(seen).toEqual(["S1", "S2", "B"]);
      } finally {
        await next.close();
      }
    },
  );
  it("blocks new work if the final checkpoint cannot be confirmed", async () => {
    const { agent, sessionId, writer, open, faux, answer } = await nativeFixture();
    const flush = writer.flush.bind(writer);
    writer.flush = async () => {
      if ((await writer.read()).events.at(-1)?.type === "turn/end") {
        writer.flush = flush;
        throw Error("unconfirmed checkpoint");
      }
      await flush();
    };
    faux.setResponses([answer("saved"), answer("wrong")]);
    try {
      await expect(
        agent.messages.send({ sessionId, content: "A", idempotencyKey: "A" }, { wait: 2 }),
      ).rejects.toMatchObject({ code: "unconfirmed" });
      await expect(agent.messages.send({ sessionId, content: "B" })).rejects.toMatchObject({ code: "unavailable" });
    } finally {
      await agent.close();
    }
    const next = await open();
    try {
      expect((await next.messages.get({ sessionId, idempotencyKey: "A" })).answer?.text).toBe("saved");
      expect(faux.state.callCount).toBe(1);
    } finally {
      await next.close();
    }
  });
  it("retries with the original instruction selection and applies updates on the next step", async () => {
    const { agent, sessionId, faux, answer } = await nativeFixture();
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const seen: string[] = [];
    faux.setResponses([
      async () => {
        entered.resolve();
        await release.promise;
        return answer("", { stopReason: "error", errorMessage: "503 overloaded" });
      },
      ({ messages }) => {
        seen.push(JSON.stringify(messages));
        return answer("retry");
      },
      ({ messages }) => {
        seen.push(JSON.stringify(messages));
        return answer("new");
      },
    ]);
    try {
      await agent.sessions.update(sessionId, { instructions: "original-selection" });
      const run = agent.messages.send({ sessionId, content: "A" }, { wait: 3 });
      await entered.promise;
      await agent.sessions.update(sessionId, { tools: [], instructions: "updated-selection" });
      release.resolve();
      await run;
      await agent.messages.send({ sessionId, content: "B" }, { wait: 3 });
      expect(seen[0]).toContain("original-selection");
      expect(seen[0]).not.toContain("updated-selection");
      expect(seen[1]).toContain("updated-selection");
    } finally {
      release.resolve();
      await agent.close();
    }
  });
  it("retains both steering inputs before a follow-up across repeated pre-step interruptions", async () => {
    const { agent, sessionId, storage, open, writer, answer, faux } = await nativeFixture();
    const flush = writer.flush.bind(writer);
    const claimed = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    writer.flush = async () => {
      if (
        (await writer.read()).events.at(-1)?.type === "agent/inbox/spliced" &&
        (await writer.read()).events.some((e) => e.type === "turn/start")
      ) {
        writer.flush = flush;
        claimed.resolve();
        await release.promise;
      }
      await flush();
    };
    const messages = ["A", "B", "S1", "S2"];
    const seen: unknown[] = [];
    faux.setResponses(
      Array.from({ length: 9 }, () => ({ messages }) => {
        const users = messages.filter((m) => m.role === "user").map((m) => m.content);
        seen.push(users);
        return answer(String(users.at(-1)));
      }),
    );
    try {
      for (const content of messages) {
        await agent.messages.send({
          sessionId,
          content,
          idempotencyKey: content,
          whenBusy: content.startsWith("S") ? "steer" : "queue",
        });
        if (content === "A") await claimed.promise;
      }
      const snapshot = await writer.read();
      const rows = await storage.listMessages(sessionId);
      const independent = new MemoryDshEventStore();
      const h = await independent.create(writer.header);
      for (const meta of await storage.listSessionMetas()) await independent.putSessionMeta(meta);
      for (const e of snapshot.events) {
        const row = rows.find((r) => r.inputSeq === e.seq);
        if (row) await h.accept(e, row);
        else await h.append([e]);
      }
      await h.close();
      for (let i = 0; i < 2; i++) await (await open(independent)).close();
      const last = await open(independent);
      try {
        for (const key of messages) {
          const result = await last.messages.get({ sessionId, idempotencyKey: key }, { wait: 3 });
          expect(result.answer?.text).toBe(key === "B" ? "B" : "S2");
        }
        expect(seen).toEqual([["A"], ["A", "S1", "S2"], ["A", "S1", "S2", "B"]]);
      } finally {
        await last.close();
      }
    } finally {
      release.resolve();
      await agent.close();
    }
  });
  it("does not dispatch a stopped claim restored before setup", async () => {
    const { agent, sessionId, storage, writer, open, faux, answer } = await nativeFixture();
    const replacement = new MemoryDshEventStore();
    try {
      faux.setResponses([answer("first")]);
      await agent.messages.send({ sessionId, content: "A" }, { wait: 3 });
      const events = (await writer.read()).events;
      const cut = events.findIndex((e) => e.type === "step/start");
      expect(events[cut - 1]?.type).toBe("agent/inbox/spliced");
      const h = await replacement.create(writer.header);
      for (const meta of await storage.listSessionMetas()) await replacement.putSessionMeta(meta);
      const [row] = await storage.listMessages(sessionId);
      if (!row) throw new Error("Missing input");
      const { answer: _answer, entryId: _entryId, ...input } = row;
      const event = events[row.inputSeq];
      if (!event) throw new Error("Missing input event");
      await h.append(events.slice(0, row.inputSeq));
      await h.accept(event, { ...input, status: "running" });
      await h.append(events.slice(row.inputSeq + 1, cut));
      await h.close();
      await replacement.settleMessages(sessionId, [{ ...input, status: "canceled" }]);
    } finally {
      await agent.close();
    }
    const seen: unknown[] = [];
    faux.setResponses(
      Array.from({ length: 2 }, () => ({ messages }) => {
        seen.push(messages.at(-1)?.content);
        return answer("new");
      }),
    );
    const reopen = replacement.open.bind(replacement);
    let fail = true;
    vi.spyOn(replacement, "open").mockImplementation(async (id, access) => {
      const handle = await reopen(id, access);
      if (access === "write" && fail) {
        const flush = handle.flush.bind(handle);
        handle.flush = async () => {
          if (
            fail &&
            (await handle.read()).events.some(
              (e) => e.type === "agent/inbox/spliced" && JSON.stringify(e.data).includes("canceled"),
            )
          ) {
            fail = false;
            throw Error("private setup error");
          }
          return flush();
        };
      }
      return handle;
    });
    const next = await open(replacement);
    try {
      await expect(next.messages.send({ sessionId, content: "C" })).rejects.toMatchObject({
        code: "unavailable",
        message: expect.not.stringContaining("private"),
      });
      expect((await next.messages.send({ sessionId, content: "C" }, { wait: 3 })).answer?.text).toBe("new");
      await vi.waitFor(() => expect(next.busy()).toBe(false));
      expect(seen).toEqual(["C"]);
    } finally {
      await next.close();
    }
  });
});

describe("@fastagent-sh/harness-dsh skeleton contracts", () => {
  it("MemoryDshEventStore enforces single-writer fencing, contiguous seqs, concurrent readers, and reopen", async () => {
    const store = new MemoryDshEventStore();
    const header = { version: 4, id: "s-1", createdAt: 1_700_000_000_000, isSeeded: false };
    const writer = await store.create(header);

    // Concurrent write open is refused; concurrent read open succeeds.
    await expect(store.open("s-1", "write")).rejects.toThrow(/already owned by another writer/);
    const reader = await store.open("s-1", "read");
    await expect(reader.append([{ seq: 0, type: "turn/start" }])).rejects.toThrow(/read-only/);

    // Non-contiguous seq is refused without partial mutation.
    await expect(writer.append([{ seq: 1, type: "turn/start" }])).rejects.toThrow(/expected contiguous seq 0/);
    await writer.append([
      { seq: 0, type: "turn/start", data: { turn: 1 } },
      { seq: 1, type: "turn/end", data: { turn: 1 } },
    ]);
    expect((await reader.read(0)).events.map((e) => e.type)).toEqual(["turn/start", "turn/end"]);
    expect(await store.stat("s-1")).toMatchObject({ eventCount: 2, revision: "2" });

    // Closing the writer releases ownership so a new writer can reopen.
    await writer.close();
    await expect(writer.read(0)).rejects.toThrow(/is closed/);
    const reopened = await store.open("s-1", "write");
    await reopened.append([{ seq: 2, type: "turn/start", data: { turn: 2 } }]);
    expect((await store.list())[0]?.eventCount).toBe(3);
    await reopened.close();
    await reader.close();
  });

  it("bridgeDshRuntimeTool bridges FastAgent defineTool (Standard JSON Schema v1) into DSH tool contract", async () => {
    const struct = EffectSchema.Struct({
      name: EffectSchema.String,
    });
    const schema = {
      ...EffectSchema.toStandardJSONSchemaV1(struct),
      "~standard": {
        ...EffectSchema.toStandardJSONSchemaV1(struct)["~standard"],
        ...EffectSchema.toStandardSchemaV1(struct)["~standard"],
      },
    };
    const fastAgentTool = defineTool({
      name: "greet",
      description: "Greet a person",
      parameters: schema,
      execute: async ({ name }) => `Hello, ${name}!`,
    });

    const bridged = bridgeDshRuntimeTool(fastAgentTool, {
      toolsByName: new Map([[fastAgentTool.name, fastAgentTool]]),
      onProgress: () => {},
    });
    expect(bridged.name).toBe("greet");
    expect(bridged.parameters).toMatchObject({ type: "object", required: ["name"] });

    const execCtx = { callId: "tc-1", signal: new AbortController().signal, concludeTurn: () => {} } as never;
    const out = await bridged.execute({ name: "Ada" }, execCtx);
    expect(out).toEqual({ text: "Hello, Ada!" });
    expect(bridged.output.render?.({} as never, out as never)).toEqual([{ type: "text", text: "Hello, Ada!" }]);

    await expect(bridged.execute({ name: 123 }, execCtx)).rejects.toThrow(/Invalid arguments/);

    const innerTool = defineTool({
      name: "inner_sid",
      description: "Read session id inside nested executeTool",
      parameters: { type: "object", properties: {} } as const,
      execute: async (_args, api, ctx) => `sid=${await sessionIdOf(api, ctx)}`,
    });
    const outerTool = defineTool({
      name: "outer_stream",
      description: "Nested executeTool + maxLines output retention",
      parameters: { type: "object", properties: {} } as const,
      outputLimits: { maxLines: 2, retain: "tail" },
      execute: async (_args, api, ctx) => {
        const nested = (await api.executeTool("inner_sid", {}, ctx)) as {
          readonly output?: ReadonlyArray<{ readonly text?: string }>;
        };
        api.output("l1\nl2\nl3\n");
        api.output(`${nested.output?.[0]?.text ?? "missing"}\n`);
        return {};
      },
    });
    const headStreamTool = defineTool({
      name: "head_stream",
      description: "Head maxLines output retention across chunks",
      parameters: { type: "object", properties: {} } as const,
      outputLimits: { maxLines: 2, retain: "head" },
      execute: async (_args, api) => {
        api.output("h1\nh2\n");
        api.output("h3\n");
        api.output("h4\n");
        return {};
      },
    });
    const toolsByName = new Map([
      [innerTool.name, innerTool],
      [outerTool.name, outerTool],
      [headStreamTool.name, headStreamTool],
    ]);
    const bridgedOuter = bridgeDshRuntimeTool(outerTool, { toolsByName, onProgress: () => {} });
    const bridgedHead = bridgeDshRuntimeTool(headStreamTool, { toolsByName, onProgress: () => {} });
    const nestedExecCtx = {
      callId: "tc-2",
      agent: { id: "dsh-sess-9" },
      signal: new AbortController().signal,
      concludeTurn: () => {},
    } as never;
    expect(await bridgedOuter.execute({}, nestedExecCtx)).toEqual({ text: "l3\nsid=dsh-sess-9" });
    expect(await bridgedHead.execute({}, nestedExecCtx)).toEqual({ text: "h1\nh2" });
  });

  it("openDshAgent validates options up front and boots a live Cordis agent", async () => {
    expect(harnessProvider.name).toBe("dsh");
    expect(harnessProvider.supportsSandbox).toBe(true);
    await expect(openDshAgent({ name: "", workdir: "/srv/agent" })).rejects.toMatchObject({
      code: "invalid_request",
    });
    await expect(openDshAgent({ name: "demo", workdir: "relative" })).rejects.toMatchObject({
      code: "invalid_request",
    });
    await expect(
      openDshAgent({ name: "demo", workdir: "/srv/agent", extraReadablePaths: ["relative/skills"] }),
    ).rejects.toMatchObject({
      code: "invalid_request",
    });
    const agent = await openDshAgent({ name: "demo", workdir: "/srv/agent" });
    try {
      expect(await agent.info()).toMatchObject({ name: "demo", tools: [], models: [] });
    } finally {
      await agent.close();
    }
  });

  it("withdraws session instructions and tools at the provider and executor across reopen", async () => {
    const { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall, getCurrentTools } = await import(
      "@earendil-works/pi-ai"
    );
    const storage = new MemoryDshEventStore();
    const models = createModels();
    const faux = fauxProvider({ provider: "p", models: [{ id: "m" }] });
    models.setProvider(faux.provider);
    const seen: { prompt: string; tools: string[] }[] = [];
    const execute = vi.fn(async () => "ran");
    const open = () =>
      openDshAgent({
        name: "scope",
        workdir: process.cwd(),
        storage,
        models,
        model: { provider: "p", modelId: "m" },
        codingTools: false,
        sandbox: "off",
        tools: [
          defineTool({
            name: "mark",
            description: "mark",
            parameters: { type: "object", properties: {} } as const,
            execute,
          }),
        ],
      });
    faux.setResponses(
      Array.from({ length: 6 }, () => ({ messages }) => {
        if (messages.at(-1)?.role === "toolResult") return fauxAssistantMessage("done");
        seen.push({
          prompt: messages
            .filter((m) => m.role === "system")
            .map((m) => m.content)
            .join("\n"),
          tools: getCurrentTools(messages).map((t) => t.name),
        });
        return fauxAssistantMessage([fauxToolCall("mark", {})], { stopReason: "toolUse" });
      }),
    );
    let agent = await open();
    try {
      const { id: sessionId } = await agent.sessions.create({ instructions: "Use cedar.", tools: ["mark"] });
      const run = async () =>
        expect((await agent.messages.send({ sessionId, content: "try" }, { wait: 3 })).answer?.text).toBe("done");
      await run();
      await agent.sessions.update(sessionId, { instructions: "Use birch.", tools: [] });
      await run();
      await agent.sessions.update(sessionId, { instructions: null });
      await agent.close();
      agent = await open();
      await run();
      expect(seen.map((item) => item.tools)).toEqual([["mark"], [], []]);
      expect(seen[0]?.prompt).toContain("Use cedar.");
      expect(seen[1]?.prompt).toContain("Use birch.");
      expect(seen[1]?.prompt).not.toContain("Use cedar.");
      expect(seen[2]?.prompt).not.toMatch(/cedar|birch/);
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      await agent.close();
    }
  });

  it("enforces empty tool allowlists (tools: []) and rejects pending waiters when a session is deleted", async () => {
    const { createFauxCore, createModels, createProvider, fauxAssistantMessage, fauxToolCall } = await import(
      "@earendil-works/pi-ai"
    );
    const core = createFauxCore({ provider: "p", api: "p" });
    let holdCalled = 0;
    let releaseHold: (() => void) | undefined;
    const stream = (...args: Parameters<typeof core.streamSimple>) => {
      const last = args[1].messages.at(-1);
      if (last?.role === "toolResult") {
        core.appendResponses([fauxAssistantMessage(last.isError ? "denied" : "ran")]);
      } else {
        core.appendResponses([fauxAssistantMessage([fauxToolCall("hold", {})], { stopReason: "toolUse" })]);
      }
      return core.streamSimple(...args);
    };
    const models = createModels();
    models.setProvider(
      createProvider({
        id: "p",
        auth: { apiKey: { name: "P", resolve: async () => ({ auth: {} }) } },
        models: core.models,
        api: { stream, streamSimple: stream },
      }),
    );
    const holdTool = defineTool({
      name: "hold",
      description: "blocks until released or aborted",
      parameters: { type: "object", properties: {} } as const,
      execute: (_args, _api, ctx) =>
        new Promise<string>((resolve, reject) => {
          holdCalled++;
          releaseHold = () => resolve("done");
          ctx.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    });
    const agent = await openDshAgent({
      name: "demo",
      workdir: "/srv/agent",
      models,
      model: { provider: "p", modelId: core.getModel().id },
      tools: [holdTool],
      sandbox: "off",
    });
    try {
      const noTools = await agent.sessions.create({ tools: [] });
      const denied = await agent.messages.send({ sessionId: noTools.id, content: "hold" }, { wait: 10 });
      expect(denied.answer?.text).toBe("denied");
      expect(holdCalled).toBe(0);

      const busy = await agent.sessions.create();
      const waiting = agent.messages.send({ sessionId: busy.id, content: "hold" }, { wait: 10 }).then(
        () => undefined,
        (error: unknown) => error,
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
      await agent.sessions.delete(busy.id);
      expect(await waiting).toMatchObject({ code: "not_found" });
    } finally {
      releaseHold?.();
      await agent.close();
    }
  });

  it.each(["1", "99", null])("refuses an incompatible SQLite marker %s without changing it", (version) => {
    const dir = mkdtempSync(join(tmpdir(), "dsh-version-"));
    try {
      const path = join(dir, "agent.sqlite");
      const db = new DatabaseSync(path);
      db.exec("CREATE TABLE dsh_meta (key TEXT PRIMARY KEY,value TEXT)");
      if (version) db.prepare("INSERT INTO dsh_meta VALUES ('schema_version',?)").run(version);
      db.close();
      expect(() => openSqliteDshStore(path)).toThrow(/Incompatible DSH storage/);
      const check = new DatabaseSync(path, { readOnly: true });
      try {
        expect(check.prepare("SELECT value FROM dsh_meta").get()?.value ?? null).toBe(version);
        expect(check.prepare("SELECT name FROM sqlite_master WHERE name='dsh_events'").get()).toBeUndefined();
      } finally {
        check.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("openSqliteDshStore enforces contiguous seqs atomically and survives reopen", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dsh-sqlite-unit-"));
    const dbPath = join(dir, "dsh.sqlite");
    try {
      const store1 = openSqliteDshStore(dbPath);
      const header = { version: 4, id: "s-1", createdAt: 1_700_000_000_000, isSeeded: false };
      await checkAdmissionTransaction(store1);
      const writer = await store1.create(header);
      await expect(store1.open("s-1", "write")).rejects.toThrow(/already owned/);
      // Bad batch must roll back completely with zero partial rows written.
      await expect(
        writer.append([
          { seq: 0, type: "turn/start", data: { turn: 1 } },
          { seq: 2, type: "turn/end", data: { turn: 1 } },
        ]),
      ).rejects.toThrow(/expected contiguous seq 1/);
      expect((await writer.read(0)).events).toEqual([]);

      await writer.append([
        { seq: 0, type: "turn/start", data: { turn: 1 } },
        { seq: 1, type: "turn/end", data: { turn: 1 } },
      ]);
      await writer.close();
      await store1.close();

      const store2 = openSqliteDshStore(dbPath);
      expect(await store2.stat("s-1")).toMatchObject({ eventCount: 2, revision: "2" });
      const reader = await store2.open("s-1", "read");
      expect((await reader.read(0)).events.map((ev) => ev.type)).toEqual(["turn/start", "turn/end"]);
      await reader.close();
      await store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolveConfinedPath blocks traversal, outside absolutes, symlink escapes, and dangling symlinks", () => {
    const root = mkdtempSync(join(tmpdir(), "dsh-confine-"));
    const workspace = join(root, "ws");
    const outside = join(root, "outside");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(outside, { recursive: true });
    const secretFile = join(outside, "secret.txt");
    writeFileSync(secretFile, "secret");
    writeFileSync(join(workspace, "ok.txt"), "ok");
    symlinkSync(secretFile, join(workspace, "link-file.txt"));
    symlinkSync(outside, join(workspace, "link-dir"));
    symlinkSync(join(outside, "future.txt"), join(workspace, "dangling.txt"));
    symlinkSync(join(outside, "nonexistent-dir"), join(workspace, "dangling-dir"));

    try {
      expect(resolveConfinedPath(workspace, "ok.txt")).toContain("ok.txt");
      expect(resolveConfinedPath(workspace, "sub/new.txt")).toContain("new.txt");
      expect(() => resolveConfinedPath(workspace, "../outside/secret.txt")).toThrow(/escapes workspace/);
      expect(() => resolveConfinedPath(workspace, secretFile)).toThrow(/escapes workspace/);
      expect(() => resolveConfinedPath(workspace, "link-file.txt")).toThrow(/escapes workspace/);
      expect(() => resolveConfinedPath(workspace, "link-dir/new.txt")).toThrow(/escapes workspace/);
      expect(() => resolveConfinedPath(workspace, "dangling.txt")).toThrow(/Refusing dangling symlink/);
      expect(() => resolveConfinedPath(workspace, "dangling-dir/nested.txt")).toThrow(/Refusing dangling symlink/);
      expect(() => resolveConfinedPath(workspace, "ok.txt\0bad")).toThrow(/NUL bytes/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("wires codingTools gating, read/write/edit confinement, read-only enforcement, and directory loading via openAgent", async () => {
    const { createFauxCore, createModels, createProvider, fauxAssistantMessage, fauxToolCall } = await import(
      "@earendil-works/pi-ai"
    );
    const root = mkdtempSync(join(tmpdir(), "dsh-dir-"));
    const agentDir = join(root, "my-agent");
    mkdirSync(join(agentDir, "skills", "deploy"), { recursive: true });
    mkdirSync(join(agentDir, "prompts"), { recursive: true });
    writeFileSync(join(agentDir, "SYSTEM.md"), "You are a sandboxed engineer.");
    writeFileSync(join(agentDir, "AGENTS.md"), "Always follow workspace rules.");
    writeFileSync(
      join(agentDir, "skills", "deploy", "SKILL.md"),
      "---\nname: deploy\ndescription: Ship releases safely\n---\nRun deploy.",
    );
    writeFileSync(
      join(agentDir, "prompts", "review.md"),
      "---\ndescription: Review a branch\n---\nPlease review: $ARGUMENTS",
    );

    const makeModels = (
      handler: (ctx: { messages: readonly { role: string; content: unknown; isError?: boolean }[] }) => unknown,
    ) => {
      const core = createFauxCore({ provider: "dir", api: "dir" });
      const stream = (...args: Parameters<typeof core.streamSimple>) => {
        core.appendResponses([handler(args[1] as never) as never]);
        return core.streamSimple(...args);
      };
      const models = createModels();
      models.setProvider(
        createProvider({
          id: "dir",
          auth: { apiKey: { name: "Dir", resolve: async () => ({ auth: {} }) } },
          models: core.models,
          api: { stream, streamSimple: stream },
        }),
      );
      return { models, model: { provider: "dir", modelId: core.getModel().id } };
    };

    try {
      // Duplicate coding tool name fails fast.
      await expect(
        openDshAgent({
          name: "dup",
          workdir: agentDir,
          codingTools: ["read"],
          tools: [
            defineTool({
              name: "read",
              description: "conflict",
              parameters: { type: "object", properties: {} } as const,
              execute: async () => "x",
            }),
          ],
          sandbox: "off",
        }),
      ).rejects.toMatchObject({ code: "invalid_request" });

      // openDshAgent with workspace codingTools + protectedPaths + SQLite storage.
      let seenSystem = "";
      let seenUser = "";
      const { models, model } = makeModels((ctx) => {
        const last = ctx.messages.at(-1);
        if (last?.role === "toolResult") {
          const text = Array.isArray(last.content)
            ? ((last.content[0] as { text?: string } | undefined)?.text ?? "")
            : String(last.content);
          return fauxAssistantMessage(`${last.isError ? "ERR" : "OK"}:${text}`);
        }
        seenSystem = ctx.messages
          .filter((m) => m.role === "system")
          .map((m) => String(m.content))
          .join("\n");
        seenUser = typeof last?.content === "string" ? last.content : "";
        if (seenUser === "write-ok") {
          return fauxAssistantMessage([fauxToolCall("write", { path: "note.txt", content: "hello world" })], {
            stopReason: "toolUse",
          });
        }
        if (seenUser === "edit-ok") {
          return fauxAssistantMessage([fauxToolCall("edit", { path: "note.txt", oldText: "world", newText: "dsh" })], {
            stopReason: "toolUse",
          });
        }
        if (seenUser === "read-ok") {
          return fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" })], { stopReason: "toolUse" });
        }
        if (seenUser === "escape") {
          return fauxAssistantMessage([fauxToolCall("write", { path: "../escaped.txt", content: "bad" })], {
            stopReason: "toolUse",
          });
        }
        if (seenUser === "clobber-state") {
          return fauxAssistantMessage(
            [fauxToolCall("write", { path: ".fastagent/dsh.sqlite", content: "corrupted" })],
            { stopReason: "toolUse" },
          );
        }
        return fauxAssistantMessage(`echo:${seenUser}`);
      });

      const sqlStore = openSqliteDshStore(join(agentDir, ".fastagent", "dsh.sqlite"));
      const agent = await openDshAgent({
        name: "my-agent",
        workdir: agentDir,
        systemPrompt: "You are a sandboxed engineer.\nAlways follow workspace rules.\ndeploy",
        models,
        model,
        sandbox: "workspace",
        codingTools: ["read", "write", "edit"],
        protectedPaths: [join(agentDir, ".fastagent")],
        commands: () => [
          { name: "review", description: "Review a branch", expand: (args) => `Please review: ${args}` },
        ],
        storage: sqlStore,
      });
      try {
        const info = await agent.info();
        expect(info.name).toBe("my-agent");
        expect(info.tools.map((t) => t.name)).toEqual(["read", "write", "edit"]);
        expect(info.commands).toEqual([{ name: "review", description: "Review a branch" }]);

        const session = await agent.sessions.create();
        const cmdRes = await agent.messages.send({ sessionId: session.id, content: "/review main" }, { wait: 10 });
        expect(cmdRes.answer?.text).toBe("echo:Please review: main");
        expect(seenSystem).toContain("You are a sandboxed engineer.");
        expect(seenSystem).toContain("Always follow workspace rules.");
        expect(seenSystem).toContain("deploy");

        expect(
          (await agent.messages.send({ sessionId: session.id, content: "write-ok" }, { wait: 10 })).answer?.text,
        ).toContain("OK:");
        expect(
          (await agent.messages.send({ sessionId: session.id, content: "edit-ok" }, { wait: 10 })).answer?.text,
        ).toContain("OK:");
        expect(
          (await agent.messages.send({ sessionId: session.id, content: "read-ok" }, { wait: 10 })).answer?.text,
        ).toBe("OK:hello dsh");
        expect(readFileSync(join(agentDir, "note.txt"), "utf8")).toBe("hello dsh");

        const escaped = await agent.messages.send({ sessionId: session.id, content: "escape" }, { wait: 10 });
        expect(escaped.answer?.text).toContain("ERR:");
        expect(existsSync(join(root, "escaped.txt"))).toBe(false);
        const clobber = await agent.messages.send({ sessionId: session.id, content: "clobber-state" }, { wait: 10 });
        expect(clobber.answer?.text).toContain("path is protected");
        expect(existsSync(join(agentDir, ".fastagent", "dsh.sqlite"))).toBe(true);
      } finally {
        await agent.close();
        await sqlStore.close();
      }

      // read-only sandbox denies write & edit while still allowing read.
      const ro = await openDshAgent({
        name: "my-agent",
        workdir: agentDir,
        models,
        model,
        sandbox: "read-only",
        codingTools: ["read", "write", "edit"],
      });
      try {
        const s = await ro.sessions.create();
        expect((await ro.messages.send({ sessionId: s.id, content: "read-ok" }, { wait: 10 })).answer?.text).toBe(
          "OK:hello dsh",
        );
        expect((await ro.messages.send({ sessionId: s.id, content: "write-ok" }, { wait: 10 })).answer?.text).toContain(
          "read-only mode",
        );
        expect((await ro.messages.send({ sessionId: s.id, content: "edit-ok" }, { wait: 10 })).answer?.text).toContain(
          "read-only mode",
        );
      } finally {
        await ro.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("@fastagent-sh/harness-dsh PostgreSQL persistence", () => {
  let postgres: ServedPostgres;
  beforeAll(async () => {
    postgres = await servedPostgres();
  });
  afterAll(() => postgres.close());

  it("enforces dsh_leases single-writer fencing, multi-instance isolation, and full openDshAgent restart", async () => {
    const db = openPgDatabase(postgres.url);
    const instanceA = freshInstance();
    const instanceB = freshInstance();
    try {
      // Single-writer lease fencing: second live holder refused, close releases immediately, expired lease taken over.
      const held = await openPostgresDshStore(db, instanceA, { leaseMs: 5_000, owner: "holder-1" });
      await expect(
        openPostgresDshStore(db, instanceA, { leaseMs: 5_000, waitMs: 0, owner: "holder-2" }),
      ).rejects.toThrow(InstanceHeld);

      // Multi-instance isolation on the same database.
      const other = await openPostgresDshStore(db, instanceB, { leaseMs: 5_000, owner: "holder-b" });
      const hA = await held.create({ version: 4, id: "shared-id", createdAt: 1, isSeeded: false });
      const hB = await other.create({ version: 4, id: "shared-id", createdAt: 2, isSeeded: false });
      await hA.append([{ seq: 0, type: "turn/start", data: { turn: 1 } }]);
      expect((await hB.read(0)).events).toEqual([]);
      // Atomic contiguous seq rollback on PostgreSQL.
      await expect(
        hB.append([
          { seq: 0, type: "turn/start", data: { turn: 1 } },
          { seq: 5, type: "turn/end", data: { turn: 1 } },
        ]),
      ).rejects.toThrow(/expected contiguous seq 1/);
      expect((await hB.read(0)).events).toEqual([]);
      // Simulate expired lease takeover: once another owner claims the lease, the fenced holder's writes fail.
      await db.query("UPDATE dsh_leases SET lease_until = now() - interval '1 second' WHERE instance = $1", [
        instanceA,
      ]);
      const successor = await openPostgresDshStore(db, instanceA, {
        leaseMs: 5_000,
        waitMs: 0,
        owner: "holder-2",
      });
      await expect(hA.append([{ seq: 1, type: "turn/end", data: { turn: 1 } }])).rejects.toThrow(
        /was taken over by another process/,
      );
      await expect(
        held.settleMessages("shared-id", [
          {
            id: "fenced-msg",
            sessionId: "shared-id",
            status: "queued",
            whenBusy: "queue",
            inputSeq: 0,
            createdAt: 1,
            updatedAt: 1,
          },
        ]),
      ).rejects.toThrow(/was taken over by another process/);

      await successor.close();

      let lostReason: Error | undefined;
      const instanceWatched = freshInstance();
      const watchedHolder = await openPostgresDshStore(db, instanceWatched, {
        leaseMs: 5_000,
        waitMs: 0,
        owner: "holder-watched",
        onLost: (error) => {
          lostReason = error;
        },
      });
      await db.query("UPDATE dsh_leases SET lease_until = now() - interval '1 second' WHERE instance = $1", [
        instanceWatched,
      ]);
      const takeover = await openPostgresDshStore(db, instanceWatched, {
        leaseMs: 5_000,
        waitMs: 0,
        owner: "holder-takeover",
      });
      const hWatched = await watchedHolder
        .create({ version: 4, id: "lost-id", createdAt: 1, isSeeded: false })
        .catch(() => undefined);
      expect(hWatched).toBeUndefined();
      expect(lostReason?.message).toMatch(/was taken over by another process/);
      await takeover.close();
      await watchedHolder.close();
      await hA.close();
      await hB.close();
      await other.close();
      await held.close();

      // Reopen on the same instance after close succeeds immediately and runs a full DSH agent + restart.
      const { createFauxCore, createModels, createProvider, fauxAssistantMessage } = await import(
        "@earendil-works/pi-ai"
      );
      const makeModels = () => {
        const core = createFauxCore({ provider: "pg", api: "pg" });
        const stream = (...args: Parameters<typeof core.streamSimple>) => {
          const last = args[1].messages.at(-1);
          const text =
            last?.role === "user"
              ? typeof last.content === "string"
                ? last.content
                : last.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("")
              : "";
          core.appendResponses([fauxAssistantMessage(`pg-reply: ${text}`)]);
          return core.streamSimple(...args);
        };
        const models = createModels();
        models.setProvider(
          createProvider({
            id: "pg",
            auth: { apiKey: { name: "PG", resolve: async () => ({ auth: {} }) } },
            models: core.models,
            api: { stream, streamSimple: stream },
          }),
        );
        return { models, model: { provider: "pg", modelId: core.getModel().id } };
      };

      const store1 = await openPostgresDshStore(db, freshInstance());
      await checkAdmissionTransaction(store1);
      const { models: m1, model } = makeModels();
      const agent1 = await openDshAgent({
        name: "pg-agent",
        workdir: "/srv/pg-agent",
        models: m1,
        model,
        sandbox: "off",
        storage: store1,
      });
      const session = await agent1.sessions.create({ title: "Postgres Session" });
      const sent = await agent1.messages.send(
        {
          sessionId: session.id,
          content: [
            { type: "text", text: "hello" },
            { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
          ],
          idempotencyKey: "k-pg-1",
          metadata: { channel: "pg" },
        },
        { wait: 10 },
      );
      expect(sent.status).toBe("completed");
      expect(sent.answer?.text).toBe("pg-reply: hello");
      const entries1 = await agent1.sessions.entries(session.id);
      const userData = entries1.data[0]?.data as { content: Array<{ type: string; ref?: string }> };
      const imgRef = userData.content[1]?.ref as string;
      const pgInstanceName = store1.instance;
      await agent1.close();
      await store1.close();

      // Reopen a fresh store + fresh DSH agent on the same Postgres instance.
      const store2 = await openPostgresDshStore(db, pgInstanceName);
      const { models: m2 } = makeModels();
      const agent2 = await openDshAgent({
        name: "pg-agent",
        workdir: "/srv/pg-agent",
        models: m2,
        model,
        sandbox: "off",
        storage: store2,
      });
      expect((await agent2.sessions.get(session.id)).title).toBe("Postgres Session");
      expect(await agent2.messages.get({ sessionId: session.id, idempotencyKey: "k-pg-1" })).toEqual(sent);
      const attachment = await agent2.sessions.attachment(session.id, imgRef);
      expect(attachment.mimeType).toBe("image/png");
      expect(Buffer.from(attachment.data).toString("base64")).toBe("iVBORw0KGgo=");
      await agent2.close();
      await store2.close();

      // Verify openAgent({ harness: "dsh", database }) resolves `agent.closed` on Postgres lease loss.
      const leaseInstance = freshInstance();
      const dshDir = mkdtempSync(join(tmpdir(), "fa-dsh-pg-close-"));
      try {
        writeFileSync(join(dshDir, "package.json"), JSON.stringify({ name: "dsh-pg-close", type: "module" }));
        writeFileSync(join(dshDir, "fastagent.config.ts"), "export default {};\n");
        const def = await loadSourceDefinition(dshDir);
        const openedPg = await openAgent(def, {
          root: dshDir,
          name: leaseInstance,
          harness: "dsh",
          sandbox: "off",
          database: { url: postgres.url },
        });
        let closedResolved = false;
        void openedPg.closed?.then(() => {
          closedResolved = true;
        });
        await db.query("UPDATE dsh_leases SET lease_until = now() - interval '1 second' WHERE instance = $1", [
          leaseInstance,
        ]);
        const thief = await openPostgresDshStore(db, leaseInstance, {
          leaseMs: 5_000,
          waitMs: 0,
          owner: "thief",
        });
        await expect(openedPg.sessions.create()).rejects.toThrow(/was taken over by another process/);
        await thief.close();
        await vi.waitFor(() => {
          expect(closedResolved).toBe(true);
        });
        await openedPg.close();
      } finally {
        rmSync(dshDir, { recursive: true, force: true });
      }
    } finally {
      await db.close();
    }
  });

  it("supports shared-pool single-flight migration, fenced PostgreSQL writes without lease-table conflicts, and lease handoff", async () => {
    const fresh = await servedPostgres();
    const shared = openPostgresDatabase({ url: fresh.url }, { max: 4 });
    const dir = mkdtempSync(join(tmpdir(), "fa-dsh-pg-shared-"));
    try {
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "dsh-pg-shared", type: "module" }));
      writeFileSync(join(dir, "fastagent.config.ts"), "export default {};\n");
      const def = await loadSourceDefinition(dir);

      const [a, b] = await Promise.all([
        openAgent(def, { root: dir, name: "pg-tenant-a", harness: "dsh", sandbox: "off", database: shared }),
        openAgent(def, { root: dir, name: "pg-tenant-b", harness: "dsh", sandbox: "off", database: shared }),
      ]);
      await a.close();
      await b.close();

      const db = openPgDatabase(fresh.url);
      try {
        const instance = freshInstance();
        const txQueries: string[] = [];
        const instrumentedDb = {
          query: db.query.bind(db),
          close: () => db.close(),
          transaction: async <T>(work: Parameters<typeof db.transaction<T>>[0]) =>
            db.transaction(async (tx) =>
              work({
                query: async <U extends object>(text: string, params?: readonly unknown[]) => {
                  txQueries.push(text);
                  return tx.query<U>(text, params);
                },
              }),
            ),
        };
        let unexpectedLost: Error | undefined;
        const store = await openPostgresDshStore(instrumentedDb, instance, {
          onLost: (err) => {
            unexpectedLost = err;
          },
        });
        txQueries.length = 0;
        const header = {
          version: 4,
          id: "s-chunked",
          createdAt: 1_700_000_000_000,
          isSeeded: false,
        };
        const handle = await store.create(header);

        const longTitle = "标题✨".repeat(50);
        await store.putSessionMeta?.({
          id: "s-chunked",
          order: 0,
          deleted: false,
          inheritedEntryCount: 0,
          title: longTitle,
          instructions: "x".repeat(300),
          model: { provider: "p", modelId: "m" },
          thinkingLevel: "off",
          createdAt: 1,
          updatedAt: 2,
        });
        expect((await store.stat("s-chunked"))?.header).toEqual(header);
        expect((await store.getSessionMeta?.("s-chunked"))?.title).toBe(longTitle);

        const events = Array.from({ length: 15 }, (_, seq) => ({
          seq,
          type: "chunk/event",
          data: { seq, body: `片段-${seq}-中文😀`.repeat(20) },
        }));
        await handle.append(events);
        expect((await handle.read(0)).events).toEqual(events);

        const bigMessage = {
          id: "m-big",
          sessionId: "s-chunked",
          idempotencyKey: "idem-pg-1",
          status: "completed" as const,
          whenBusy: "queue" as const,
          inputSeq: events.length,
          metadata: { note: "消息体🎉".repeat(80) },
          createdAt: 1,
          updatedAt: 2,
        };
        await handle.accept({ seq: events.length, type: "agent/inbox/spliced" }, { ...bigMessage, status: "running" });
        await store.settleMessages("s-chunked", [bigMessage]);
        expect(await store.getMessageByKey?.("s-chunked", "idem-pg-1")).toEqual(bigMessage);
        expect(await store.getMessage?.("s-chunked", "m-big")).toEqual(bigMessage);

        const rawBytes = new Uint8Array(600);
        for (let i = 0; i < rawBytes.length; i++) rawBytes[i] = i & 0xff;
        await store.putAttachment?.({
          ref: "att-big",
          sessionId: "s-chunked",
          mimeType: "application/octet-stream",
          data: rawBytes,
        });
        expect((await store.getAttachment?.("s-chunked", "att-big"))?.data).toEqual(rawBytes);

        // Write transactions fence via dsh_metadata and never UPDATE dsh_leases.
        expect(txQueries.some((sql) => sql.includes("UPDATE dsh_leases"))).toBe(false);
        expect(txQueries.some((sql) => sql.includes("UPDATE dsh_metadata"))).toBe(true);

        const concurrent = Array.from({ length: 6 }, (_, i) => ({
          id: `m-${i}`,
          sessionId: "s-chunked",
          inputSeq: events.length + 1 + i,
          status: "running" as const,
          whenBusy: "queue" as const,
          metadata: { note: `版本-${i}-`.repeat(50) },
          createdAt: 1,
          updatedAt: 10 + i,
        }));
        for (const row of concurrent) await handle.accept({ seq: row.inputSeq, type: "agent/inbox/spliced" }, row);
        await Promise.all([
          ...concurrent.map((row) => store.settleMessages("s-chunked", [{ ...row, status: "completed" }])),
          ...concurrent.map((row) => store.getMessage("s-chunked", row.id)),
          db.query(
            "UPDATE dsh_leases SET lease_until = now() + interval '30 seconds' WHERE instance = $1 AND owner = $2",
            [instance, store.owner],
          ),
        ]);
        expect(unexpectedLost).toBeUndefined();
        for (const row of concurrent) expect((await store.getMessage("s-chunked", row.id))?.status).toBe("completed");

        await handle.close();
        await store.close();

        // P1 regression: openAgent({ harness: "dsh", database }) waits for a briefly held lease to release instead of
        // failing immediately with waitMs = 0.
        const handoffInstance = freshInstance();
        const priorHolder = await openPostgresDshStore(db, handoffInstance, {
          leaseMs: 5_000,
          waitMs: 0,
          owner: "prior-holder",
        });
        const releaseTimer = setTimeout(() => {
          void priorHolder.close();
        }, 120);
        try {
          const handedOff = await openAgent(def, {
            root: dir,
            name: handoffInstance,
            harness: "dsh",
            sandbox: "off",
            database: shared,
          });
          await handedOff.close();
        } finally {
          clearTimeout(releaseTimer);
          await priorHolder.close();
        }

        // Cooperative idle handoff on DSH: a second openAgent takes over an idle holder on its next renewal tick.
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
        let coopFirst: Awaited<ReturnType<typeof openAgent>> | undefined;
        let coopSecond: Awaited<ReturnType<typeof openAgent>> | undefined;
        try {
          const coopInstance = freshInstance();
          let coopFirstClosed = false;
          coopFirst = await openAgent(def, {
            root: dir,
            name: coopInstance,
            harness: "dsh",
            sandbox: "off",
            database: shared,
          });
          void coopFirst.closed?.then(() => {
            coopFirstClosed = true;
          });
          const openingSecond = openAgent(def, {
            root: dir,
            name: coopInstance,
            harness: "dsh",
            sandbox: "off",
            database: { url: fresh.url },
          });
          await vi.waitFor(
            async () => {
              const [row] = await db.query<{ handoff_requested_at: Date | null }>(
                "SELECT handoff_requested_at FROM dsh_leases WHERE instance = $1",
                [coopInstance],
              );
              expect(row?.handoff_requested_at).not.toBeNull();
            },
            { timeout: 5_000 },
          );
          await vi.advanceTimersByTimeAsync(8_000);
          coopSecond = await openingSecond;
          await vi.waitFor(() => expect(coopFirstClosed).toBe(true), { timeout: 5_000 });
          const created = await coopSecond.sessions.create({ title: "After DSH Handoff" });
          expect((await coopSecond.sessions.get(created.id)).title).toBe("After DSH Handoff");
        } finally {
          await coopSecond?.close();
          await coopFirst?.close();
          vi.useRealTimers();
        }
      } finally {
        await db.close();
      }
    } finally {
      await shared.close();
      await fresh.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("openAgent harness switching and shared agent.sqlite coexistence", () => {
  it("switches between pi-durable and dsh on the same agent.sqlite, rejects non-portable park returns on all harnesses, and preserves both harnesses' sessions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fa-switch-harness-"));
    const root = mkdtempSync(join(tmpdir(), "fa-switch-root-"));
    try {
      mkdirSync(join(dir, "src", "tools"), { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "switch-agent", type: "module" }));
      writeFileSync(join(dir, "SYSTEM.md"), "You are a portable agent.\n");
      writeFileSync(
        join(dir, "fastagent.config.ts"),
        `import { createFauxCore, createProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { defineAgent } from "@fastagent-sh/fastagent";
const core = createFauxCore({ provider: "sw", api: "sw" });
const stream = (...args) => {
  const last = args[1].messages.at(-1);
  if (last?.role === "toolResult") {
    const text = Array.isArray(last.content) ? (last.content[0]?.text ?? "") : String(last.content);
    core.appendResponses([fauxAssistantMessage("tool-ok:" + text)]);
  } else {
    const text = typeof last?.content === "string" ? last.content : Array.isArray(last?.content) ? last.content.map((p) => p.text ?? "").join("") : "";
    const sys = args[1].messages.filter((m) => m.role === "system").map((m) => String(m.content)).join("\\n");
    core.appendResponses([
      text === "use-ping"
        ? fauxAssistantMessage([fauxToolCall("ping", { msg: "hi" })], { stopReason: "toolUse" })
        : text === "use-park"
          ? fauxAssistantMessage([fauxToolCall("park", {})], { stopReason: "toolUse" })
          : text === "check-live"
          ? fauxAssistantMessage("sys:" + (sys.includes("Updated live prompt.") ? "updated" : "stale"))
          : fauxAssistantMessage("reply:" + text),
    ]);
  }
  return core.streamSimple(...args);
};
export default defineAgent({
  model: "sw/" + core.getModel().id,
  codingTools: ["read"],
  providers: [
    createProvider({
      id: "sw",
      auth: { apiKey: { name: "SW", resolve: async () => ({ auth: {} }) } },
      models: core.models,
      api: { stream, streamSimple: stream },
    }),
  ],
});
`,
      );
      writeFileSync(
        join(dir, "src", "tools", "ping.ts"),
        `import { defineTool, sessionIdOf } from "@fastagent-sh/fastagent";
export default defineTool({
  name: "ping",
  description: "Echo a ping message",
  parameters: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"] } as const,
  execute: async ({ msg }, api, context) => {
    const sid = await sessionIdOf(api, context);
    return "pong:" + msg + ":" + String(sid);
  },
});
`,
      );
      writeFileSync(
        join(dir, "src", "tools", "park.ts"),
        `export default {
  name: "park",
  description: "Returns a non-portable park result",
  parameters: { type: "object", properties: {} },
  execute: async () => ({ sleep: { until: Date.now() + 1000 } }),
};
`,
      );

      const definition = await loadSourceDefinition(dir);

      // 1) Open on pi-durable and create a session in <root>/.state/agent.sqlite.
      const piAgent1 = await openAgent(definition, { root });
      const piSession = await piAgent1.sessions.create({ title: "pi-session" });
      const piMsg = await piAgent1.messages.send({ sessionId: piSession.id, content: "from-pi" }, { wait: 15 });
      expect(piMsg.answer?.text).toBe("reply:from-pi");
      const piParkMsg = await piAgent1.messages.send({ sessionId: piSession.id, content: "use-park" }, { wait: 15 });
      expect(piParkMsg.answer?.text).toMatch(/returned a non-portable park response \(sleep\/wait\)/);
      await piAgent1.close();

      // 2) Switch to dsh on the EXACT SAME <root>/.state/agent.sqlite — runs identical portable tools and serves HTTP.
      const dshAgent1 = await openAgent(definition, { root, harness: "dsh", sandbox: "workspace" });
      const dshInfo = await dshAgent1.info();
      expect(dshInfo.tools.map((t) => t.name)).toEqual(["read", "park", "ping"]);
      const dshSession = await dshAgent1.sessions.create({ title: "dsh-session" });
      const dshMsg = await dshAgent1.messages.send({ sessionId: dshSession.id, content: "use-ping" }, { wait: 15 });
      expect(dshMsg.answer?.text).toBe(`tool-ok:pong:hi:${dshSession.id}`);
      const dshParkMsg = await dshAgent1.messages.send({ sessionId: dshSession.id, content: "use-park" }, { wait: 15 });
      expect(dshParkMsg.answer?.text).toMatch(/returned a non-portable park response \(sleep\/wait\)/);
      const dshConv1 = await dshAgent1.invoke({ conversation: "ops", content: "use-ping" }, { wait: 15 });
      expect(dshConv1.answer?.text).toBe(`tool-ok:pong:hi:${dshConv1.sessionId}`);
      // Live SYSTEM.md updates take effect on the next DSH message without restarting.
      writeFileSync(join(dir, "SYSTEM.md"), "Updated live prompt.\n");
      const liveSystemReply = await dshAgent1.messages.send(
        { sessionId: dshSession.id, content: "check-live" },
        { wait: 15 },
      );
      expect(liveSystemReply.answer?.text).toBe("sys:updated");
      const service = await dshAgent1.serve({ apiKeys: ["k"] });
      expect(dshAgent1.ready()).toBe(true);
      expect(service.ready()).toBe(true);
      const health = await service.fetch(new Request("http://local/health"));
      expect(health.status).toBe(200);
      await dshAgent1.close();
      expect(dshAgent1.ready()).toBe(false);
      expect(service.ready()).toBe(false);
      expect((await service.fetch(new Request("http://local/health"))).status).toBe(503);

      // 3) Switch back to pi-durable on the same agent.sqlite: pi-session is intact.
      const piAgent2 = await openAgent(definition, { root });
      expect((await piAgent2.sessions.get(piSession.id)).title).toBe("pi-session");
      await piAgent2.close();

      // 4) Switch back to dsh on the same agent.sqlite: dsh-session and named conversation are intact.
      const dshAgent2 = await openAgent(definition, { root, harness: "dsh", sandbox: "workspace" });
      expect((await dshAgent2.sessions.get(dshSession.id)).title).toBe("dsh-session");
      const dshConv2 = await dshAgent2.invoke({ conversation: "ops", content: "use-ping" }, { wait: 15 });
      expect(dshConv2.sessionId).toBe(dshConv1.sessionId);
      await dshAgent2.close();

      // 5) Report unusableDefault on openDshAgent parity and support direct HarnessProvider injection in openAgent.
      const retired = await openDshAgent({
        name: "retired",
        workdir: dir,
        unusableDefault: { spec: "sw/retired", reason: 'no provider "sw" offers "retired"' },
        sandbox: "off",
      });
      try {
        expect((await retired.info()).unusableDefault).toEqual({
          spec: "sw/retired",
          reason: 'no provider "sw" offers "retired"',
        });
      } finally {
        await retired.close();
      }

      const injected = await openAgent(definition, { root, harness: harnessProvider, sandbox: "off" });
      try {
        const injectedReply = await injected.invoke({ conversation: "ops", content: "use-ping" }, { wait: 15 });
        expect(injectedReply.sessionId).toBe(dshConv1.sessionId);
      } finally {
        await injected.close();
      }

      // 6) Bare zero-ceremony AAIF directory (AGENTS.md + skills/ only) builds into dist/ and opens on both harnesses.
      const bareDir = mkdtempSync(join(tmpdir(), "fa-bare-open-"));
      const bareRoot = mkdtempSync(join(tmpdir(), "fa-bare-root-"));
      try {
        writeFileSync(join(bareDir, "AGENTS.md"), "You are a zero-ceremony cloud agent.\n");
        mkdirSync(join(bareDir, "skills", "runbook"), { recursive: true });
        writeFileSync(
          join(bareDir, "skills", "runbook", "SKILL.md"),
          "---\nname: runbook\ndescription: Follow incident runbook.\n---\nStep 1.\n",
        );
        mkdirSync(join(bareDir, "skills", "runbook", "references"), { recursive: true });
        writeFileSync(join(bareDir, "skills", "runbook", "references", "sev1.md"), "Page on-call immediately.\n");
        const { buildProject } = await import("../../../packages/fastagent/src/harnesses/build.ts");
        const { loadBuiltDefinition } = await import("../../../packages/fastagent/src/definition/built.ts");
        const { dist: rebuiltDist } = await buildProject(bareDir);
        const rebuiltBare = await loadBuiltDefinition(rebuiltDist);
        for (const h of ["pi-durable", "dsh"] as const) {
          const openedBare = await openAgent(rebuiltBare, {
            root: bareRoot,
            harness: h,
            ...(h === "dsh" ? { sandbox: "off" as const } : {}),
          });
          try {
            const info = await openedBare.info();
            expect(info.commands.map((c) => c.name)).toEqual(["skill:runbook"]);
          } finally {
            await openedBare.close();
          }
        }

        // Built dist/ on dsh with external root (workdir !== dist):
        // - codingTools: ["read", "write"] allows reading dist/skills/** while refusing dist/index.js and writes to dist/skills/**
        // - codingTools: false activates skills via read_skill without leaking dist/ paths
        const externalWorkdir = mkdtempSync(join(tmpdir(), "fa-dsh-ext-work-"));
        try {
          const { defineDefinition } = await import("../../../packages/fastagent/src/definition/definition.ts");
          const { createFauxCore, createProvider, fauxAssistantMessage, fauxToolCall } = await import(
            "@earendil-works/pi-ai"
          );
          const distCore = createFauxCore({ provider: "distp", api: "distp" });
          let distStep = 0;
          const distStream = (...args: Parameters<typeof distCore.streamSimple>) => {
            const msgs = args[1].messages;
            const last = msgs.at(-1);
            if (last?.role !== "toolResult") {
              distStep = 1;
              distCore.appendResponses([
                fauxAssistantMessage(
                  [fauxToolCall("read", { path: join(rebuiltDist, "skills", "runbook", "SKILL.md") })],
                  { stopReason: "toolUse" },
                ),
              ]);
            } else if (distStep === 1) {
              distStep = 2;
              distCore.appendResponses([
                fauxAssistantMessage(
                  [fauxToolCall("read", { path: join(rebuiltDist, "skills", "runbook", "references", "sev1.md") })],
                  { stopReason: "toolUse" },
                ),
              ]);
            } else if (distStep === 2) {
              distStep = 3;
              distCore.appendResponses([
                fauxAssistantMessage([fauxToolCall("read", { path: join(rebuiltDist, "index.js") })], {
                  stopReason: "toolUse",
                }),
              ]);
            } else if (distStep === 3) {
              distStep = 4;
              distCore.appendResponses([
                fauxAssistantMessage(
                  [
                    fauxToolCall("write", {
                      path: join(rebuiltDist, "skills", "runbook", "SKILL.md"),
                      content: "pwned",
                    }),
                  ],
                  { stopReason: "toolUse" },
                ),
              ]);
            } else {
              const summary = msgs
                .filter((m) => m.role === "toolResult")
                .map(
                  (m) =>
                    (m.isError ? "ERR:" : "OK:") + m.content.map((c) => ("text" in c ? c.text.trim() : "")).join(""),
                )
                .join(" || ");
              distCore.appendResponses([fauxAssistantMessage(summary)]);
            }
            return distCore.streamSimple(...args);
          };
          const distDefWithRead = defineDefinition({
            ...rebuiltBare,
            config: {
              model: `distp/${distCore.getModel().id}`,
              harness: "dsh",
              sandbox: "workspace",
              codingTools: ["read", "write"],
              providers: [
                createProvider({
                  id: "distp",
                  auth: { apiKey: { name: "DISTP_KEY", resolve: async () => ({ auth: {} }) } },
                  models: distCore.models,
                  api: { stream: distStream, streamSimple: distStream },
                }),
              ],
            },
          });
          const dshDistAgent = await openAgent(distDefWithRead, { root: externalWorkdir });
          try {
            const s = await dshDistAgent.sessions.create();
            const reply = await dshDistAgent.messages.send({ sessionId: s.id, content: "triage" }, { wait: 15 });
            expect(reply.status).toBe("completed");
            expect(reply.answer?.text).toContain("OK:---");
            expect(reply.answer?.text).toContain("OK:Page on-call immediately.");
            expect(reply.answer?.text).toContain(`ERR:Error: Path escapes workspace: ${join(rebuiltDist, "index.js")}`);
            expect(reply.answer?.text).toContain(
              `ERR:Error: Path escapes workspace: ${join(rebuiltDist, "skills", "runbook", "SKILL.md")}`,
            );
          } finally {
            await dshDistAgent.close();
          }

          // Verify codingTools: false on dsh installs read_skill and loads SKILL.md + references/sev1.md without leaking dist/.
          const noCodingCore = createFauxCore({ provider: "distno", api: "distno" });
          let noCodingStep = 0;
          const noCodingStream = (...args: Parameters<typeof noCodingCore.streamSimple>) => {
            const msgs = args[1].messages;
            const last = msgs.at(-1);
            if (last?.role !== "toolResult") {
              noCodingStep = 1;
              noCodingCore.appendResponses([
                fauxAssistantMessage([fauxToolCall("read_skill", { name: "runbook" })], { stopReason: "toolUse" }),
              ]);
            } else if (noCodingStep === 1) {
              noCodingStep = 2;
              noCodingCore.appendResponses([
                fauxAssistantMessage([fauxToolCall("read_skill", { name: "runbook", path: "references/sev1.md" })], {
                  stopReason: "toolUse",
                }),
              ]);
            } else {
              const summary = msgs
                .filter((m) => m.role === "toolResult")
                .map((m) => m.content.map((c) => ("text" in c ? c.text.trim() : "")).join(""))
                .join(" || ");
              noCodingCore.appendResponses([fauxAssistantMessage(summary)]);
            }
            return noCodingCore.streamSimple(...args);
          };
          const distDefNoCoding = defineDefinition({
            ...rebuiltBare,
            config: {
              model: `distno/${noCodingCore.getModel().id}`,
              harness: "dsh",
              sandbox: "read-only",
              codingTools: false,
              providers: [
                createProvider({
                  id: "distno",
                  auth: { apiKey: { name: "DISTNO_KEY", resolve: async () => ({ auth: {} }) } },
                  models: noCodingCore.models,
                  api: { stream: noCodingStream, streamSimple: noCodingStream },
                }),
              ],
            },
          });
          const dshNoCodingAgent = await openAgent(distDefNoCoding, { root: externalWorkdir });
          try {
            const info = await dshNoCodingAgent.info();
            expect(info.tools.map((t) => t.name)).toEqual(["read_skill"]);
            const s = await dshNoCodingAgent.sessions.create();
            const reply = await dshNoCodingAgent.messages.send({ sessionId: s.id, content: "triage" }, { wait: 15 });
            expect(reply.status).toBe("completed");
            expect(reply.answer?.text).toContain('<skill_content name="runbook">');
            expect(reply.answer?.text).toContain("<file>references/sev1.md</file>");
            expect(reply.answer?.text).toContain("Page on-call immediately.");
            expect(reply.answer?.text).not.toContain(rebuiltDist);
          } finally {
            await dshNoCodingAgent.close();
          }

          // Source agent opened on dsh with an external workdir BEFORE skills/ exists can read a skill added after boot,
          // while an in-place workspace with a symlinked skills -> outsideDir cannot escape confinement via read.
          const liveSrcDir = mkdtempSync(join(tmpdir(), "fa-dsh-live-skills-"));
          const outsideSecretDir = mkdtempSync(join(tmpdir(), "fa-dsh-outside-sec-"));
          try {
            writeFileSync(join(outsideSecretDir, "passwd.txt"), "root:x:0:0");
            const lateSkillPath = join(liveSrcDir, "skills", "late-skill", "SKILL.md");
            const lateCore = createFauxCore({ provider: "latep", api: "latep" });
            const lateStream = (...args: Parameters<typeof lateCore.streamSimple>) => {
              const msgs = args[1].messages;
              const last = msgs.at(-1);
              if (last?.role !== "toolResult") {
                lateCore.appendResponses([
                  fauxAssistantMessage([fauxToolCall("read", { path: lateSkillPath })], { stopReason: "toolUse" }),
                ]);
              } else {
                const text = msgs
                  .filter((m) => m.role === "toolResult")
                  .map(
                    (m) =>
                      (m.isError ? "ERR:" : "OK:") + m.content.map((c) => ("text" in c ? c.text.trim() : "")).join(""),
                  )
                  .join("");
                lateCore.appendResponses([fauxAssistantMessage(text)]);
              }
              return lateCore.streamSimple(...args);
            };
            const lateDef = defineDefinition({
              ...rebuiltBare,
              source: true,
              dir: liveSrcDir,
              config: {
                model: `latep/${lateCore.getModel().id}`,
                harness: "dsh",
                sandbox: "read-only",
                codingTools: ["read"],
                providers: [
                  createProvider({
                    id: "latep",
                    auth: { apiKey: { name: "LATEP_KEY", resolve: async () => ({ auth: {} }) } },
                    models: lateCore.models,
                    api: { stream: lateStream, streamSimple: lateStream },
                  }),
                ],
              },
            });
            const lateAgent = await openAgent(lateDef, { root: externalWorkdir });
            try {
              mkdirSync(join(liveSrcDir, "skills", "late-skill"), { recursive: true });
              writeFileSync(lateSkillPath, "---\nname: late-skill\ndescription: Added live.\n---\nLIVE_SKILL_OK\n");
              const s = await lateAgent.sessions.create();
              const reply = await lateAgent.messages.send({ sessionId: s.id, content: "check" }, { wait: 15 });
              expect(reply.answer?.text).toContain("LIVE_SKILL_OK");
            } finally {
              await lateAgent.close();
            }

            // In-place untrusted repo with symlink skills -> outsideSecretDir: read on outsideSecretDir/passwd.txt is refused.
            const untrustedRepo = mkdtempSync(join(tmpdir(), "fa-dsh-untrusted-"));
            try {
              symlinkSync(outsideSecretDir, join(untrustedRepo, "skills"));
              const escapeCore = createFauxCore({ provider: "escp", api: "escp" });
              const escapeStream = (...args: Parameters<typeof escapeCore.streamSimple>) => {
                const msgs = args[1].messages;
                const last = msgs.at(-1);
                if (last?.role !== "toolResult") {
                  escapeCore.appendResponses([
                    fauxAssistantMessage([fauxToolCall("read", { path: join(outsideSecretDir, "passwd.txt") })], {
                      stopReason: "toolUse",
                    }),
                  ]);
                } else {
                  const text = msgs
                    .filter((m) => m.role === "toolResult")
                    .map(
                      (m) =>
                        (m.isError ? "ERR:" : "OK:") +
                        m.content.map((c) => ("text" in c ? c.text.trim() : "")).join(""),
                    )
                    .join("");
                  escapeCore.appendResponses([fauxAssistantMessage(text)]);
                }
                return escapeCore.streamSimple(...args);
              };
              const escapeDef = defineDefinition({
                ...rebuiltBare,
                source: true,
                dir: untrustedRepo,
                config: {
                  model: `escp/${escapeCore.getModel().id}`,
                  harness: "dsh",
                  sandbox: "read-only",
                  codingTools: ["read"],
                  providers: [
                    createProvider({
                      id: "escp",
                      auth: { apiKey: { name: "ESCP_KEY", resolve: async () => ({ auth: {} }) } },
                      models: escapeCore.models,
                      api: { stream: escapeStream, streamSimple: escapeStream },
                    }),
                  ],
                },
              });
              const escapeAgent = await openAgent(escapeDef, { root: untrustedRepo });
              try {
                const s = await escapeAgent.sessions.create();
                const reply = await escapeAgent.messages.send(
                  { sessionId: s.id, content: "read passwd" },
                  { wait: 15 },
                );
                expect(reply.answer?.text).toContain("ERR:Error: Path escapes workspace:");
                expect(reply.answer?.text).not.toContain("root:x:0:0");
              } finally {
                await escapeAgent.close();
              }
            } finally {
              rmSync(untrustedRepo, { recursive: true, force: true });
            }
          } finally {
            rmSync(liveSrcDir, { recursive: true, force: true });
            rmSync(outsideSecretDir, { recursive: true, force: true });
          }
        } finally {
          rmSync(externalWorkdir, { recursive: true, force: true });
        }
      } finally {
        rmSync(bareDir, { recursive: true, force: true });
        rmSync(bareRoot, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("verifies bash OS sandbox fail-fast via async SandboxProvider probe and skips probing when bash or sandbox is off", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "fa-dsh-sandbox-preflight-"));
    try {
      const failingSpawn = vi.fn(async () => ({
        exitCode: 1,
        signal: null,
        timedOut: false,
        aborted: false,
        stderr: "bwrap: unprivileged userns disabled",
      }));
      const failingProvider = createLocalSandboxProvider({ platform: "linux", spawnCommand: failingSpawn });
      await expect(
        openDshAgent({
          name: "failing-linux-sandbox",
          workdir,
          sandbox: "read-only",
          sandboxProvider: failingProvider,
          codingTools: ["read", "bash"],
        }),
      ).rejects.toMatchObject({
        code: "unavailable",
        message: expect.stringMatching(
          /OS sandbox \(read-only\) is unavailable for bash tools.*neither bwrap nor landlock-run/,
        ),
      });

      const passingSpawn = vi.fn(async () => ({
        exitCode: 0,
        signal: null,
        timedOut: false,
        aborted: false,
        stderr: "",
      }));
      const passingProvider = createLocalSandboxProvider({ platform: "darwin", spawnCommand: passingSpawn });
      const offSession = await passingProvider.open({
        instanceName: "off-check",
        workdir,
        mode: "off",
        requiresShell: true,
      });
      await offSession.close();
      expect(passingSpawn).not.toHaveBeenCalled();

      const wsSession = await passingProvider.open({
        instanceName: "ws-check",
        workdir,
        mode: "workspace",
        requiresShell: true,
      });
      await wsSession.close();
      expect(passingSpawn).toHaveBeenCalledTimes(1);

      // Real openDshAgent entry must fail fast (and dispose Cordis) when the host has no usable OS sandbox.
      const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
      Object.defineProperty(process, "platform", { value: "freebsd", configurable: true });
      try {
        await expect(
          openDshAgent({
            name: "unsupported-sandbox-host",
            workdir,
            sandbox: "read-only",
            codingTools: ["read", "bash"],
          }),
        ).rejects.toMatchObject({
          code: "unavailable",
          message: expect.stringMatching(/OS sandbox \(read-only\) is unavailable for bash tools/),
        });
      } finally {
        if (originalPlatform !== undefined) Object.defineProperty(process, "platform", originalPlatform);
      }

      // Without bash or with sandbox: "off", openDshAgent boots without requiring an OS subprocess sandbox.
      const readOnlyNoBash = await openDshAgent({
        name: "no-bash",
        workdir,
        sandbox: "read-only",
        codingTools: ["read"],
      });
      await readOnlyNoBash.close();
      const unconfinedBash = await openDshAgent({
        name: "sandbox-off",
        workdir,
        sandbox: "off",
        codingTools: ["read", "bash"],
      });
      await unconfinedBash.close();
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  });

  it("classifies pi-ai errors via HTTP status and pi-ai retry rules without misclassifying 400s as auth", () => {
    const errMsg = (errorMessage: string) => ({ stopReason: "error", errorMessage }) as never;

    expect(classifyPiAiError(errMsg("Bad request mentioning api key field"), 400)).toEqual({
      code: "PI_AI_ERROR",
      status: 400,
    });
    expect(classifyPiAiError(errMsg("Forbidden"), 401)).toEqual({ code: "AUTH", status: 401 });
    expect(classifyPiAiError(errMsg("Too many requests"), 429)).toEqual({ code: "RATE_LIMIT", status: 429 });
    expect(classifyPiAiError(errMsg("Throttling error: Too many tokens, please wait before trying again."))).toEqual({
      code: "RATE_LIMIT",
      status: 429,
    });
    expect(classifyPiAiError(errMsg("Invalid parameter: throttling_mode is not supported"), 400)).toEqual({
      code: "PI_AI_ERROR",
      status: 400,
    });
    expect(classifyPiAiError(errMsg("You exceeded your current quota (insufficient_quota)"), 429)).toEqual({
      code: "PI_AI_ERROR",
      status: 429,
    });
    expect(classifyPiAiError(errMsg("Cloudflare SSL handshake failed"), 525)).toEqual({ code: "SERVER", status: 525 });
    expect(classifyPiAiError(errMsg("request rate increased too quickly"))).toEqual({ code: "SERVER", status: 503 });
    expect(classifyPiAiError(errMsg("Provider returned an empty response"))).toEqual({ code: "SERVER", status: 503 });

    const quotaExhausted = { message: "insufficient_quota", code: "PI_AI_ERROR", status: 429 };
    expect(isRetryableLlmFailure(quotaExhausted)).toBe(false);
    expect(classifyLlmFailure(quotaExhausted)).toEqual({
      code: "model_error",
      message: "insufficient_quota",
      retryable: false,
    });

    const transient = { message: "upstream 525", code: "SERVER", status: 525 };
    expect(isRetryableLlmFailure(transient)).toBe(true);
    expect(classifyLlmFailure(transient)).toEqual({
      code: "model_error",
      message: "upstream 525",
      retryable: true,
    });
  });

  it("forwards sessionId from PiAiModelsAdapter to pi-ai models.streamSimple", async () => {
    const { PiAiModelsAdapter } = await import("../../../packages/harness-dsh/src/llm-pi-ai.ts");
    let capturedSessionId: string | undefined;
    const fakeModel = {
      id: "m1",
      name: "M1",
      api: "openai-responses",
      provider: "test-prov",
      baseUrl: "https://example.invalid",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 4_096,
    };
    const fakeModels = {
      getProviders: () => [{ id: "test-prov", name: "Test", getModels: () => [fakeModel] }],
      getModel: (provider: string, id: string) => (provider === "test-prov" && id === "m1" ? fakeModel : undefined),
      getAuth: async () => ({ apiKey: "k" }),
      streamSimple: (_model: unknown, _ctx: unknown, opts?: { sessionId?: string }) => {
        capturedSessionId = opts?.sessionId;
        return (async function* () {
          yield {
            type: "done" as const,
            reason: "stop" as const,
            message: {
              role: "assistant" as const,
              content: [{ type: "text" as const, text: "ok" }],
              api: "openai-responses" as const,
              provider: "test-prov",
              model: "m1",
              usage: {
                input: 1,
                output: 1,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 2,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              stopReason: "stop" as const,
              timestamp: Date.now(),
            },
          };
        })();
      },
    };
    const adapter = new PiAiModelsAdapter(fakeModels as never);
    for await (const _chunk of adapter.stream({
      provider: "test-prov",
      model: "m1",
      sessionId: "sess_forward_42" as never,
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    })) {
      // drain
    }
    expect(capturedSessionId).toBe("sess_forward_42");
  });

  it("resolveHarnessProvider falls back to projectDir, preserves inner ERR_MODULE_NOT_FOUND, and validates openAgent", async () => {
    const missingSelf = (): string => {
      const err = Object.assign(new Error("Cannot find package '@fastagent-sh/harness-dsh'"), {
        code: "ERR_MODULE_NOT_FOUND",
      });
      throw err;
    };
    const emptyDir = mkdtempSync(join(tmpdir(), "fa-provider-empty-"));
    const localPkgDir = mkdtempSync(join(tmpdir(), "fa-provider-local-"));
    const brokenPkgDir = mkdtempSync(join(tmpdir(), "fa-provider-broken-"));
    const invalidPkgDir = mkdtempSync(join(tmpdir(), "fa-provider-invalid-"));
    try {
      writeFileSync(join(emptyDir, "package.json"), JSON.stringify({ name: "empty", type: "module" }));
      await expect(resolveHarnessProvider("dsh", emptyDir, missingSelf)).rejects.toThrow(
        'harness "dsh" requires @fastagent-sh/harness-dsh. Install it in your project: npm install @fastagent-sh/harness-dsh',
      );

      // Resolves from projectDir/node_modules when non-hoisted / absent from @fastagent-sh/fastagent's own root.
      const setupLocalProvider = (root: string, source: string) => {
        writeFileSync(join(root, "package.json"), JSON.stringify({ name: "app", type: "module" }));
        const pkgDir = join(root, "node_modules", "@fastagent-sh", "harness-dsh");
        mkdirSync(pkgDir, { recursive: true });
        writeFileSync(
          join(pkgDir, "package.json"),
          JSON.stringify({
            name: "@fastagent-sh/harness-dsh",
            type: "module",
            exports: { "./provider": "./provider.js" },
          }),
        );
        writeFileSync(join(pkgDir, "provider.js"), source);
      };

      setupLocalProvider(
        localPkgDir,
        `export const harnessProvider = { name: "dsh", openStorage: () => ({ close() {} }), openAgent: async () => ({}) };\n`,
      );
      const loaded = await resolveHarnessProvider("dsh", localPkgDir, missingSelf);
      expect(loaded.name).toBe("dsh");

      // Preserves internal ERR_MODULE_NOT_FOUND from inside an installed plugin instead of claiming the plugin is missing.
      setupLocalProvider(brokenPkgDir, `import "@deepseek-ai/nonexistent-internal-dep";\n`);
      const brokenErr = await resolveHarnessProvider("dsh", brokenPkgDir, missingSelf).catch((err: unknown) => err);
      expect(brokenErr).toBeInstanceOf(Error);
      expect((brokenErr as Error).message).toContain("@deepseek-ai/nonexistent-internal-dep");
      expect((brokenErr as Error).message).not.toContain("npm install @fastagent-sh/harness-dsh");

      // Rejects incomplete provider missing openAgent() before touching storage or MCP.
      setupLocalProvider(
        invalidPkgDir,
        `export const harnessProvider = { name: "dsh", openStorage: () => ({ close() {} }) };\n`,
      );
      await expect(resolveHarnessProvider("dsh", invalidPkgDir, missingSelf)).rejects.toThrow(
        "@fastagent-sh/harness-dsh/provider does not export a valid harnessProvider",
      );
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
      rmSync(localPkgDir, { recursive: true, force: true });
      rmSync(brokenPkgDir, { recursive: true, force: true });
      rmSync(invalidPkgDir, { recursive: true, force: true });
    }
  });

  it("createEventChannel invokes onClose at most once even when ended before iteration starts", async () => {
    let closedCount = 0;
    const { watcher, iterable } = createEventChannel<number>(() => {
      closedCount += 1;
    });
    watcher.push(1);
    watcher.push(2);
    watcher.end();
    expect(closedCount).toBe(1);

    const drained: number[] = [];
    for await (const value of iterable) {
      drained.push(value);
    }
    expect(drained).toEqual([1, 2]);
    expect(closedCount).toBe(1);
  });

  it("enforces fastagent.config.ts default maxSteps across pi-durable and dsh, preserving steers on cap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fa-max-steps-cfg-"));
    const rootPi = mkdtempSync(join(tmpdir(), "fa-max-steps-pi-"));
    const rootDsh = mkdtempSync(join(tmpdir(), "fa-max-steps-dsh-"));
    try {
      mkdirSync(join(dir, "src", "tools"), { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "max-steps-cfg", type: "module" }));
      writeFileSync(
        join(dir, "fastagent.config.ts"),
        `import { createFauxCore, createProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { defineAgent } from "@fastagent-sh/fastagent";
const core = createFauxCore({ provider: "ms", api: "ms" });
const stream = (...args) => {
  const last = args[1].messages.at(-1);
  if (last?.role === "toolResult") {
    core.appendResponses([fauxAssistantMessage("after-tool")]);
  } else {
    const text = typeof last?.content === "string" ? last.content : Array.isArray(last?.content) ? last.content.map((p) => p.text ?? "").join("") : "";
    core.appendResponses([
      text === "call-slow"
        ? fauxAssistantMessage([fauxToolCall("slow_step", {})], { stopReason: "toolUse" })
        : fauxAssistantMessage("direct:" + text),
    ]);
  }
  return core.streamSimple(...args);
};
export default defineAgent({
  model: "ms/" + core.getModel().id,
  codingTools: false,
  maxSteps: 1,
  providers: [
    createProvider({
      id: "ms",
      auth: { apiKey: { name: "MS", resolve: async () => ({ auth: {} }) } },
      models: core.models,
      api: { stream, streamSimple: stream },
    }),
  ],
});
`,
      );
      writeFileSync(
        join(dir, "src", "tools", "slow.ts"),
        `import { defineTool } from "@fastagent-sh/fastagent";
export default defineTool({
  name: "slow_step",
  description: "Pauses briefly before returning.",
  parameters: { type: "object", properties: {} } as const,
  execute: async () => {
    await new Promise((r) => setTimeout(r, 80));
    return "slow-ok";
  },
});
`,
      );

      const definition = await loadSourceDefinition(dir);

      // 1) pi-durable honors config.maxSteps = 1 by default.
      const piAgent = await openAgent(definition, { root: rootPi });
      try {
        const sPi = await piAgent.sessions.create();
        const cappedPi = await piAgent.messages.send({ sessionId: sPi.id, content: "call-slow" }, { wait: 15 });
        expect(cappedPi.status).toBe("incomplete");
        expect(cappedPi).not.toHaveProperty("answer");
      } finally {
        await piAgent.close();
      }

      // 2) dsh honors config.maxSteps = 1 by default and preserves a steer arriving during the capped step.
      const dshAgent = await openAgent(definition, { root: rootDsh, harness: "dsh", sandbox: "off" });
      try {
        const sDsh = await dshAgent.sessions.create();
        const firstPromise = dshAgent.messages.send({ sessionId: sDsh.id, content: "call-slow" }, { wait: 15 });
        await new Promise((r) => setTimeout(r, 20));
        const steerPromise = dshAgent.messages.send(
          { sessionId: sDsh.id, content: "steered-followup", whenBusy: "steer" },
          { wait: 15 },
        );
        const [firstMsg, steerMsg] = await Promise.all([firstPromise, steerPromise]);
        expect(firstMsg.status).toBe("incomplete");
        expect(firstMsg).not.toHaveProperty("answer");
        expect(steerMsg).toMatchObject({ status: "completed", answer: { text: "direct:steered-followup" } });
      } finally {
        await dshAgent.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(rootPi, { recursive: true, force: true });
      rmSync(rootDsh, { recursive: true, force: true });
    }
  });

  it("info().models[].thinkingLevels delegates to pi-ai getSupportedThinkingLevels (including max)", async () => {
    const { createModels, createProvider, getSupportedThinkingLevels } = await import("@earendil-works/pi-ai");
    const workdir = mkdtempSync(join(tmpdir(), "fa-dsh-thinking-"));
    try {
      const models = createModels();
      const baseModel = {
        api: "anthropic-messages",
        provider: "anthropic",
        baseUrl: "https://api.anthropic.com",
        reasoning: true,
        input: ["text"] as ("text" | "image")[],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200_000,
        maxTokens: 16_384,
      };
      const maxModel = {
        ...baseModel,
        id: "claude-opus-4-6",
        name: "Claude Opus 4.6",
        thinkingLevelMap: { max: "max" as const, minimal: null },
      };
      const standardReasoningModel = {
        ...baseModel,
        id: "reasoning-basic",
        name: "Reasoning Basic",
      };
      const plainModel = {
        ...baseModel,
        id: "plain-fast",
        name: "Plain Fast",
        reasoning: false,
      };
      models.setProvider(
        createProvider({
          id: "anthropic",
          auth: { apiKey: { name: "Anthropic", resolve: async () => ({ auth: {} }) } },
          models: [maxModel, standardReasoningModel, plainModel],
          api: {
            stream: () => {
              throw new Error("not invoked");
            },
            streamSimple: () => {
              throw new Error("not invoked");
            },
          },
        }),
      );
      const agent = await openDshAgent({ name: "thinking-check", workdir, models });
      try {
        const info = await agent.info();
        const reportedMax = info.models.find((m) => m.modelId === "claude-opus-4-6");
        const reportedBasic = info.models.find((m) => m.modelId === "reasoning-basic");
        const reportedPlain = info.models.find((m) => m.modelId === "plain-fast");
        expect(reportedMax?.thinkingLevels).toEqual(getSupportedThinkingLevels(maxModel));
        expect(reportedMax?.thinkingLevels).toContain("max");
        expect(reportedMax?.thinkingLevels).not.toContain("minimal");
        expect(reportedBasic?.thinkingLevels).toEqual(getSupportedThinkingLevels(standardReasoningModel));
        expect(reportedBasic?.thinkingLevels).not.toContain("xhigh");
        expect(reportedPlain?.thinkingLevels).toEqual(getSupportedThinkingLevels(plainModel));
        expect(reportedPlain?.thinkingLevels).toEqual(["off"]);
      } finally {
        await agent.close();
      }
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  });
});

agentApiConformance("dsh (sqlite)", dshSubject());
