/**
 * Stateless Vercel AI SDK `UIMessageStream` v1 projection (`x-vercel-ai-ui-message-stream: v1`).
 * Zero Node.js or React dependencies; projects any FastAgent `Agent` / `RemoteAgent` directly to `useChat()`.
 */
import {
  type InterruptResolution,
  type Json,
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
  pendingInterruptSummary,
  randomId,
  resolveAndStreamAgent,
  sseHeaders,
  sseReadableStream,
  streamIntoAgent,
  toSendContent,
} from "./shared.ts";

export const UI_MESSAGE_STREAM_HEADER = "x-vercel-ai-ui-message-stream";
export const UI_MESSAGE_STREAM_VERSION = "v1";

export type UIMessageStreamPart =
  | { readonly type: "start"; readonly messageId: string; readonly messageMetadata?: Record<string, unknown> }
  | { readonly type: "start-step" }
  | { readonly type: "finish-step" }
  | { readonly type: "reset-step" }
  | { readonly type: "text-start"; readonly id: string }
  | { readonly type: "text-delta"; readonly id: string; readonly delta: string }
  | { readonly type: "text-end"; readonly id: string }
  | { readonly type: "reasoning-start"; readonly id: string }
  | { readonly type: "reasoning-delta"; readonly id: string; readonly delta: string }
  | { readonly type: "reasoning-end"; readonly id: string }
  | { readonly type: "tool-input-start"; readonly toolCallId: string; readonly toolName: string }
  | {
      readonly type: "tool-input-available";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly input: Json;
    }
  | {
      readonly type: "tool-approval-request";
      readonly toolCallId: string;
      readonly approvalId: string;
      readonly reason?: string;
      readonly approvalDescriptor?: Record<string, unknown>;
    }
  | {
      readonly type: "tool-approval-response";
      readonly approvalId: string;
      readonly approved: boolean;
      readonly reason?: string;
    }
  | { readonly type: "tool-output-available"; readonly toolCallId: string; readonly output: unknown }
  | { readonly type: "tool-output-error"; readonly toolCallId: string; readonly errorText: string }
  | { readonly type: "tool-output-denied"; readonly toolCallId: string }
  | { readonly type: `data-${string}`; readonly data: unknown }
  | { readonly type: "error"; readonly errorText: string }
  | { readonly type: "abort"; readonly reason?: string }
  | { readonly type: "finish"; readonly messageMetadata?: Record<string, unknown> };

export interface UIMessageStreamOptions {
  /** Override the initial `start.messageId` before the first `message` event arrives. */
  readonly messageId?: string;
  /** Include `reasoning-start`/`reasoning-delta`/`reasoning-end` parts. Default: `true`. */
  readonly includeReasoning?: boolean;
  /** Optional observer invoked whenever a terminal or initial `Message` snapshot is seen. */
  readonly onMessage?: (message: Message) => void;
}

export interface UIMessageStreamResponseOptions extends UIMessageStreamOptions {
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface UIMessageRequestBody {
  readonly id?: string;
  readonly sessionId?: string;
  readonly conversation?: string;
  readonly idempotencyKey?: string;
  readonly whenBusy?: SendRequest["whenBusy"];
  readonly messages?: readonly UIIncomingMessage[];
  /** Optional explicit durable interrupt resolution (approval or structured input). */
  readonly interruptResolution?: {
    readonly sessionId?: string;
    readonly interruptId: string;
    readonly resolution: InterruptResolution;
    readonly idempotencyKey?: string;
  };
}

export interface UIIncomingMessage {
  readonly id?: string;
  readonly role?: string;
  readonly content?: string | readonly unknown[];
  readonly parts?: readonly unknown[];
}

export interface UIMessageStreamHandlerOptions extends UIMessageStreamOptions {
  /**
   * Resolve the FastAgent `sessionId` or `conversation` for an incoming `useChat()` request
   * (for example from authenticated session cookies, route params, or tenant headers).
   */
  readonly resolveTarget?: (
    req: Request,
    body: UIMessageRequestBody,
  ) => Promise<SessionTarget | undefined> | SessionTarget | undefined;
  readonly headers?: Readonly<Record<string, string>>;
}

/**
 * Statelessly project a FastAgent `MessageStreamEvent` stream into Vercel AI SDK `UIMessageStream` v1 parts.
 */
export async function* toUIMessageStream(
  events: AsyncIterable<MessageStreamEvent>,
  options: UIMessageStreamOptions = {},
): AsyncIterable<UIMessageStreamPart> {
  const includeReasoning = options.includeReasoning !== false;
  let started = false;
  let stepOpen = false;
  let stepSeq = 0;
  let activeTextId: string | undefined;
  let activeReasoningId: string | undefined;
  let emittedTextInStep = false;
  let emittedAnyText = false;
  let currentSessionId: string | undefined;
  let currentMessageId = options.messageId;
  const announcedTools = new Set<string>();
  const pendingToolsInStep = new Set<string>();
  const emittedInterrupts = new Set<string>();
  let parkedInterruptCount = 0;
  let terminalEmitted = false;

  const ensureStarted = function* (messageId?: string): Generator<UIMessageStreamPart> {
    if (started) return;
    started = true;
    currentMessageId = messageId ?? currentMessageId ?? randomId("msg");
    yield { type: "start", messageId: currentMessageId };
  };

  const ensureStep = function* (): Generator<UIMessageStreamPart> {
    yield* ensureStarted();
    if (stepOpen) return;
    stepOpen = true;
    stepSeq++;
    emittedTextInStep = false;
    yield { type: "start-step" };
  };

  const closeReasoning = function* (): Generator<UIMessageStreamPart> {
    if (activeReasoningId === undefined) return;
    const id = activeReasoningId;
    activeReasoningId = undefined;
    yield { type: "reasoning-end", id };
  };

  const closeText = function* (): Generator<UIMessageStreamPart> {
    if (activeTextId === undefined) return;
    const id = activeTextId;
    activeTextId = undefined;
    yield { type: "text-end", id };
  };

  const closeStep = function* (): Generator<UIMessageStreamPart> {
    yield* closeReasoning();
    yield* closeText();
    if (!stepOpen) return;
    stepOpen = false;
    pendingToolsInStep.clear();
    yield { type: "finish-step" };
  };

  const emitInterrupt = function* (interrupt: PendingInterrupt): Generator<UIMessageStreamPart> {
    if (emittedInterrupts.has(interrupt.id)) return;
    emittedInterrupts.add(interrupt.id);
    yield* ensureStep();
    yield* closeReasoning();
    yield* closeText();
    if (interrupt.kind === "approval" && interrupt.toolCallId !== undefined) {
      if (!announcedTools.has(interrupt.toolCallId)) {
        announcedTools.add(interrupt.toolCallId);
        const toolName = interrupt.toolName ?? "tool";
        yield { type: "tool-input-start", toolCallId: interrupt.toolCallId, toolName };
        yield {
          type: "tool-input-available",
          toolCallId: interrupt.toolCallId,
          toolName,
          input: interrupt.args ?? {},
        };
      }
      yield {
        type: "tool-approval-request",
        toolCallId: interrupt.toolCallId,
        approvalId: interrupt.id,
        reason: interrupt.summary,
        approvalDescriptor: pendingInterruptSummary(interrupt),
      };
      return;
    }
    yield {
      type: "data-interrupt",
      data: pendingInterruptSummary(interrupt),
    };
  };

  for await (const event of events) {
    switch (event.type) {
      case "message": {
        options.onMessage?.(event.message);
        currentSessionId = event.message.sessionId;
        currentMessageId = event.message.id;
        yield* ensureStarted(event.message.id);
        yield {
          type: "data-session",
          data: { sessionId: event.message.sessionId, messageId: event.message.id, status: event.message.status },
        };
        break;
      }

      case "delta": {
        if (event.channel === "thinking") {
          if (!includeReasoning || event.text.length === 0) break;
          yield* ensureStep();
          yield* closeText();
          if (activeReasoningId === undefined) {
            activeReasoningId = `reasoning-${stepSeq}-${randomId("r")}`;
            yield { type: "reasoning-start", id: activeReasoningId };
          }
          yield { type: "reasoning-delta", id: activeReasoningId, delta: event.text };
        } else {
          if (event.text.length === 0) break;
          yield* ensureStep();
          yield* closeReasoning();
          if (activeTextId === undefined) {
            activeTextId = `text-${stepSeq}-${randomId("t")}`;
            yield { type: "text-start", id: activeTextId };
          }
          emittedTextInStep = true;
          emittedAnyText = true;
          yield { type: "text-delta", id: activeTextId, delta: event.text };
        }
        break;
      }

      case "tool_started": {
        yield* ensureStep();
        yield* closeReasoning();
        yield* closeText();
        announcedTools.add(event.toolCallId);
        pendingToolsInStep.add(event.toolCallId);
        yield { type: "tool-input-start", toolCallId: event.toolCallId, toolName: event.name };
        yield {
          type: "tool-input-available",
          toolCallId: event.toolCallId,
          toolName: event.name,
          input: event.args,
        };
        break;
      }

      case "tool_progress": {
        yield* ensureStep();
        yield {
          type: "data-tool-progress",
          data: {
            toolCallId: event.toolCallId,
            text: event.text,
            ...(event.output === undefined ? {} : { output: event.output }),
          },
        };
        break;
      }

      case "interrupt_requested": {
        currentSessionId ??= event.interrupt.sessionId;
        currentMessageId ??= event.interrupt.messageId;
        parkedInterruptCount++;
        yield* emitInterrupt(event.interrupt);
        break;
      }

      case "interrupt_resolved": {
        yield* ensureStep();
        if (event.resolution === "approved" || event.resolution === "denied") {
          yield {
            type: "tool-approval-response",
            approvalId: event.interruptId,
            approved: event.resolution === "approved",
          };
        } else {
          yield {
            type: "data-interrupt-resolved",
            data: {
              interruptId: event.interruptId,
              messageId: event.messageId,
              resolution: event.resolution,
            },
          };
        }
        break;
      }

      case "retrying": {
        if (stepOpen && (emittedTextInStep || activeReasoningId !== undefined)) {
          yield* closeReasoning();
          yield* closeText();
          emittedTextInStep = false;
          yield { type: "reset-step" };
        }
        break;
      }

      case "entry": {
        const toolResult = extractToolResultData(event.entry);
        if (toolResult !== undefined) {
          yield* ensureStep();
          yield* closeReasoning();
          yield* closeText();
          if (!announcedTools.has(toolResult.toolCallId)) {
            announcedTools.add(toolResult.toolCallId);
            yield {
              type: "tool-input-start",
              toolCallId: toolResult.toolCallId,
              toolName: toolResult.toolName || "tool",
            };
            yield {
              type: "tool-input-available",
              toolCallId: toolResult.toolCallId,
              toolName: toolResult.toolName || "tool",
              input: {},
            };
          }
          if (toolResult.isError) {
            yield {
              type: "tool-output-error",
              toolCallId: toolResult.toolCallId,
              errorText: toolResult.text || "Tool execution failed",
            };
          } else {
            yield {
              type: "tool-output-available",
              toolCallId: toolResult.toolCallId,
              output: toolResult.text,
            };
          }
          pendingToolsInStep.delete(toolResult.toolCallId);
          if (pendingToolsInStep.size === 0) {
            yield* closeStep();
          }
        }
        break;
      }

      case "done": {
        options.onMessage?.(event.message);
        yield* ensureStarted(event.message.id);
        for (const interrupt of event.message.interrupts ?? []) {
          yield* emitInterrupt(interrupt);
        }
        if (!emittedAnyText && event.message.answer?.text) {
          yield* ensureStep();
          const id = `text-${stepSeq}-${randomId("t")}`;
          yield { type: "text-start", id };
          yield { type: "text-delta", id, delta: event.message.answer.text };
          yield { type: "text-end", id };
          emittedAnyText = true;
        }
        yield* closeStep();
        terminalEmitted = true;
        if (event.message.status === "failed") {
          yield { type: "error", errorText: event.message.error?.message ?? "Message failed" };
          yield { type: "finish" };
        } else if (event.message.status === "canceled") {
          yield { type: "abort", reason: "canceled" };
        } else {
          yield {
            type: "finish",
            messageMetadata: {
              sessionId: event.message.sessionId,
              messageId: event.message.id,
              status: event.message.status,
            },
          };
        }
        break;
      }

      case "stream_error": {
        yield* ensureStarted();
        yield* closeStep();
        terminalEmitted = true;
        yield { type: "error", errorText: event.error.message };
        yield { type: "finish" };
        break;
      }

      case "state": {
        // Turn-scoped HTTP streams end cleanly once durable interrupts are parked; the caller resumes in a follow-up POST.
        if (parkedInterruptCount > 0 && isAwaitingAction(event.session)) {
          yield* closeStep();
          terminalEmitted = true;
          yield {
            type: "finish",
            messageMetadata: {
              ...(currentSessionId === undefined ? {} : { sessionId: currentSessionId }),
              ...(currentMessageId === undefined ? {} : { messageId: currentMessageId }),
              status: event.session.status,
            },
          };
          return;
        }
        break;
      }

      case "compaction_started":
      case "compaction_failed":
        break;
    }
  }

  if (!terminalEmitted) {
    yield* ensureStarted();
    yield* closeStep();
    yield { type: "finish" };
  }
}

/**
 * Create a Web `Response` streaming Vercel AI SDK `UIMessageStream` v1 SSE frames (`x-vercel-ai-ui-message-stream: v1`).
 */
export function createUIMessageStreamResponse(
  events: AsyncIterable<MessageStreamEvent>,
  options: UIMessageStreamResponseOptions = {},
): Response {
  const { controller, cleanup } = linkAbortSignal(options.signal);

  async function* serialize(): AsyncIterable<string> {
    try {
      for await (const part of toUIMessageStream(events, options)) {
        yield JSON.stringify(part);
      }
    } finally {
      cleanup();
    }
  }

  const stream = sseReadableStream(serialize(), {
    abortController: controller,
    doneMarker: "[DONE]",
    formatError: (error) =>
      JSON.stringify({
        type: "error",
        errorText: error instanceof Error ? error.message : String(error),
      } satisfies UIMessageStreamPart),
  });

  return new Response(stream, {
    status: 200,
    headers: sseHeaders({
      [UI_MESSAGE_STREAM_HEADER]: UI_MESSAGE_STREAM_VERSION,
      ...(options.headers ?? {}),
    }),
  });
}

function extractUserContentFromUIMessages(
  messages: readonly UIIncomingMessage[] | undefined,
): SendRequest["content"] | undefined {
  if (!Array.isArray(messages) || messages.length === 0) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== "user") continue;
    const parts: SendContentPart[] = [];
    if (Array.isArray(msg.parts)) {
      for (const rawPart of msg.parts) {
        if (!rawPart || typeof rawPart !== "object") continue;
        const part = rawPart as { type?: unknown; text?: unknown; url?: unknown; mediaType?: unknown };
        if (part.type === "text" && typeof part.text === "string" && part.text.length > 0) {
          parts.push({ type: "text", text: part.text });
        } else if (part.type === "file" && typeof part.url === "string") {
          const img = parseDataUrlImage(part.url, typeof part.mediaType === "string" ? part.mediaType : undefined);
          if (img !== undefined) parts.push(img);
        }
      }
    } else if (typeof msg.content === "string" && msg.content.length > 0) {
      parts.push({ type: "text", text: msg.content });
    } else if (Array.isArray(msg.content)) {
      for (const rawPart of msg.content) {
        if (!rawPart || typeof rawPart !== "object") continue;
        const part = rawPart as { type?: unknown; text?: unknown; image?: unknown; url?: unknown; mediaType?: unknown };
        if (part.type === "text" && typeof part.text === "string" && part.text.length > 0) {
          parts.push({ type: "text", text: part.text });
        } else if (typeof part.url === "string") {
          const img = parseDataUrlImage(part.url, typeof part.mediaType === "string" ? part.mediaType : undefined);
          if (img !== undefined) parts.push(img);
        } else if (typeof part.image === "string") {
          const img = parseDataUrlImage(part.image);
          if (img !== undefined) parts.push(img);
        }
      }
    }
    return toSendContent(parts);
  }
  return undefined;
}

/**
 * Stateless Web `Request -> Response` handler connecting any FastAgent (`openAgent()` or `connectAgent()`)
 * directly to Vercel AI SDK `useChat()` in a single line.
 */
export function uiMessageStreamHandler(
  agent: ProtocolAgent,
  options: UIMessageStreamHandlerOptions = {},
): (req: Request) => Promise<Response> {
  return async (req: Request): Promise<Response> => {
    if (req.method !== "POST") {
      return Response.json(
        { error: { code: "invalid_request", message: "Method not allowed; use POST" } },
        { status: 405 },
      );
    }
    let body: UIMessageRequestBody;
    try {
      const parsed = await req.json();
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return Response.json(
          { error: { code: "invalid_request", message: "Request body must be a JSON object" } },
          { status: 400 },
        );
      }
      body = parsed as UIMessageRequestBody;
    } catch {
      return Response.json({ error: { code: "invalid_request", message: "Invalid JSON body" } }, { status: 400 });
    }

    try {
      const resolvedTarget = (await options.resolveTarget?.(req, body)) ?? {
        ...(typeof body.sessionId === "string" && body.sessionId.trim() !== "" ? { sessionId: body.sessionId } : {}),
        ...(typeof body.conversation === "string" && body.conversation.trim() !== ""
          ? { conversation: body.conversation }
          : typeof body.id === "string" && body.id.trim() !== ""
            ? { conversation: body.id }
            : {}),
      };

      const { controller } = linkAbortSignal(req.signal);

      if (body.interruptResolution !== undefined) {
        const resSessionId = body.interruptResolution.sessionId ?? resolvedTarget.sessionId;
        if (!resSessionId) {
          return Response.json(
            { error: { code: "invalid_request", message: "interruptResolution requires sessionId" } },
            { status: 400 },
          );
        }
        const events = resolveAndStreamAgent(
          agent,
          resSessionId,
          [
            {
              interruptId: body.interruptResolution.interruptId,
              resolution: body.interruptResolution.resolution,
              ...(body.interruptResolution.idempotencyKey === undefined
                ? {}
                : { idempotencyKey: body.interruptResolution.idempotencyKey }),
            },
          ],
          controller.signal,
        );
        return createUIMessageStreamResponse(events, {
          ...options,
          signal: controller.signal,
          headers: {
            "x-fastagent-session-id": resSessionId,
            ...(options.headers ?? {}),
          },
        });
      }

      const content = extractUserContentFromUIMessages(body.messages);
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
          ...(body.idempotencyKey === undefined ? {} : { idempotencyKey: body.idempotencyKey }),
          ...(body.whenBusy === undefined ? {} : { whenBusy: body.whenBusy }),
        },
        controller.signal,
      );

      return createUIMessageStreamResponse(events, {
        ...options,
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
