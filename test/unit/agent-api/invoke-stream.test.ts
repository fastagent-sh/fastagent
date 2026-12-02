import { describe, expect, it } from "vitest";
import { runInvokeJson, runInvokeStream } from "../../../packages/fastagent/src/cli/invoke-stream.ts";
import {
  type AgentErrorData,
  InterruptId,
  MessageId,
  type MessageStreamEvent,
  SessionId,
} from "../../../packages/client/src/agent-api.ts";

type InvokeEvent = MessageStreamEvent;
type Ending = { status: "completed" | "incomplete" | "canceled" } | { status: "failed"; error: AgentErrorData };
const id = MessageId.make("m1");
const sessionId = SessionId.make("s");
const message = { id, sessionId, status: "queued" } as const;
const delta = (text: string): InvokeEvent => ({ type: "delta", channel: "text", text });
const ended = (ending: Ending = { status: "completed" }): InvokeEvent => ({
  type: "done",
  message: { id, sessionId, ...ending },
});

/** A message recorded, then `events` as its session writes them. */
function stream(...events: InvokeEvent[]): AsyncIterable<MessageStreamEvent> {
  return (async function* () {
    yield { type: "message", message };
    yield* events;
  })();
}

/** Capture the two sinks runInvokeStream writes to (out = reply text, err = diagnostics). */
function sinks() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, outFn: (s: string) => out.push(s), errFn: (s: string) => err.push(s) };
}

describe("runInvokeStream", () => {
  it("streams text to out and exits 0 on a completed run (err stays empty)", async () => {
    const s = sinks();
    const code = await runInvokeStream(stream(delta("Red, "), delta("blue"), ended()), s.outFn, s.errFn);
    expect(code).toBe(0);
    expect(s.out.join("")).toBe("Red, blue");
    expect(s.err).toEqual([]);
  });

  it("a failed run exits 1 with the reason on err — the CI-gating guarantee", async () => {
    const s = sinks();
    const error = { code: "model_error", message: "boom", retryable: true };
    const code = await runInvokeStream(stream(delta("hmm"), ended({ status: "failed", error })), s.outFn, s.errFn);
    expect(code).toBe(1);
    expect(s.err.join("\n")).toMatch(/failed: model_error: boom \(retryable\)/);
    expect(s.out.join("")).toBe("hmm"); // text still went to out, never err
  });

  it("prints interrupt diagnostics on stderr, and exits 2 immediately when stopOnInterrupt is enabled", async () => {
    const interrupt = {
      id: InterruptId.make("int_1"),
      sessionId,
      messageId: id,
      kind: "approval" as const,
      toolCallId: "tc_1",
      toolName: "deploy",
      summary: "Approve deploy to prod",
      createdAt: 1,
    };
    let closedEarly = false;
    const hangingStream: AsyncIterable<MessageStreamEvent> = {
      async *[Symbol.asyncIterator]() {
        try {
          yield { type: "message", message };
          yield { type: "interrupt_requested", interrupt };
          yield {
            type: "state",
            session: {
              id: sessionId,
              status: "awaiting_approval",
              interrupts: [interrupt],
              usage: { models: {}, tools: {} },
            },
          };
          await new Promise<never>(() => {});
        } finally {
          closedEarly = true;
        }
      },
    };
    const s = sinks();
    const stopCode = await runInvokeStream(hangingStream, s.outFn, s.errFn, undefined, { stopOnInterrupt: true });
    expect(stopCode).toBe(2);
    expect(closedEarly).toBe(true);
    expect(s.err.join("\n")).toContain("[interrupt] deploy: Approve deploy to prod (int_1)");
    expect(s.err.join("\n")).toContain("paused (awaiting_approval)");

    const jsonLines: string[] = [];
    const jsonCode = await runInvokeJson(hangingStream, (l) => jsonLines.push(l), { stopOnInterrupt: true });
    expect(jsonCode).toBe(2);
    expect(JSON.parse(jsonLines.at(-1) ?? "{}")).toEqual({ type: "unfinished", reason: "awaiting_approval" });

    const liveSinks = sinks();
    const liveCode = await runInvokeStream(
      stream(
        { type: "interrupt_requested", interrupt },
        {
          type: "interrupt_resolved",
          interruptId: interrupt.id,
          messageId: id,
          outcome: { status: "approved", resolvedAt: 1 },
        },
        delta("deployed"),
        ended(),
      ),
      liveSinks.outFn,
      liveSinks.errFn,
    );
    expect(liveCode).toBe(0);
    expect(liveSinks.out.join("")).toBe("deployed");
    expect(liveSinks.err).toEqual(["[interrupt] deploy: Approve deploy to prod (int_1)", "[interrupt] int_1 approved"]);
  });
});
