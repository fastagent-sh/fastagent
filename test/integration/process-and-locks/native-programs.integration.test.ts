import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { it, expect, vi } from "vitest";
import { defineTool, needs, openAgent } from "../../../packages/fastagent/src/index.ts";
import { DEFINITION_FORMAT, defineDefinition } from "../../../packages/fastagent/src/definition/definition.ts";

it.each([
  ["pi-durable", "safe", "recover"],
  ["pi-durable", "safe", "revoked"],
  ["pi-durable", "safe", "schema"],
  ["pi-durable", "safe", "disabled"],
  ["pi-durable", "unsafe", "recover"],
  ["dsh", "safe", "recover"],
])("preserves %s execution evidence for a %s tool across worker loss (%s)", async (harness, replay, recovery) => {
  const root = await mkdtemp(join(tmpdir(), "fa-program-worker-"));
  const worker = fileURLToPath(new URL("./program-worker.ts", import.meta.url));
  const run = (phase: string) =>
    promisify(execFile)(process.execPath, ["--conditions=@fastagent-sh/source", worker, root, harness, replay, phase], {
      timeout: 12000,
    });
  try {
    await expect(run("cut")).rejects.toMatchObject({ signal: "SIGKILL" });
    expect(await readFile(join(root, "calls"), "utf8")).toBe("first\nsecond\n");
    if (recovery === "disabled") {
      await expect(run("disabled")).rejects.toMatchObject({ stderr: expect.stringContaining("requires Pi Code Mode") });
      expect(await readFile(join(root, "calls"), "utf8")).toBe("first\nsecond\n");
      await run("recover");
    } else await run(recovery);
    const observed = await readFile(join(root, "observed"), "utf8");
    const calls = await readFile(join(root, "calls"), "utf8");
    if (recovery === "schema") {
      expect(calls).toBe("first\nsecond\n");
      expect(observed).toMatch(/invalid arguments/i);
    } else if (harness === "pi-durable" && replay === "safe" && recovery !== "revoked") {
      expect(calls).toBe("first\nsecond\nsecond\n");
      expect(observed).toMatch(/read-first.*read-second/s);
    } else {
      expect(calls).toBe("first\nsecond\n");
      expect(observed).toMatch(/unknown|interrupted|partially/i);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(["pi-durable", "dsh"] as const)("binds only selected non-interactive tools to %s programs", async (harness) => {
  const root = await mkdtemp(join(tmpdir(), "fa-program-"));
  const pi = harness === "pi-durable";
  const entry = pi ? "codemode" : "batch";
  const model = fauxProvider({ provider: "fixture", models: [{ id: "m" }] });
  const calls: string[] = [];
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const gated = vi.fn(async () => "not allowed");
  const params = { type: "object", properties: {} } as const;
  const definition = defineDefinition({
    format: DEFINITION_FORMAT,
    builtWith: "0.0.0",
    version: "0.0.0",
    name: "native",
    dir: root,
    config: {
      harness,
      codingTools: ["read"],
      model: "fixture/m",
      providers: [model.provider],
      ...(pi ? { piCodemode: ["lookup", "question"] } : { dshPtc: ["lookup", "question"] }),
    },
    registry: {
      tools: [
        {
          file: "lookup.ts",
          name: "lookup",
          value: needs(["VALUE"], ({ VALUE }) =>
            defineTool({
              name: "lookup",
              description: "Read a value",
              parameters: params,
              execute: async () => {
                calls.push(VALUE);
                if (VALUE === "hold") {
                  entered.resolve();
                  await release.promise;
                }
                return VALUE;
              },
            }),
          ),
        },
        {
          file: "gated.ts",
          name: "gated",
          value: defineTool({
            name: "gated",
            description: "Requires review",
            parameters: params,
            requiresApproval: true,
            execute: gated,
          }),
        },
        {
          file: "question.ts",
          name: "question",
          value: defineTool({
            name: "question",
            description: "Requests input",
            parameters: params,
            execute: async (_, api) => {
              await api.requestInput({ prompt: "Color?" });
              return "ignored";
            },
          }),
        },
      ],
    },
  });
  const open = () => openAgent(definition, { root, secrets: { VALUE: "cedar" } });
  const outputs: string[] = [];
  const offers: string[][] = [];
  const run = async (agent: Awaited<ReturnType<typeof open>>, sessionId: string, code: string) => {
    model.setResponses([
      ({ messages }) => {
        offers.push(getCurrentTools(messages).map((t) => t.name));
        return fauxAssistantMessage([fauxToolCall(entry, pi ? { code } : { code, description: "fixture" })], {
          stopReason: "toolUse",
        });
      },
      ({ messages }) => {
        const result = messages.at(-1);
        if (result?.role !== "toolResult") throw new Error("missing program output");
        outputs.push(result.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join(""));
        return fauxAssistantMessage(result.isError ? "error" : "ok");
      },
    ]);
    return (await agent.messages.send({ sessionId, content: "run" }, { wait: 10 })).answer?.text;
  };
  let agent = await open();
  try {
    const { id } = await agent.sessions.create();
    expect((await agent.info()).tools.map((t) => t.name)).toContain(entry);
    const write = pi ? `const a=await tools.lookup({});store("key",a);text(a)` : `inspect(await tools.lookup({}))`;
    expect(await run(agent, id, write), outputs.at(-1)).toBe("ok");
    expect(outputs.at(-1)).toContain("cedar");
    expect(offers.at(-1)).toContain(entry);
    expect(offers.at(-1)).toContain("lookup");
    if (!pi) {
      expect(await run(agent, id, 'globalThis.fixture = "volatile"; inspect(typeof process)')).toBe("ok");
      expect(outputs.at(-1)).toContain("undefined");
      expect(await run(agent, id, "inspect(typeof globalThis.fixture)")).toBe("ok");
      expect(outputs.at(-1)).toContain("undefined");
    }
    const cut = (await agent.sessions.entries(id)).data.at(-1)?.id;
    if (!cut) throw new Error("missing checkpoint");
    await agent.updateSecrets({ VALUE: "maple" });
    expect(await run(agent, id, write)).toBe("ok");
    expect(outputs.at(-1)).toContain("maple");
    for (const name of ["gated", "read", entry, "question"]) {
      expect(await run(agent, id, `await tools.${name}({})`)).toBe("error");
    }
    expect(gated).not.toHaveBeenCalled();
    const restricted = await agent.sessions.create({ tools: [entry] });
    expect(await run(agent, restricted.id, write)).toBe("error");
    expect(offers.at(-1)).toEqual([entry]);
    await agent.sessions.update(restricted.id, { tools: [] });
    expect(await run(agent, restricted.id, write)).toBe("error");
    expect(offers.at(-1)).toEqual([]);
    expect(calls).toEqual(["cedar", "maple"]);
    expect(existsSync(join(root, ".state", "codemode.sqlite"))).toBe(false);
    if (pi) {
      expect(await run(agent, id, 'store("key","discarded"); throw new Error("abort")')).toBe("error");
      await agent.close();
      agent = await open();
      const head = (await agent.sessions.entries(id)).data.at(-1)?.id;
      if (!head) throw new Error("missing head");
      for (const [selector, value] of [
        [{}, "maple"],
        [{ entryId: head }, "maple"],
        [{ entryId: cut }, "cedar"],
      ] as const) {
        const fork = await agent.sessions.create({ forkFrom: { sessionId: id, ...selector } });
        expect(await run(agent, fork.id, 'text(load("key"))')).toBe("ok");
        expect(outputs.at(-1)).toContain(value);
      }
      expect(calls).toHaveLength(2);
    }
    await agent.updateSecrets({ VALUE: "hold" });
    const code = "await tools.lookup({}); await tools.lookup({});";
    model.setResponses([
      fauxAssistantMessage([fauxToolCall(entry, pi ? { code } : { code, description: "two reads" })], {
        stopReason: "toolUse",
      }),
    ]);
    const active = await agent.messages.send({ sessionId: id, content: "cancel a batch" });
    await entered.promise;
    try {
      expect((await agent.sessions.cancel(id)).stopped).toContain(active.id);
    } finally {
      release.resolve();
    }
    expect((await agent.messages.get({ sessionId: id, messageId: active.id }, { wait: 10 })).status).toBe("canceled");
    expect(calls).toEqual(["cedar", "maple", "hold"]);
  } finally {
    release.resolve();
    await agent.close();
    await rm(root, { recursive: true, force: true });
  }
});
