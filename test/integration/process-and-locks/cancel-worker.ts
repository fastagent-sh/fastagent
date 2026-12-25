import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TranscriptContext, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { MessageId, SessionId } from "@fastagent-sh/client/agent-api";
import { Schema } from "effect";
import { connectAgent } from "../../../packages/client/src/http/client.ts";
import { DEFINITION_FORMAT, defineDefinition } from "../../../packages/fastagent/src/definition/definition.ts";
import { openAgent } from "../../../packages/fastagent/src/harnesses/local-agent.ts";
import { defineTool } from "../../../packages/fastagent/src/harnesses/tool.ts";

export const workerPath = import.meta.filename;
const Receipt = Schema.Struct({ sessionId: SessionId, messageId: MessageId });
export const readReceipts = (dir: string) =>
  Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Struct({ stopped: Schema.NonEmptyArray(Receipt), other: Receipt })),
  )(readFileSync(join(dir, "receipts"), "utf8"));

if (import.meta.main) {
  const [dir, harness, binding, phase] = process.argv.slice(2);
  assert(dir && (harness === "dsh" || harness === "pi-durable"));
  const log = (value: string) => appendFileSync(join(dir, "dispatch"), `${value}\n`);
  const entered = Promise.withResolvers<void>();
  let released = false;
  const release = Promise.withResolvers<void>();
  const steered = Promise.withResolvers<void>();
  const hold = defineTool({
    name: "hold",
    description: "Record entry and ignore abort until the worker dies",
    parameters: { type: "object", properties: {} } as const,
    execute: async () => {
      log("tool");
      entered.resolve();
      if (phase === "steer" && !released) {
        await release.promise;
        return "continue";
      }
      steered.resolve();
      return new Promise<never>(() => {});
    },
  });
  const faux = fauxProvider({ provider: "fixture", models: [{ id: "m" }] });
  const respond = ({ messages }: TranscriptContext) => {
    const last = messages.at(-1);
    const input = last?.role === "user" ? last.content : "continuation";
    const text = typeof input === "string" ? input : input.map((p) => (p.type === "text" ? p.text : "")).join("");
    log(`model:${text}`);
    return text === "A" || text === "S"
      ? fauxAssistantMessage([fauxToolCall("hold", {})], { stopReason: "toolUse" })
      : fauxAssistantMessage(text);
  };
  faux.setResponses(Array.from({ length: 8 }, () => respond));
  const definition = defineDefinition({
    format: DEFINITION_FORMAT,
    builtWith: "0.0.0",
    name: "cancel",
    version: "0.0.0",
    dir,
    config: { harness, codingTools: false, model: "fixture/m", providers: [faux.provider] },
    registry: { tools: [{ file: "src/tools/hold.ts", name: "hold", value: hold }] },
  });
  // Install on the worker's own exclusive connection, without a fault hook in production.
  if (phase === "cut" || phase === "failure" || phase === "retry") {
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function (sql) {
      exec.call(this, sql);
      if (!sql.includes("CREATE TABLE IF NOT EXISTS dsh_messages")) return;
      DatabaseSync.prototype.exec = exec;
      let injected = false;
      this.function("stop_fault", () => {
        if (injected) return null;
        injected = true;
        log("second stop");
        if (phase === "cut") process.kill(process.pid, "SIGKILL");
        throw new Error("stop write failed");
      });
      this.exec(`CREATE TEMP TRIGGER stop_fault BEFORE UPDATE ON dsh_messages
        WHEN json_extract(NEW.message_json, '$.status') = 'canceled'
          AND EXISTS (SELECT 1 FROM dsh_messages WHERE session_id = NEW.session_id
            AND json_extract(message_json, '$.status') = 'canceled')
        BEGIN SELECT stop_fault(); END`);
    };
  }
  const local = await openAgent(definition, { root: dir, secrets: {} });
  const key = "cancel-fixture";
  const service = binding === "http" ? await local.serve({ apiKeys: [key] }) : undefined;
  const agent = service
    ? connectAgent(`http://127.0.0.1:${await service.listen(0, "127.0.0.1")}`, { apiKey: key })
    : local;
  if (phase !== "recover") {
    const other = await agent.invoke({ content: "other" }, { wait: 10 });
    assert.equal(other.status, "completed");
    assert.deepEqual(await agent.sessions.cancel(other.sessionId), { stopped: [] });
    const a = await agent.invoke({ content: "A" });
    await entered.promise;
    const b = phase === "single" ? undefined : await agent.messages.send({ sessionId: a.sessionId, content: "B" });
    if (b) assert.equal(b.status, "queued");
    const steer =
      phase === "steer"
        ? await agent.messages.send({ sessionId: a.sessionId, content: "S", whenBusy: "steer" })
        : undefined;
    if (steer) {
      released = true;
      release.resolve();
      await steered.promise;
    }
    const ref = ({ id, sessionId }: typeof a) => ({ sessionId, messageId: id });
    const stopped = [a, steer, b].filter((m) => m !== undefined).map(ref);
    writeFileSync(join(dir, "receipts"), JSON.stringify({ stopped, other: ref(other) }));
    if (phase === "failure" || phase === "retry") {
      assert(b);
      await assert.rejects(agent.sessions.cancel(a.sessionId), { code: "unconfirmed" });
      assert.equal((await agent.messages.get(ref(b))).status, "queued");
      await assert.rejects(agent.messages.send({ sessionId: a.sessionId, content: "premature" }), { code: "conflict" });
      if (phase === "failure") process.exit(0);
    }
    assert.deepEqual(await agent.sessions.cancel(a.sessionId), { stopped: stopped.map((m) => m.messageId) });
    assert.notEqual(phase, "cut");
    process.kill(process.pid, "SIGKILL");
  } else {
    const { stopped, other } = readReceipts(dir);
    const check = async () => {
      for (const ref of stopped) {
        const message = await agent.messages.get(ref, { wait: 10 });
        assert.equal(message.id, ref.messageId);
        assert.equal(message.status, "canceled");
        assert.equal(message.answer, undefined);
      }
    };
    await check();
    assert.equal((await agent.messages.get(other)).answer?.text, "other");
    for (const [sessionId, content] of [
      [stopped[0].sessionId, "C"],
      [other.sessionId, "next"],
    ] as const) {
      assert.equal((await agent.messages.send({ sessionId, content }, { wait: 10 })).answer?.text, content);
    }
    await check();
    await service?.close();
    await local.close();
  }
}
