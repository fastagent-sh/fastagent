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
const mark = defineTool({
  name: "mark",
  description: "Write a separate receipt for every dispatch",
  parameters: { type: "object", properties: {} } as const,
  execute: async () => {
    appendFileSync(receipts, "entered\n");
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
if (phase === "model") {
  faux.setResponses([
    () => {
      process.kill(process.pid, "SIGKILL");
      throw new Error("SIGKILL failed");
    },
  ]);
} else if (phase === "resume-model") {
  faux.setResponses([fauxAssistantMessage("resumed")]);
} else if (phase === "blocked") {
  faux.setResponses([
    ({ messages }) => {
      appendFileSync(join(dir, "observed"), `${JSON.stringify(messages.at(-1)?.content)}\n`);
      return fauxAssistantMessage("independent");
    },
  ]);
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
  ...(phase === "missing" ? { harness: beforeDispatch } : {}),
});
const apiKey = "dispatch-fixture";
const service = binding === "http" ? await local.serve({ apiKeys: [apiKey] }) : undefined;
const agent = service ? connectAgent(`http://127.0.0.1:${await service.listen(0, "127.0.0.1")}`, { apiKey }) : local;
const session = join(dir, "session");
const idempotencyKey = "original";
if (phase !== "recover" && phase !== "blocked" && phase !== "resume-model") {
  const { id } = await agent.sessions.create();
  writeFileSync(session, id);
  await agent.messages.send({ sessionId: id, content: "mark", idempotencyKey }, { wait: 10 });
  throw new Error("Expected worker loss");
}
const sessionId = readFileSync(session, "utf8");
const message = await agent.messages.get({ sessionId, idempotencyKey }, { wait: 10 });
if (phase === "blocked") {
  assert.equal(message.status, "failed");
  assert.equal(message.error?.code, "unconfirmed");
  assert.equal(message.error.retryable, false);
  const replay = await agent.messages.send({ sessionId, idempotencyKey, content: "mark" });
  assert.deepEqual(replay, message);
  const other = await agent.sessions.create();
  assert.equal(
    (await agent.messages.send({ sessionId: other.id, content: "other" }, { wait: 10 })).answer?.text,
    "independent",
  );
} else {
  assert.equal(message.status, "completed");
  if (phase === "resume-model") assert.equal(message.answer?.text, "resumed");
  const entries = await agent.sessions.entries(sessionId);
  writeFileSync(join(dir, "history"), JSON.stringify(entries.data.filter((entry) => entry.kind === "tool_result")));
}
await service?.close();
await local.close();
