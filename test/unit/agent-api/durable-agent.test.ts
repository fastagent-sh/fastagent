import { afterAll, describe, expect, it } from "vitest";
import { openPostgresStorage } from "../../../packages/fastagent/src/harnesses/pi-durable/postgres/storage.ts";
import { agentApiConformance } from "../../harnesses/agent-api-conformance.ts";
import { durableSubject } from "../../harnesses/durable-subject.ts";
import { type ServedPostgres, servedPostgres } from "../../doubles/postgres-double.ts";

agentApiConformance("pi-durable, in process", durableSubject());

describe("pi-durable 1.8.0 idempotencyKey boundary", () => {
  it("rejects idempotencyKey containing NUL or lone surrogates as invalid_request across send, get, and stream", async () => {
    const subject = durableSubject();
    const agent = await subject.start();
    try {
      const session = await agent.sessions.create();
      for (const badKey of ["bad\0key", "bad\ud800key"]) {
        await expect(
          agent.messages.send({ sessionId: session.id, content: "hi", idempotencyKey: badKey as never }),
        ).rejects.toMatchObject({ code: "invalid_request" });
        await expect(
          agent.messages.get({ sessionId: session.id, idempotencyKey: badKey as never }),
        ).rejects.toMatchObject({ code: "invalid_request" });
        const iter = agent.messages
          .stream({ sessionId: session.id, content: "hi", idempotencyKey: badKey as never })
          [Symbol.asyncIterator]();
        await expect(iter.next()).rejects.toMatchObject({ code: "invalid_request" });
      }
    } finally {
      await subject.stop();
    }
  });
});

let postgres: Promise<ServedPostgres> | undefined;
const served = (): Promise<ServedPostgres> => {
  postgres ??= servedPostgres();
  return postgres;
};
afterAll(async () => (await postgres)?.close());

agentApiConformance(
  "pi-durable on PostgreSQL, in process",
  durableSubject(async (directory) => openPostgresStorage((await served()).url, directory)),
);
