import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { DEFINITION_FORMAT, defineDefinition } from "../../../packages/fastagent/src/definition/definition.ts";
import { openAgent, defineTool } from "../../../packages/fastagent/src/index.ts";

const [root, harness, replay, phase] = process.argv.slice(2);
assert(root && (harness === "pi-durable" || harness === "dsh"));
assert(replay === "safe" || replay === "unsafe");
const pi = harness === "pi-durable";
const model = fauxProvider({ provider: "fixture", models: [{ id: "m" }] });
const tools = ["first", "second"].map((name) => ({
  file: `${name}.ts`,
  name,
  value: defineTool({
    name,
    description: name,
    replay,
    parameters:
      phase === "schema" && name === "second"
        ? ({ type: "object", properties: { requiredToken: { type: "string" } }, required: ["requiredToken"] } as const)
        : ({ type: "object", properties: {} } as const),
    execute: async () => {
      appendFileSync(join(root, "calls"), `${name}\n`);
      if (phase === "cut" && name === "second") process.kill(process.pid, "SIGKILL");
      return `read-${name}`;
    },
  }),
}));
const names = tools.map((t) => t.name);
const definition = defineDefinition({
  format: DEFINITION_FORMAT,
  builtWith: "0.0.0",
  version: "0.0.0",
  name: "program",
  dir: root,
  config: {
    harness,
    codingTools: false,
    model: "fixture/m",
    providers: [model.provider],
    ...(phase === "disabled" ? {} : pi ? { piCodemode: phase === "revoked" ? ["first"] : names } : { dshPtc: names }),
  },
  registry: { tools },
});
const code = `const a=await tools.first({}); const b=await tools.second({}); ${pi ? "text" : "inspect"}([a,b])`;
model.setResponses(
  phase === "cut"
    ? [
        fauxAssistantMessage(
          [pi ? fauxToolCall("codemode", { code }) : fauxToolCall("batch", { code, description: "two reads" })],
          { stopReason: "toolUse" },
        ),
      ]
    : [
        ({ messages }) => {
          const result = messages.find((m) => m.role === "toolResult");
          assert(result?.role === "toolResult");
          writeFileSync(
            join(root, "observed"),
            result.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join(""),
          );
          return fauxAssistantMessage("checked");
        },
      ],
);
const agent = await openAgent(definition, { root });
const key = "request";
const file = join(root, "session");
try {
  if (phase === "cut") {
    const { id } = await agent.sessions.create();
    writeFileSync(file, id);
    const result = await agent.messages.send({ sessionId: id, content: "run", idempotencyKey: key }, { wait: 10 });
    throw new Error(`Expected worker loss, got ${JSON.stringify(result)}`);
  }
  const sessionId = readFileSync(file, "utf8");
  const message = await agent.messages.get({ sessionId, idempotencyKey: key }, { wait: 10 });
  assert.equal(message.answer?.text, "checked");
} finally {
  await agent.close();
}
