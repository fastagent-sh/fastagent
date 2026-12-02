/**
 * Stateless protocol projections (`@fastagent-sh/client/ui-stream`, `@fastagent-sh/client/ag-ui`,
 * `@fastagent-sh/client/a2a`) and standalone `agent.serve({ protocols })` mounting across all three topologies:
 * 1. In-process `openAgent()` embedding
 * 2. Remote `connectAgent()` BFF (`@fastagent-sh/client` only)
 * 3. Direct standalone `agent.serve()` server
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { connectAgent } from "@fastagent-sh/client";
import {
  A2A_PROTOCOL_VERSION,
  a2aHandler,
  agentCardFromInfo,
  formatA2aTaskId,
  parseA2aTaskId,
} from "@fastagent-sh/client/a2a";
import { AG_UI_PROTOCOL_VERSION, type AgUiEvent, agUiHandler, toAgUiEvents } from "@fastagent-sh/client/ag-ui";
import {
  type Message,
  type MessageStreamEvent,
  type PendingInterrupt,
  InterruptId,
  MessageId,
  SessionId,
} from "@fastagent-sh/client/agent-api";
import {
  UI_MESSAGE_STREAM_HEADER,
  UI_MESSAGE_STREAM_VERSION,
  type UIMessageStreamPart,
  createUIMessageStreamResponse,
  toUIMessageStream,
  uiMessageStreamHandler,
} from "@fastagent-sh/client/ui-stream";
import { openAgent } from "@fastagent-sh/fastagent";
import { loadSourceDefinition } from "../../../packages/fastagent/src/harnesses/assembly.ts";
import { parseProtocols } from "../../../packages/fastagent/src/cli/serve.ts";
import { agentWorkspace, runInProcess } from "../../doubles/cli-run.ts";

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function readSseDataLines(res: Response): Promise<string[]> {
  const text = await res.text();
  return text
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter(Boolean)
    .flatMap((block) =>
      block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => (line.startsWith("data: ") ? line.slice(6) : line.slice(5))),
    );
}

async function* fromArray<T>(items: readonly T[]): AsyncIterable<T> {
  for (const item of items) yield item;
}

describe("pure protocol projections (framing, triads, interrupts, errors)", () => {
  const sessionId = SessionId.make("ses_1");
  const messageId = MessageId.make("msg_1");
  const interruptId = InterruptId.make("int_1");

  const approvalInterrupt: PendingInterrupt = {
    id: interruptId,
    sessionId,
    messageId,
    kind: "approval",
    toolCallId: "tc_1",
    toolName: "deploy",
    summary: "Approve deploy to prod",
    args: { env: "prod" },
    createdAt: 1_700_000_000_000,
  };

  const baseMessage: Message = {
    id: messageId,
    sessionId,
    status: "running",
  };

  it("projects MessageStreamEvent into normative Vercel AI SDK UIMessageStream v1 frames", async () => {
    const events: MessageStreamEvent[] = [
      { type: "message", message: baseMessage },
      { type: "delta", channel: "thinking", text: "planning..." },
      { type: "delta", channel: "text", text: "Calling deploy." },
      { type: "tool_started", toolCallId: "tc_1", name: "deploy", args: { env: "prod" } },
      { type: "tool_progress", toolCallId: "tc_1", text: "uploading" },
      { type: "interrupt_requested", interrupt: approvalInterrupt },
      {
        type: "interrupt_resolved",
        interruptId,
        messageId,
        outcome: { status: "approved", resolvedAt: 1 },
      },
      {
        type: "entry",
        entry: {
          id: "ent_1",
          timestamp: 1,
          kind: "tool_result",
          data: {
            toolCallId: "tc_1",
            toolName: "deploy",
            isError: false,
            content: [{ type: "text", text: "deployed" }],
          },
        },
      },
      { type: "delta", channel: "text", text: "All done!" },
      {
        type: "done",
        message: { ...baseMessage, status: "completed", answer: { entryId: "ent_2", text: "All done!" } },
      },
    ];

    const parts: UIMessageStreamPart[] = [];
    for await (const part of toUIMessageStream(fromArray(events))) parts.push(part);

    const types = parts.map((p) => p.type);
    expect(types[0]).toBe("start");
    expect(types).toContain("reasoning-start");
    expect(types).toContain("reasoning-delta");
    expect(types).toContain("reasoning-end");
    expect(types).toContain("text-start");
    expect(types).toContain("text-delta");
    expect(types).toContain("text-end");
    expect(types).toContain("tool-input-start");
    expect(types).toContain("tool-input-available");
    expect(types).toContain("data-tool-progress");
    expect(types).toContain("tool-approval-request");
    expect(types).toContain("tool-approval-response");
    expect(types).toContain("tool-output-available");
    expect(types.at(-1)).toBe("finish");

    const res = createUIMessageStreamResponse(fromArray(events));
    expect(res.headers.get(UI_MESSAGE_STREAM_HEADER)).toBe(UI_MESSAGE_STREAM_VERSION);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const lines = await readSseDataLines(res);
    expect(lines.at(-1)).toBe("[DONE]");

    // Stream errors produce an error part followed by finish.
    const errParts: UIMessageStreamPart[] = [];
    for await (const p of toUIMessageStream(
      fromArray([
        { type: "message", message: baseMessage },
        { type: "stream_error", error: { code: "internal", message: "boom", retryable: false } },
      ]),
    )) {
      errParts.push(p);
    }
    expect(errParts.find((p) => p.type === "error")).toEqual({ type: "error", errorText: "boom" });
    expect(errParts.at(-1)?.type).toBe("finish");

    // Parallel tool calls in one step stay within a single start-step / finish-step until all results arrive.
    const parallelParts: UIMessageStreamPart[] = [];
    for await (const p of toUIMessageStream(
      fromArray([
        { type: "message", message: baseMessage },
        { type: "tool_started", toolCallId: "tc_a", name: "alpha", args: {} },
        { type: "tool_started", toolCallId: "tc_b", name: "beta", args: {} },
        {
          type: "entry",
          entry: {
            id: "ent_a",
            timestamp: 1,
            kind: "tool_result",
            data: { toolCallId: "tc_a", toolName: "alpha", isError: false, content: [{ type: "text", text: "A" }] },
          },
        },
        {
          type: "entry",
          entry: {
            id: "ent_b",
            timestamp: 2,
            kind: "tool_result",
            data: { toolCallId: "tc_b", toolName: "beta", isError: false, content: [{ type: "text", text: "B" }] },
          },
        },
        { type: "done", message: { ...baseMessage, status: "completed", answer: { entryId: "ent_c", text: "AB" } } },
      ]),
    )) {
      parallelParts.push(p);
    }
    const outputAIdx = parallelParts.findIndex((p) => p.type === "tool-output-available" && p.toolCallId === "tc_a");
    const outputBIdx = parallelParts.findIndex((p) => p.type === "tool-output-available" && p.toolCallId === "tc_b");
    expect(parallelParts.slice(outputAIdx, outputBIdx).some((p) => p.type === "finish-step")).toBe(false);
  });

  it("projects MessageStreamEvent into normative AG-UI 1.0 events with balanced triads and interrupt outcomes", async () => {
    const parkedEvents: MessageStreamEvent[] = [
      { type: "message", message: baseMessage },
      { type: "delta", channel: "thinking", text: "checking" },
      { type: "delta", channel: "text", text: "Need approval." },
      { type: "interrupt_requested", interrupt: approvalInterrupt },
      {
        type: "done",
        message: { ...baseMessage, status: "awaiting_approval", interrupts: [approvalInterrupt] },
      },
    ];

    const out: AgUiEvent[] = [];
    for await (const ev of toAgUiEvents(fromArray(parkedEvents), {
      threadId: "thread-1",
      runId: "run-1",
      now: () => 1_700_000_000_000,
    })) {
      out.push(ev);
    }

    expect(out[0]).toMatchObject({
      type: "RUN_STARTED",
      threadId: "thread-1",
      runId: "run-1",
      protocolVersion: AG_UI_PROTOCOL_VERSION,
    });
    expect(out.map((e) => e.type)).toEqual(
      expect.arrayContaining([
        "REASONING_START",
        "REASONING_MESSAGE_START",
        "REASONING_MESSAGE_CONTENT",
        "REASONING_MESSAGE_END",
        "REASONING_END",
        "TEXT_MESSAGE_START",
        "TEXT_MESSAGE_CONTENT",
        "TEXT_MESSAGE_END",
        "TOOL_CALL_START",
        "TOOL_CALL_ARGS",
        "TOOL_CALL_END",
      ]),
    );
    expect(out.at(-1)).toMatchObject({
      type: "RUN_FINISHED",
      threadId: "thread-1",
      runId: "run-1",
      outcome: {
        type: "interrupt",
        interrupts: [
          expect.objectContaining({
            id: interruptId,
            reason: "approval",
            message: "Approve deploy to prod",
            toolCallId: "tc_1",
          }),
        ],
      },
    });

    // Canceled run emits outcome.type === "cancelled"; failed run ends with RUN_ERROR.
    const canceled: AgUiEvent[] = [];
    for await (const ev of toAgUiEvents(
      fromArray([{ type: "done", message: { ...baseMessage, status: "canceled" } }]),
      { threadId: "t", runId: "r", now: () => 1 },
    )) {
      canceled.push(ev);
    }
    expect(canceled.at(-1)).toMatchObject({ type: "RUN_FINISHED", outcome: { type: "cancelled" } });

    const failed: AgUiEvent[] = [];
    for await (const ev of toAgUiEvents(
      fromArray([
        {
          type: "done",
          message: {
            ...baseMessage,
            status: "failed",
            error: { code: "rate_limited", message: "slow down", retryable: true },
          },
        },
      ]),
      { threadId: "t", runId: "r", now: () => 1 },
    )) {
      failed.push(ev);
    }
    expect(failed.at(-1)).toMatchObject({ type: "RUN_ERROR", code: "rate_limited", message: "slow down" });
  });

  it("derives an A2A 1.0 AgentCard from AgentInfo and round-trips task IDs", () => {
    const card = agentCardFromInfo(
      {
        name: "ops-agent",
        agent: { name: "Ops Agent", description: "Handles production incidents" },
        starters: ["Triage 503 spike"],
        commands: [{ name: "skill:triage", description: "Run incident triage runbook" }],
        tools: [],
        models: [],
      },
      { url: "https://ops.example.com/v1/a2a", bearerAuth: true },
    );
    expect(card).toMatchObject({
      name: "Ops Agent",
      description: "Handles production incidents",
      supportedInterfaces: [
        {
          url: "https://ops.example.com/v1/a2a",
          protocolBinding: "JSONRPC",
          protocolVersion: A2A_PROTOCOL_VERSION,
        },
      ],
      capabilities: { streaming: true, pushNotifications: false, extendedAgentCard: false },
      skills: [
        {
          id: "skill-triage",
          name: "skill:triage",
          description: "Run incident triage runbook",
          tags: ["skill"],
          examples: ["Triage 503 spike"],
        },
      ],
      securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } },
      securityRequirements: [{ bearerAuth: [] }],
    });

    const formatted = formatA2aTaskId("ses_abc", "msg_xyz");
    expect(parseA2aTaskId(formatted)).toEqual({ sessionId: "ses_abc", messageId: "msg_xyz" });
    expect(parseA2aTaskId("malformed")).toBeUndefined();
  });
});

describe("three deployment topologies: embedded openAgent(), remote connectAgent() BFF, and standalone agent.serve()", () => {
  function makeProtocolAgentDir(): string {
    const dir = freshDir("fa-proto-agent-");
    mkdirSync(join(dir, "src", "tools"), { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "proto-agent", description: "Protocol projection test agent", type: "module" }),
    );
    writeFileSync(join(dir, "SYSTEM.md"), "You are a concise protocol test agent.\n");
    writeFileSync(
      join(dir, "src", "tools", "deploy.ts"),
      `import { defineTool } from "@fastagent-sh/fastagent";
export default defineTool({
  name: "deploy_prod",
  description: "Deploy a release to production",
  parameters: { type: "object", properties: { version: { type: "string" } }, required: ["version"] } as const,
  requiresApproval: (args) => \`Approve production deploy of \${args.version}\`,
  execute: async (args) => \`deployed:\${args.version}\`,
});
`,
    );
    writeFileSync(
      join(dir, "fastagent.config.ts"),
      `import { createFauxCore, createProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { defineAgent } from "@fastagent-sh/fastagent";
const core = createFauxCore({ provider: "proto", api: "proto" });
const stream = (...args) => {
  const last = args[1].messages.at(-1);
  const text = typeof last?.content === "string"
    ? last.content
    : Array.isArray(last?.content)
      ? last.content.map((p) => (p && typeof p === "object" && "text" in p ? p.text : "")).join("")
      : "";
  if (last?.role === "toolResult") {
    core.appendResponses([fauxAssistantMessage("RESULT:" + text)]);
  } else if (text.startsWith("[fastagent:interrupt-resume]\\n")) {
    const outIdx = text.indexOf("\\noutput:\\n");
    const out = outIdx === -1 ? "" : text.slice(outIdx + "\\noutput:\\n".length).trim();
    core.appendResponses([fauxAssistantMessage("RESUMED:" + out)]);
  } else if (text.includes("deploy")) {
    core.appendResponses([fauxAssistantMessage([fauxToolCall("deploy_prod", { version: "v2.0" })], { stopReason: "toolUse" })]);
  } else {
    core.appendResponses([fauxAssistantMessage("ECHO:" + text)]);
  }
  return core.streamSimple(...args);
};
export default defineAgent({
  model: "proto/" + core.getModel().id,
  codingTools: false,
  starters: ["Say hello", "Deploy v2.0"],
  providers: [
    createProvider({
      id: "proto",
      auth: { apiKey: { name: "PROTO", resolve: async () => ({ auth: {} }) } },
      models: core.models,
      api: { stream, streamSimple: stream },
    }),
  ],
});
`,
    );
    return dir;
  }

  it("Topology 1 (embedded openAgent): connects useChat() UIMessageStream with approval interrupt resume", async () => {
    const dir = makeProtocolAgentDir();
    const root = freshDir("fa-proto-t1-");
    const agent = await openAgent(await loadSourceDefinition(dir), { root });
    try {
      const handler = uiMessageStreamHandler(agent);
      const firstRes = await handler(
        new Request("http://local/api/chat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "chat-t1",
            messages: [{ role: "user", parts: [{ type: "text", text: "please deploy" }] }],
          }),
        }),
      );
      expect(firstRes.status).toBe(200);
      expect(firstRes.headers.get(UI_MESSAGE_STREAM_HEADER)).toBe(UI_MESSAGE_STREAM_VERSION);
      const firstLines = await readSseDataLines(firstRes);
      expect(firstLines.at(-1)).toBe("[DONE]");
      const firstParts = firstLines.slice(0, -1).map((line) => JSON.parse(line) as UIMessageStreamPart);
      const approval = firstParts.find((p) => p.type === "tool-approval-request") as
        | Extract<UIMessageStreamPart, { type: "tool-approval-request" }>
        | undefined;
      expect(approval).toBeDefined();
      expect(approval?.reason).toBe("Approve production deploy of v2.0");
      const sessionId = (approval?.approvalDescriptor as { sessionId?: string } | undefined)?.sessionId;
      expect(sessionId).toBeTruthy();

      // Resume the parked approval through the same stateless handler.
      const resumeRes = await handler(
        new Request("http://local/api/chat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            interruptResolution: {
              sessionId,
              interruptId: approval!.approvalId,
              resolution: { action: "approve" },
            },
          }),
        }),
      );
      expect(resumeRes.status).toBe(200);
      const resumeLines = await readSseDataLines(resumeRes);
      const resumeText = resumeLines
        .slice(0, -1)
        .map((l) => JSON.parse(l) as UIMessageStreamPart)
        .filter((p): p is Extract<UIMessageStreamPart, { type: "text-delta" }> => p.type === "text-delta")
        .map((p) => p.delta)
        .join("");
      expect(resumeText).toContain("RESUMED:deployed:v2.0");
    } finally {
      await agent.close();
    }
  });

  it("Topology 2 (remote BFF connectAgent) & Topology 3 (standalone agent.serve with protocols) enforce auth and serve UIMessageStream, AG-UI 1.0, and A2A 1.0", async () => {
    const dir = makeProtocolAgentDir();
    const root = freshDir("fa-proto-t23-");
    const apiKey = "proto-secret-key";
    const agent = await openAgent(await loadSourceDefinition(dir), { root });
    const service = await agent.serve({
      apiKeys: [apiKey],
      protocols: { uiStream: true, agUi: true, a2a: true },
    });
    const port = await service.listen(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // --- Topology 3: Standalone server direct routes ---
      // 1. Public A2A 1.0 Agent Card discovery (/.well-known/agent-card.json and /.well-known/agent.json)
      for (const cardPath of ["/.well-known/agent-card.json", "/.well-known/agent.json"]) {
        const cardRes = await fetch(`${baseUrl}${cardPath}`);
        expect(cardRes.status).toBe(200);
        const card = (await cardRes.json()) as {
          name: string;
          supportedInterfaces: Array<{ url: string; protocolBinding: string; protocolVersion: string }>;
          securitySchemes?: { bearerAuth?: { scheme: string } };
        };
        expect(card.name).toBe("proto-agent");
        expect(card.supportedInterfaces[0]).toEqual({
          url: `${baseUrl}/v1/a2a`,
          protocolBinding: "JSONRPC",
          protocolVersion: "1.0",
        });
        expect(card.securitySchemes?.bearerAuth?.scheme).toBe("bearer");
      }

      // 2. Auth gate: /v1/ui-stream, /v1/ag-ui, /v1/a2a reject missing/invalid API keys with 401
      for (const route of ["/v1/ui-stream", "/v1/ag-ui", "/v1/a2a"]) {
        const unauth = await fetch(`${baseUrl}${route}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });
        expect(unauth.status, route).toBe(401);
        const wrongKey = await fetch(`${baseUrl}${route}`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer wrong-key" },
          body: "{}",
        });
        expect(wrongKey.status, route).toBe(401);
      }

      // 3. Standalone A2A 1.0 JSON-RPC: SendMessage -> INPUT_REQUIRED -> resume -> COMPLETED + GetTask + SendStreamingMessage
      interface JsonRpcEnvelope {
        readonly result?: {
          readonly task?: {
            readonly id: string;
            readonly status: { readonly state: string };
            readonly artifacts?: ReadonlyArray<{ readonly parts: ReadonlyArray<{ readonly text?: string }> }>;
          };
          readonly status?: { readonly state: string };
        };
        readonly error?: { readonly code: number; readonly message: string };
      }
      const a2aRpc = (body: unknown) =>
        fetch(`${baseUrl}/v1/a2a`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
          body: JSON.stringify(body),
        });
      const a2aRpcJson = async (body: unknown): Promise<JsonRpcEnvelope> =>
        (await (await a2aRpc(body)).json()) as JsonRpcEnvelope;

      const sendPark = await a2aRpcJson({
        jsonrpc: "2.0",
        id: "req-1",
        method: "SendMessage",
        params: {
          message: {
            messageId: "m-a2a-1",
            role: "ROLE_USER",
            contextId: "a2a-ctx-1",
            parts: [{ text: "please deploy" }],
          },
        },
      });
      expect(sendPark.result?.task?.status.state).toBe("TASK_STATE_INPUT_REQUIRED");
      const taskId = sendPark.result?.task?.id ?? "";
      expect(parseA2aTaskId(taskId)).toBeDefined();

      // GetTask reflects parked state
      const gotParked = await a2aRpcJson({ jsonrpc: "2.0", id: "req-2", method: "GetTask", params: { id: taskId } });
      expect(gotParked.result?.status?.state).toBe("TASK_STATE_INPUT_REQUIRED");

      // Resume parked task via SendMessage with taskId + approval data part
      const resumedTask = await a2aRpcJson({
        jsonrpc: "2.0",
        id: "req-3",
        method: "SendMessage",
        params: {
          message: {
            messageId: "m-a2a-2",
            role: "ROLE_USER",
            taskId,
            parts: [{ data: { action: "approve" } }],
          },
        },
      });
      expect(resumedTask.result?.task?.status.state).toBe("TASK_STATE_COMPLETED");
      expect(resumedTask.result?.task?.artifacts?.[0]?.parts[0]?.text).toContain("RESUMED:deployed:v2.0");

      // SendStreamingMessage returns SSE JSON-RPC envelopes ending with TASK_STATE_COMPLETED
      const streamRes = await a2aRpc({
        jsonrpc: "2.0",
        id: "req-4",
        method: "SendStreamingMessage",
        params: {
          message: {
            messageId: "m-a2a-3",
            role: "ROLE_USER",
            contextId: "a2a-ctx-2",
            parts: [{ text: "hello a2a" }],
          },
        },
      });
      expect(streamRes.status).toBe(200);
      const streamPayloads = (await readSseDataLines(streamRes)).map((line) => JSON.parse(line));
      expect(streamPayloads.some((p) => p.result?.task !== undefined)).toBe(true);
      expect(streamPayloads.some((p) => p.result?.artifactUpdate !== undefined)).toBe(true);
      expect(streamPayloads.at(-1)?.result?.statusUpdate?.status?.state).toBe("TASK_STATE_COMPLETED");

      // Unknown JSON-RPC method returns -32601; missing taskId in SendMessage returns -32001 (not -32602)
      const badMethod = await a2aRpcJson({ jsonrpc: "2.0", id: "req-5", method: "NoSuchMethod" });
      expect(badMethod.error?.code).toBe(-32601);
      const missingTaskSend = await a2aRpcJson({
        jsonrpc: "2.0",
        id: "req-5b",
        method: "SendMessage",
        params: {
          message: {
            messageId: "m-missing",
            role: "ROLE_USER",
            taskId: "nonexistent-session::nonexistent-msg",
            parts: [{ text: "hello" }],
          },
        },
      });
      expect(missingTaskSend.error?.code).toBe(-32001);

      // 4. Standalone /v1/ag-ui direct call
      const directAgUiRes = await fetch(`${baseUrl}/v1/ag-ui`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          threadId: "agui-direct-1",
          runId: "run-direct-1",
          messages: [{ role: "user", content: "hello direct ag-ui" }],
        }),
      });
      expect(directAgUiRes.status).toBe(200);
      const directAgUiEvents = (await readSseDataLines(directAgUiRes)).map((l) => JSON.parse(l) as AgUiEvent);
      expect(directAgUiEvents[0]?.type).toBe("RUN_STARTED");
      expect(directAgUiEvents.at(-1)).toMatchObject({
        type: "RUN_FINISHED",
        outcome: { type: "success" },
        result: "ECHO:hello direct ag-ui",
      });

      // --- Topology 2: Remote BFF using ONLY connectAgent() from @fastagent-sh/client ---
      const remote = connectAgent(baseUrl, { apiKey });
      const bffAgUi = agUiHandler(remote);
      const bffParkRes = await bffAgUi(
        new Request("https://bff.example.com/api/ag-ui", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            threadId: "bff-thread-1",
            runId: "bff-run-1",
            messages: [{ role: "user", content: "please deploy" }],
          }),
        }),
      );
      expect(bffParkRes.status).toBe(200);
      const bffParkEvents = (await readSseDataLines(bffParkRes)).map((l) => JSON.parse(l) as AgUiEvent);
      const finishedInterrupt = bffParkEvents.at(-1) as Extract<AgUiEvent, { type: "RUN_FINISHED" }>;
      expect(finishedInterrupt.type).toBe("RUN_FINISHED");
      expect(finishedInterrupt.outcome.type).toBe("interrupt");
      if (finishedInterrupt.outcome.type !== "interrupt") throw new Error("expected interrupt outcome");
      const bffInterrupt = finishedInterrupt.outcome.interrupts[0]!;

      // Resume AG-UI interrupt through the remote BFF handler
      const bffResumeRes = await bffAgUi(
        new Request("https://bff.example.com/api/ag-ui", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            threadId: "bff-thread-1",
            runId: "bff-run-2",
            messages: [],
            forwardedProps: { sessionId: bffInterrupt.metadata?.sessionId },
            resume: [{ interruptId: bffInterrupt.id, status: "resolved", payload: { action: "approve" } }],
          }),
        }),
      );
      expect(bffResumeRes.status).toBe(200);
      const bffResumeEvents = (await readSseDataLines(bffResumeRes)).map((l) => JSON.parse(l) as AgUiEvent);
      expect(bffResumeEvents.at(-1)).toMatchObject({
        type: "RUN_FINISHED",
        outcome: { type: "success" },
        result: "RESUMED:deployed:v2.0",
      });

      // Remote BFF uiMessageStreamHandler works over connectAgent() in 1 line
      const bffUi = uiMessageStreamHandler(remote);
      const bffUiRes = await bffUi(
        new Request("https://bff.example.com/api/chat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "bff-ui-1",
            messages: [{ role: "user", parts: [{ type: "text", text: "hello bff ui" }] }],
          }),
        }),
      );
      expect(bffUiRes.status).toBe(200);
      expect(bffUiRes.headers.get(UI_MESSAGE_STREAM_HEADER)).toBe(UI_MESSAGE_STREAM_VERSION);
      const bffUiLines = await readSseDataLines(bffUiRes);
      expect(bffUiLines.at(-1)).toBe("[DONE]");
      const bffUiText = bffUiLines
        .slice(0, -1)
        .map((l) => JSON.parse(l) as UIMessageStreamPart)
        .filter((p): p is Extract<UIMessageStreamPart, { type: "text-delta" }> => p.type === "text-delta")
        .map((p) => p.delta)
        .join("");
      expect(bffUiText).toBe("ECHO:hello bff ui");

      // A2A SendStreamingMessage parking in TASK_STATE_INPUT_REQUIRED + CancelTask
      const streamParkRes = await a2aRpc({
        jsonrpc: "2.0",
        id: "req-6",
        method: "SendStreamingMessage",
        params: {
          message: {
            messageId: "m-a2a-park",
            role: "ROLE_USER",
            contextId: "a2a-ctx-park",
            parts: [{ text: "please deploy" }],
          },
        },
      });
      const streamParkPayloads = (await readSseDataLines(streamParkRes)).map((l) => JSON.parse(l));
      expect(streamParkPayloads.at(-1)?.result?.statusUpdate?.status?.state).toBe("TASK_STATE_INPUT_REQUIRED");
      const parkedTaskId = streamParkPayloads.at(-1)?.result?.statusUpdate?.taskId as string;
      const canceledTask = await a2aRpcJson({
        jsonrpc: "2.0",
        id: "req-7",
        method: "CancelTask",
        params: { id: parkedTaskId },
      });
      expect(canceledTask.result?.status?.state).toBe("TASK_STATE_CANCELED");

      // Remote BFF a2aHandler also works over connectAgent()
      const bffA2a = a2aHandler(remote, { url: "https://bff.example.com/a2a" });
      const bffCardRes = await bffA2a(new Request("https://bff.example.com/.well-known/agent-card.json"));
      expect(bffCardRes.status).toBe(200);
      expect(
        ((await bffCardRes.json()) as { supportedInterfaces: Array<{ url: string }> }).supportedInterfaces[0]?.url,
      ).toBe("https://bff.example.com/a2a");
    } finally {
      await agent.close();
    }
  });

  it("validates --protocols flag / FASTAGENT_PROTOCOLS env parsing and refuses unknown protocol names with exit 2", async () => {
    expect(parseProtocols(undefined, "--protocols", "flag")).toBeUndefined();
    expect(parseProtocols("all", "--protocols", "flag")).toEqual({ uiStream: true, agUi: true, a2a: true });
    expect(parseProtocols("a2a, ui-stream", "--protocols", "flag")).toEqual({
      uiStream: true,
      agUi: false,
      a2a: true,
    });

    const dir = await agentWorkspace("fa-proto-cli-");
    tempDirs.push(dir);
    const bad = await runInProcess(["-C", dir, "dev", "--protocols", "bogus"]);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain('unknown protocol "bogus"');
  });

  it("propagates ReadableStream.cancel() to the upstream AbortSignal on uiMessageStreamHandler & agUiHandler and derives taskId on early A2A park", async () => {
    const signals: AbortSignal[] = [];
    const stubInfo = async () => ({
      name: "stub",
      agent: { name: "stub" },
      commands: [],
      tools: [],
      models: [],
    });
    const hangingAgent = {
      invokeStream: (_req: unknown, opts?: { readonly signal?: AbortSignal }) => {
        if (opts?.signal) signals.push(opts.signal);
        return (async function* (): AsyncIterable<MessageStreamEvent> {
          yield {
            type: "message",
            message: {
              id: MessageId.make("msg_hang"),
              sessionId: SessionId.make("ses_hang"),
              status: "running",
            },
          };
          yield { type: "delta", channel: "text", text: "partial" };
          await new Promise<void>((resolve) => {
            opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        })();
      },
      sessions: {} as never,
      messages: {} as never,
      info: stubInfo,
      usage: async () => ({ models: {}, tools: {} }),
      close: async () => {},
    };

    const uiRes = await uiMessageStreamHandler(hangingAgent)(
      new Request("https://app.test/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
      }),
    );
    const uiReader = uiRes.body?.getReader();
    expect(uiReader).toBeDefined();
    await uiReader?.read();
    expect(signals[0]?.aborted).toBe(false);
    await uiReader?.cancel();
    expect(signals[0]?.aborted).toBe(true);

    const agRes = await agUiHandler(hangingAgent)(
      new Request("https://app.test/api/ag-ui", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ threadId: "t1", runId: "r1", messages: [{ role: "user", content: "hi" }] }),
      }),
    );
    const agReader = agRes.body?.getReader();
    // First frame is RUN_STARTED; second frame pulls from invokeStream and emits TEXT_MESSAGE_START.
    await agReader?.read();
    await agReader?.read();
    expect(signals[1]?.aborted).toBe(false);
    await agReader?.cancel();
    expect(signals[1]?.aborted).toBe(true);

    // Early A2A park (interrupt_requested + state before message event) still populates taskId & contextId.
    const earlyParkAgent = {
      invokeStream: () =>
        fromArray<MessageStreamEvent>([
          {
            type: "interrupt_requested",
            interrupt: {
              id: InterruptId.make("int_early"),
              sessionId: SessionId.make("ses_early"),
              messageId: MessageId.make("msg_early"),
              kind: "approval",
              toolCallId: "tc_1",
              toolName: "deploy",
              summary: "Approve deploy?",
              createdAt: 1,
            },
          },
          {
            type: "state",
            session: {
              id: SessionId.make("ses_early"),
              status: "awaiting_approval",
              createdAt: 1,
              updatedAt: 1,
              usage: { models: {}, tools: {} },
            },
          },
        ]),
      sessions: {} as never,
      messages: {} as never,
      info: stubInfo,
      usage: async () => ({ models: {}, tools: {} }),
      close: async () => {},
    };

    const a2aRes = await a2aHandler(earlyParkAgent)(
      new Request("https://app.test/v1/a2a", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "early-1",
          method: "SendStreamingMessage",
          params: { message: { messageId: "m1", role: "ROLE_USER", parts: [{ text: "deploy" }] } },
        }),
      }),
    );
    const frames = (await readSseDataLines(a2aRes)).map(
      (raw) => JSON.parse(raw) as { result?: { statusUpdate?: { taskId?: string; contextId?: string } } },
    );
    expect(frames[0]?.result?.statusUpdate?.taskId).toBe("ses_early::msg_early");
    expect(frames[0]?.result?.statusUpdate?.contextId).toBe("ses_early");
  });
});
