import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { HarnessStorageOpenContext } from "@fastagent-sh/fastagent/harness";
import { harnessProvider } from "@fastagent-sh/harness-dsh/provider";
import { connectAgent } from "../../../packages/client/src/http/client.ts";
import { DEFINITION_FORMAT, defineDefinition } from "../../../packages/fastagent/src/definition/definition.ts";
import { openAgent } from "../../../packages/fastagent/src/harnesses/local-agent.ts";
import { defineTool } from "../../../packages/fastagent/src/harnesses/tool.ts";

const [dir, binding, phase] = process.argv.slice(2);
assert(dir && phase);
const receipts = join(dir, "receipts");
const entered = Promise.withResolvers<void>();
const mark = defineTool({
  name: "mark",
  description: "Write a separate receipt for every dispatch",
  parameters: { type: "object", properties: {} } as const,
  execute: async () => {
    appendFileSync(receipts, "entered\n");
    if (phase === "cancel" || phase === "batch-cut") {
      entered.resolve();
      return new Promise<never>(() => {});
    }
    if (phase === "pending" || phase === "nested") process.kill(process.pid, "SIGKILL");
    return "receipt-42";
  },
});
const outer = defineTool({
  name: "outer",
  description: "Invoke mark inside the outer dispatch",
  parameters: { type: "object", properties: {} } as const,
  execute: async (_args, api, context) => {
    await api.executeTool("mark", {}, context);
    return "nested";
  },
});
const faux = fauxProvider({ provider: "fixture", models: [{ id: "m" }] });
const call = () =>
  fauxAssistantMessage([fauxToolCall(phase === "nested" ? "outer" : "mark", {})], { stopReason: "toolUse" });
if (phase === "batch-again" || phase === "batch-answer" || phase === "batch-check") {
  faux.setResponses([
    ({ messages }) => {
      const users = messages.filter((m) => m.role === "user").map((m) => m.content);
      appendFileSync(join(dir, "observed"), `${JSON.stringify(users)}\n`);
      if (phase === "batch-again") process.kill(process.pid, "SIGKILL");
      return fauxAssistantMessage(phase === "batch-answer" ? "shared" : "separate");
    },
  ]);
} else if (phase === "answer-cut") {
  faux.setResponses([fauxAssistantMessage("saved answer")]);
} else if (phase === "answer-check") {
  faux.setResponses([
    () => {
      appendFileSync(receipts, "regenerated");
      return fauxAssistantMessage("wrong");
    },
  ]);
} else if (phase === "budget-cut" || phase === "budget-again") {
  const kill = () => {
    process.kill(process.pid, "SIGKILL");
    throw new Error("SIGKILL failed");
  };
  faux.setResponses(phase === "budget-cut" ? [call(), kill] : [kill]);
} else if (phase === "budget-check") {
  faux.setResponses([call(), call(), fauxAssistantMessage("over budget")]);
} else if (phase === "model") {
  faux.setResponses([
    () => {
      process.kill(process.pid, "SIGKILL");
      throw new Error("SIGKILL failed");
    },
  ]);
} else if (phase === "verify-stop") {
  faux.setResponses([
    ({ messages }) => {
      const input = messages.at(-1)?.content;
      appendFileSync(join(dir, "observed"), `${JSON.stringify(input)}\n`);
      return fauxAssistantMessage("new work");
    },
  ]);
} else if (phase === "resume-model") {
  faux.setResponses([fauxAssistantMessage("resumed")]);
} else if (phase === "recover") {
  faux.setResponses([
    ({ messages }) => {
      const result = messages.find((message) => message.role === "toolResult");
      assert(result?.role === "toolResult");
      const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
      writeFileSync(join(dir, "observed"), text);
      return text.includes("Retry it if it is still needed") ? call() : fauxAssistantMessage("finished");
    },
    fauxAssistantMessage("retried"),
  ]);
} else {
  faux.setResponses([
    call(),
    () => {
      assert.equal(phase, "committed");
      process.kill(process.pid, "SIGKILL");
      throw new Error("SIGKILL failed");
    },
  ]);
}

const definition = defineDefinition({
  format: DEFINITION_FORMAT,
  builtWith: "0.0.0",
  name: "dispatch",
  version: "0.0.0",
  dir,
  config: { harness: "dsh", codingTools: false, model: "fixture/m", providers: [faux.provider] },
  registry: { tools: [mark, outer].map((value) => ({ file: `src/tools/${value.name}.ts`, name: value.name, value })) },
});
// Cut at the SQLite writer boundary before a tool/call can commit.
const beforeDispatch = {
  ...harnessProvider,
  async openStorage(ctx: HarnessStorageOpenContext) {
    const storage = await harnessProvider.openStorage(ctx);
    if (phase === "answer-cut" || phase === "batch-answer")
      storage.store.settleMessages = async () => {
        process.kill(process.pid, "SIGKILL");
        throw new Error("SIGKILL failed");
      };
    const create = storage.store.create.bind(storage.store);
    storage.store.create = async (...args) => {
      const writer = await create(...args);
      const append = writer.append.bind(writer);
      writer.append = async (events) => {
        if (events.some((event) => event.type === "tool/call")) process.kill(process.pid, "SIGKILL");
        await append(events);
      };
      return writer;
    };
    return storage;
  },
};
const local = await openAgent(definition, {
  root: dir,
  secrets: {},
  ...(phase === "missing" || phase === "answer-cut" || phase === "batch-answer" ? { harness: beforeDispatch } : {}),
});
const apiKey = "dispatch-fixture";
const service = binding === "http" ? await local.serve({ apiKeys: [apiKey] }) : undefined;
const agent = service ? connectAgent(`http://127.0.0.1:${await service.listen(0, "127.0.0.1")}`, { apiKey }) : local;
const session = join(dir, "session");
const idempotencyKey = "original";
if (
  ![
    "recover",
    "resume-model",
    "verify-stop",
    "answer-check",
    "budget-again",
    "budget-check",
    "batch-again",
    "batch-answer",
    "batch-check",
  ].includes(phase)
) {
  const { id } = await agent.sessions.create(phase === "budget-cut" ? { maxSteps: 2 } : {});
  writeFileSync(session, id);
  if (phase === "batch-cut") {
    await agent.messages.send({ sessionId: id, content: "A", idempotencyKey });
    await entered.promise;
    for (const content of ["B", "S1", "S2"])
      await agent.messages.send({
        sessionId: id,
        content,
        idempotencyKey: content,
        whenBusy: content === "B" ? "queue" : "steer",
      });
    process.kill(process.pid, "SIGKILL");
  }
  if (phase === "cancel") {
    const active = await agent.messages.send({ sessionId: id, content: "mark", idempotencyKey });
    await entered.promise;
    const queued = await agent.messages.send({ sessionId: id, content: "later", idempotencyKey: "queued" });
    assert.deepEqual(await agent.sessions.cancel(id), { stopped: [active.id, queued.id] });
    process.kill(process.pid, "SIGKILL");
  }
  await agent.messages.send({ sessionId: id, content: "mark", idempotencyKey }, { wait: 10 });
  throw new Error("Expected worker loss");
}
const sessionId = readFileSync(session, "utf8");
const message = await agent.messages.get({ sessionId, idempotencyKey }, { wait: 10 });
if (phase === "verify-stop") {
  assert.equal(message.status, "canceled");
  assert.equal((await agent.messages.get({ sessionId, idempotencyKey: "queued" })).status, "canceled");
  assert.equal((await agent.messages.send({ sessionId, content: "C" }, { wait: 10 })).answer?.text, "new work");
} else if (phase === "budget-check") assert.equal(message.status, "incomplete");
else assert.equal(message.status, "completed");
if (phase === "batch-check") {
  assert.equal(message.answer?.text, "shared");
  for (const key of ["S1", "S2", "B"]) {
    const row = await agent.messages.get({ sessionId, idempotencyKey: key }, { wait: 5 });
    assert.equal(row.answer?.text, key === "B" ? "separate" : "shared");
    assert.notEqual(row.id, message.id);
    if (key !== "B") assert.equal(row.answer?.entryId, message.answer?.entryId);
  }
  const users = (await agent.sessions.entries(sessionId)).data.filter((e) => e.kind === "user");
  assert.equal(users.length, 4);
}
if (phase === "answer-check") assert.equal(message.answer?.text, "saved answer");
if (phase === "resume-model") assert.equal(message.answer?.text, "resumed");
await service?.close();
await local.close();
