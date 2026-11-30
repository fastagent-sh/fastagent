/**
 * Stateless AG-UI 1.0 SSE projection (`docs.ag-ui.com/spec/1.0`).
 * Maps FastAgent's durable `MessageStreamEvent` and `PendingInterrupt` model to normative AG-UI 1.0 events
 * with balanced open/close triads and zero Node.js dependencies.
 */
import {
  type InterruptResolution,
  type Message,
  type MessageStreamEvent,
  type PendingInterrupt,
  type SendRequest,
  isAwaitingAction,
} from "../agent-api.ts";
import {
  type ProtocolAgent,
  type SendContentPart,
  type SessionTarget,
  errorSummary,
  extractToolResultData,
  linkAbortSignal,
  parseDataUrlImage,
  randomId,
  resolveAndStreamAgent,
  sseHeaders,
  sseReadableStream,
  streamIntoAgent,
  toSendContent,
} from "./shared.ts";

export const AG_UI_PROTOCOL_VERSION = "1.0";

export interface AgUiInterrupt {
  readonly id: string;
  readonly reason: string;
  readonly message?: string;
  readonly toolCallId?: string;
  readonly responseSchema?: Record<string, unknown>;
  readonly metadata?: Record<string, unknown>;
}

export type AgUiRunFinishedOutcome =
  | { readonly type: "success" }
  | { readonly type: "interrupt"; readonly interrupts: readonly AgUiInterrupt[] }
  | { readonly type: "cancelled" };

export type AgUiEvent =
  | {
      readonly type: "RUN_STARTED";
      readonly threadId: string;
      readonly runId: string;
      readonly protocolVersion: string;
      readonly timestamp: number;
      readonly metadata?: Record<string, unknown>;
    }
  | {
      readonly type: "RUN_FINISHED";
      readonly threadId: string;
      readonly runId: string;
      readonly outcome: AgUiRunFinishedOutcome;
      readonly result?: unknown;
      readonly timestamp: number;
      readonly metadata?: Record<string, unknown>;
    }
  | {
      readonly type: "RUN_ERROR";
      readonly message: string;
      readonly code?: string;
      readonly timestamp: number;
    }
  | { readonly type: "STEP_STARTED"; readonly stepName: string; readonly timestamp: number }
  | { readonly type: "STEP_FINISHED"; readonly stepName: string; readonly timestamp: number }
  | {
      readonly type: "TEXT_MESSAGE_START";
      readonly messageId: string;
      readonly role: "assistant";
      readonly timestamp: number;
    }
  | {
      readonly type: "TEXT_MESSAGE_CONTENT";
      readonly messageId: string;
      readonly delta: string;
      readonly timestamp: number;
    }
  | { readonly type: "TEXT_MESSAGE_END"; readonly messageId: string; readonly timestamp: number }
  | { readonly type: "REASONING_START"; readonly messageId: string; readonly timestamp: number }
  | {
      readonly type: "REASONING_MESSAGE_START";
      readonly messageId: string;
      readonly role: "reasoning";
      readonly timestamp: number;
    }
  | {
      readonly type: "REASONING_MESSAGE_CONTENT";
      readonly messageId: string;
      readonly delta: string;
      readonly timestamp: number;
    }
  | { readonly type: "REASONING_MESSAGE_END"; readonly messageId: string; readonly timestamp: number }
  | { readonly type: "REASONING_END"; readonly messageId: string; readonly timestamp: number }
  | {
      readonly type: "TOOL_CALL_START";
      readonly toolCallId: string;
      readonly toolCallName: string;
      readonly parentMessageId?: string;
      readonly timestamp: number;
    }
  | { readonly type: "TOOL_CALL_ARGS"; readonly toolCallId: string; readonly delta: string; readonly timestamp: number }
  | { readonly type: "TOOL_CALL_END"; readonly toolCallId: string; readonly timestamp: number }
  | {
      readonly type: "TOOL_CALL_RESULT";
      readonly messageId: string;
      readonly toolCallId: string;
      readonly content: string;
      readonly role: "tool";
      readonly timestamp: number;
    }
  | { readonly type: "CUSTOM"; readonly name: string; readonly value: unknown; readonly timestamp: number };

export interface AgUiResumeEntry {
  readonly interruptId: string;
  readonly status: "resolved" | "cancelled";
  readonly payload?: unknown;
  readonly metadata?: Record<string, unknown>;
}

export interface AgUiRunInput {
  readonly threadId: string;
  readonly runId: string;
  readonly protocolVersion?: string;
  readonly parentRunId?: string;
  readonly messages: readonly {
    readonly id?: string;
    readonly role: string;
    readonly content?: string | readonly unknown[];
  }[];
  readonly resume?: readonly AgUiResumeEntry[];
  readonly forwardedProps?: Record<string, unknown>;
}

export interface AgUiStreamOptions {
  readonly threadId: string;
  readonly runId: string;
  readonly includeReasoning?: boolean;
  readonly now?: () => number;
  readonly onMessage?: (message: Message) => void;
}

export interface AgUiResponseOptions extends AgUiStreamOptions {
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface AgUiHandlerOptions {
  readonly includeReasoning?: boolean;
  readonly now?: () => number;
  readonly onMessage?: (message: Message) => void;
  readonly resolveTarget?: (
    req: Request,
    input: AgUiRunInput,
  ) => Promise<SessionTarget | undefined> | SessionTarget | undefined;
  readonly headers?: Readonly<Record<string, string>>;
}

function toAgUiInterrupt(interrupt: PendingInterrupt): AgUiInterrupt {
  return {
    id: interrupt.id,
    reason: interrupt.kind,
    message: interrupt.summary,
    toolCallId: interrupt.toolCallId,
    ...(interrupt.inputSchema === undefined
      ? {}
      : { responseSchema: interrupt.inputSchema as Record<string, unknown> }),
    metadata: {
      sessionId: interrupt.sessionId,
      messageId: interrupt.messageId,
      toolName: interrupt.toolName,
      ...(interrupt.args === undefined ? {} : { args: interrupt.args }),
    },
  };
}

/**
 * Statelessly project FastAgent `MessageStreamEvent` items into normative AG-UI 1.0 events.
 * Guarantees `RUN_STARTED` opens the stream, all open spans close before `RUN_FINISHED`, and failures end with `RUN_ERROR`.
 */
export async function* toAgUiEvents(
  events: AsyncIterable<MessageStreamEvent>,
  options: AgUiStreamOptions,
): AsyncIterable<AgUiEvent> {
  const { threadId, runId } = options;
  const includeReasoning = options.includeReasoning !== false;
  const now = options.now ?? (() => Date.now());

  let runStarted = false;
  let activeMessageId: string | undefined;
  let activeReasoningId: string | undefined;
  let emittedAnyText = false;
  let sessionId: string | undefined;
  let parentMessageId = runId;
  const openedTools = new Set<string>();
  const collectedInterrupts = new Map<string, PendingInterrupt>();
  let terminalEmitted = false;

  const ensureRunStarted = function* (): Generator<AgUiEvent> {
    if (runStarted) return;
    runStarted = true;
    yield {
      type: "RUN_STARTED",
      threadId,
      runId,
      protocolVersion: AG_UI_PROTOCOL_VERSION,
      timestamp: now(),
      ...(sessionId === undefined ? {} : { metadata: { sessionId } }),
    };
  };

  const closeReasoning = function* (): Generator<AgUiEvent> {
    if (activeReasoningId === undefined) return;
    const id = activeReasoningId;
    activeReasoningId = undefined;
    yield { type: "REASONING_MESSAGE_END", messageId: id, timestamp: now() };
    yield { type: "REASONING_END", messageId: id, timestamp: now() };
  };

  const closeText = function* (): Generator<AgUiEvent> {
    if (activeMessageId === undefined) return;
    const id = activeMessageId;
    activeMessageId = undefined;
    yield { type: "TEXT_MESSAGE_END", messageId: id, timestamp: now() };
  };

  yield* ensureRunStarted();

  for await (const event of events) {
    switch (event.type) {
      case "message": {
        options.onMessage?.(event.message);
        sessionId = event.message.sessionId;
        parentMessageId = event.message.id;
        yield {
          type: "CUSTOM",
          name: "fastagent:session",
          value: { sessionId: event.message.sessionId, messageId: event.message.id, status: event.message.status },
          timestamp: now(),
        };
        break;
      }

      case "delta": {
        if (event.channel === "thinking") {
          if (!includeReasoning || event.text.length === 0) break;
          yield* closeText();
          if (activeReasoningId === undefined) {
            activeReasoningId = randomId("reasoning");
            yield { type: "REASONING_START", messageId: activeReasoningId, timestamp: now() };
            yield {
              type: "REASONING_MESSAGE_START",
              messageId: activeReasoningId,
              role: "reasoning",
              timestamp: now(),
            };
          }
          yield {
            type: "REASONING_MESSAGE_CONTENT",
            messageId: activeReasoningId,
            delta: event.text,
            timestamp: now(),
          };
        } else {
          if (event.text.length === 0) break;
          yield* closeReasoning();
          if (activeMessageId === undefined) {
            activeMessageId = randomId("msg");
            yield { type: "TEXT_MESSAGE_START", messageId: activeMessageId, role: "assistant", timestamp: now() };
          }
          emittedAnyText = true;
          yield { type: "TEXT_MESSAGE_CONTENT", messageId: activeMessageId, delta: event.text, timestamp: now() };
        }
        break;
      }

      case "tool_started": {
        yield* closeReasoning();
        yield* closeText();
        openedTools.add(event.toolCallId);
        yield {
          type: "TOOL_CALL_START",
          toolCallId: event.toolCallId,
          toolCallName: event.name,
          parentMessageId,
          timestamp: now(),
        };
        yield {
          type: "TOOL_CALL_ARGS",
          toolCallId: event.toolCallId,
          delta: JSON.stringify(event.args ?? {}),
          timestamp: now(),
        };
        yield { type: "TOOL_CALL_END", toolCallId: event.toolCallId, timestamp: now() };
        break;
      }

      case "tool_progress": {
        yield {
          type: "CUSTOM",
          name: "fastagent:tool_progress",
          value: {
            toolCallId: event.toolCallId,
            text: event.text,
            ...(event.output === undefined ? {} : { output: event.output }),
          },
          timestamp: now(),
        };
        break;
      }

      case "interrupt_requested": {
        collectedInterrupts.set(event.interrupt.id, event.interrupt);
        if (
          event.interrupt.kind === "approval" &&
          event.interrupt.toolCallId !== undefined &&
          !openedTools.has(event.interrupt.toolCallId)
        ) {
          yield* closeReasoning();
          yield* closeText();
          openedTools.add(event.interrupt.toolCallId);
          yield {
            type: "TOOL_CALL_START",
            toolCallId: event.interrupt.toolCallId,
            toolCallName: event.interrupt.toolName ?? "tool",
            parentMessageId,
            timestamp: now(),
          };
          yield {
            type: "TOOL_CALL_ARGS",
            toolCallId: event.interrupt.toolCallId,
            delta: JSON.stringify(event.interrupt.args ?? {}),
            timestamp: now(),
          };
          yield { type: "TOOL_CALL_END", toolCallId: event.interrupt.toolCallId, timestamp: now() };
        }
        break;
      }

      case "interrupt_resolved": {
        collectedInterrupts.delete(event.interruptId);
        break;
      }

      case "entry": {
        const toolResult = extractToolResultData(event.entry);
        if (toolResult !== undefined) {
          yield* closeReasoning();
          yield* closeText();
          if (!openedTools.has(toolResult.toolCallId)) {
            openedTools.add(toolResult.toolCallId);
            yield {
              type: "TOOL_CALL_START",
              toolCallId: toolResult.toolCallId,
              toolCallName: toolResult.toolName || "tool",
              parentMessageId,
              timestamp: now(),
            };
            yield { type: "TOOL_CALL_END", toolCallId: toolResult.toolCallId, timestamp: now() };
          }
          yield {
            type: "TOOL_CALL_RESULT",
            messageId: event.entry.id,
            toolCallId: toolResult.toolCallId,
            content: toolResult.text,
            role: "tool",
            timestamp: now(),
          };
        }
        break;
      }

      case "done": {
        options.onMessage?.(event.message);
        sessionId = event.message.sessionId;
        for (const item of event.message.interrupts ?? []) {
          collectedInterrupts.set(item.id, item);
        }
        if (!emittedAnyText && event.message.answer?.text) {
          yield* closeReasoning();
          const msgId = event.message.answer.entryId || randomId("msg");
          yield { type: "TEXT_MESSAGE_START", messageId: msgId, role: "assistant", timestamp: now() };
          yield { type: "TEXT_MESSAGE_CONTENT", messageId: msgId, delta: event.message.answer.text, timestamp: now() };
          yield { type: "TEXT_MESSAGE_END", messageId: msgId, timestamp: now() };
          emittedAnyText = true;
        }
        yield* closeReasoning();
        yield* closeText();
        terminalEmitted = true;

        if (event.message.status === "failed") {
          yield {
            type: "RUN_ERROR",
            message: event.message.error?.message ?? "Run failed",
            ...(event.message.error?.code === undefined ? {} : { code: event.message.error.code }),
            timestamp: now(),
          };
        } else if (event.message.status === "canceled") {
          yield {
            type: "RUN_FINISHED",
            threadId,
            runId,
            outcome: { type: "cancelled" },
            timestamp: now(),
            ...(sessionId === undefined ? {} : { metadata: { sessionId, messageId: event.message.id } }),
          };
        } else if (
          (event.message.status === "awaiting_approval" || event.message.status === "input_required") &&
          collectedInterrupts.size > 0
        ) {
          yield {
            type: "RUN_FINISHED",
            threadId,
            runId,
            outcome: {
              type: "interrupt",
              interrupts: [...collectedInterrupts.values()].map(toAgUiInterrupt),
            },
            timestamp: now(),
            ...(sessionId === undefined ? {} : { metadata: { sessionId, messageId: event.message.id } }),
          };
        } else {
          yield {
            type: "RUN_FINISHED",
            threadId,
            runId,
            outcome: { type: "success" },
            ...(event.message.answer?.text === undefined ? {} : { result: event.message.answer.text }),
            timestamp: now(),
            ...(sessionId === undefined ? {} : { metadata: { sessionId, messageId: event.message.id } }),
          };
        }
        break;
      }

      case "stream_error": {
        yield* closeReasoning();
        yield* closeText();
        terminalEmitted = true;
        yield {
          type: "RUN_ERROR",
          message: event.error.message,
          code: event.error.code,
          timestamp: now(),
        };
        break;
      }

      case "state": {
        if (collectedInterrupts.size > 0 && isAwaitingAction(event.session)) {
          yield* closeReasoning();
          yield* closeText();
          terminalEmitted = true;
          yield {
            type: "RUN_FINISHED",
            threadId,
            runId,
            outcome: {
              type: "interrupt",
              interrupts: [...collectedInterrupts.values()].map(toAgUiInterrupt),
            },
            timestamp: now(),
            ...(sessionId === undefined ? {} : { metadata: { sessionId, messageId: parentMessageId } }),
          };
          return;
        }
        break;
      }

      case "retrying":
      case "compaction_started":
      case "compaction_failed":
        break;
    }
  }

  if (!terminalEmitted) {
    yield* closeReasoning();
    yield* closeText();
    yield {
      type: "RUN_FINISHED",
      threadId,
      runId,
      outcome: { type: "success" },
      timestamp: now(),
    };
  }
}

/**
 * Create a Web `Response` streaming AG-UI 1.0 SSE frames.
 */
export function createAgUiResponse(events: AsyncIterable<MessageStreamEvent>, options: AgUiResponseOptions): Response {
  const { controller, cleanup } = linkAbortSignal(options.signal);
  const now = options.now ?? (() => Date.now());

  async function* serialize(): AsyncIterable<string> {
    try {
      for await (const ev of toAgUiEvents(events, options)) {
        yield JSON.stringify(ev);
      }
    } finally {
      cleanup();
    }
  }

  const stream = sseReadableStream(serialize(), {
    abortController: controller,
    formatError: (error) => {
      const summary = errorSummary(error);
      return JSON.stringify({
        type: "RUN_ERROR",
        message: summary.message,
        code: summary.code,
        timestamp: now(),
      } satisfies AgUiEvent);
    },
  });

  return new Response(stream, {
    status: 200,
    headers: sseHeaders(options.headers),
  });
}

function extractUserContentFromAgUi(messages: AgUiRunInput["messages"]): SendRequest["content"] | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== "user") continue;
    const parts: SendContentPart[] = [];
    if (typeof msg.content === "string" && msg.content.length > 0) {
      parts.push({ type: "text", text: msg.content });
    } else if (Array.isArray(msg.content)) {
      for (const rawPart of msg.content) {
        if (!rawPart || typeof rawPart !== "object") continue;
        const part = rawPart as {
          type?: unknown;
          text?: unknown;
          source?: { type?: unknown; value?: unknown; mimeType?: unknown };
        };
        if (part.type === "text" && typeof part.text === "string" && part.text.length > 0) {
          parts.push({ type: "text", text: part.text });
        } else if (
          part.type === "image" &&
          part.source &&
          part.source.type === "data" &&
          typeof part.source.value === "string" &&
          typeof part.source.mimeType === "string"
        ) {
          parts.push({ type: "image", mimeType: part.source.mimeType, data: part.source.value });
        } else if (part.type === "image" && part.source && typeof part.source.value === "string") {
          const img = parseDataUrlImage(
            part.source.value,
            typeof part.source.mimeType === "string" ? part.source.mimeType : undefined,
          );
          if (img !== undefined) parts.push(img);
        }
      }
    }
    return toSendContent(parts);
  }
  return undefined;
}

function toInterruptResolution(entry: AgUiResumeEntry): InterruptResolution {
  if (entry.status === "cancelled") {
    return { action: "deny", reason: "cancelled by caller" };
  }
  const payload = entry.payload;
  if (payload === true) return { action: "approve" };
  if (payload === false) return { action: "deny" };
  if (typeof payload === "object" && payload !== null && !Array.isArray(payload)) {
    const obj = payload as { action?: unknown; approved?: unknown; reason?: unknown; input?: unknown };
    if (obj.action === "approve" || obj.approved === true) return { action: "approve" };
    if (obj.action === "deny" || obj.approved === false) {
      return {
        action: "deny",
        ...(typeof obj.reason === "string" ? { reason: obj.reason } : {}),
      };
    }
    if (obj.action === "submit" && typeof obj.input === "object" && obj.input !== null && !Array.isArray(obj.input)) {
      return { action: "submit", input: obj.input as Record<string, never> };
    }
    return { action: "submit", input: obj as Record<string, never> };
  }
  return { action: "approve" };
}

/**
 * Stateless Web `Request -> Response` handler serving AG-UI 1.0 `RunAgentInput` over SSE
 * against any FastAgent (`openAgent()` or `connectAgent()`).
 */
export function agUiHandler(
  agent: ProtocolAgent,
  options: AgUiHandlerOptions = {},
): (req: Request) => Promise<Response> {
  return async (req: Request): Promise<Response> => {
    if (req.method !== "POST") {
      return Response.json(
        { error: { code: "invalid_request", message: "Method not allowed; use POST" } },
        { status: 405 },
      );
    }
    let input: AgUiRunInput;
    try {
      const parsed = await req.json();
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return Response.json(
          { error: { code: "invalid_request", message: "Request body must be a JSON object" } },
          { status: 400 },
        );
      }
      const raw = parsed as Partial<AgUiRunInput>;
      if (typeof raw.threadId !== "string" || raw.threadId.trim() === "") {
        return Response.json({ error: { code: "invalid_request", message: "threadId is required" } }, { status: 400 });
      }
      if (typeof raw.runId !== "string" || raw.runId.trim() === "") {
        return Response.json({ error: { code: "invalid_request", message: "runId is required" } }, { status: 400 });
      }
      if (!Array.isArray(raw.messages)) {
        return Response.json(
          { error: { code: "invalid_request", message: "messages must be an array" } },
          { status: 400 },
        );
      }
      input = raw as AgUiRunInput;
    } catch {
      return Response.json({ error: { code: "invalid_request", message: "Invalid JSON body" } }, { status: 400 });
    }

    try {
      const forwardedSessionId =
        typeof input.forwardedProps?.sessionId === "string" && input.forwardedProps.sessionId.trim() !== ""
          ? input.forwardedProps.sessionId
          : undefined;
      const resolvedTarget = (await options.resolveTarget?.(req, input)) ?? {
        ...(forwardedSessionId === undefined ? {} : { sessionId: forwardedSessionId }),
        conversation: input.threadId,
      };
      const { controller } = linkAbortSignal(req.signal);

      if (Array.isArray(input.resume) && input.resume.length > 0) {
        const resumeSessionId =
          resolvedTarget.sessionId ??
          (typeof input.resume[0]?.metadata?.sessionId === "string" ? input.resume[0].metadata.sessionId : undefined);
        if (!resumeSessionId) {
          return Response.json(
            {
              error: {
                code: "invalid_request",
                message:
                  "resume requires sessionId (via forwardedProps.sessionId, resume[].metadata.sessionId, or resolveTarget)",
              },
            },
            { status: 400 },
          );
        }
        const events = resolveAndStreamAgent(
          agent,
          resumeSessionId,
          input.resume.map((entry) => ({
            interruptId: entry.interruptId,
            resolution: toInterruptResolution(entry),
          })),
          controller.signal,
        );
        return createAgUiResponse(events, {
          threadId: input.threadId,
          runId: input.runId,
          ...(options.includeReasoning === undefined ? {} : { includeReasoning: options.includeReasoning }),
          ...(options.now === undefined ? {} : { now: options.now }),
          ...(options.onMessage === undefined ? {} : { onMessage: options.onMessage }),
          signal: controller.signal,
          headers: {
            "x-fastagent-session-id": resumeSessionId,
            ...(options.headers ?? {}),
          },
        });
      }

      const content = extractUserContentFromAgUi(input.messages);
      if (content === undefined) {
        return Response.json(
          { error: { code: "invalid_request", message: "messages must contain a non-empty user message" } },
          { status: 400 },
        );
      }

      const events = streamIntoAgent(
        agent,
        {
          ...(resolvedTarget.sessionId === undefined ? {} : { sessionId: resolvedTarget.sessionId }),
          ...(resolvedTarget.sessionId === undefined && resolvedTarget.conversation !== undefined
            ? { conversation: resolvedTarget.conversation }
            : {}),
          content,
          idempotencyKey: input.runId,
        },
        controller.signal,
      );

      return createAgUiResponse(events, {
        threadId: input.threadId,
        runId: input.runId,
        ...(options.includeReasoning === undefined ? {} : { includeReasoning: options.includeReasoning }),
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.onMessage === undefined ? {} : { onMessage: options.onMessage }),
        signal: controller.signal,
        headers: {
          ...(resolvedTarget.sessionId === undefined ? {} : { "x-fastagent-session-id": resolvedTarget.sessionId }),
          ...(options.headers ?? {}),
        },
      });
    } catch (error) {
      const summary = errorSummary(error);
      return Response.json({ error: { code: summary.code, message: summary.message } }, { status: summary.status });
    }
  };
}
