/**
 * Shared zero-Node-dependency helpers for stateless protocol projections (`ui-stream`, `ag-ui`, `a2a`).
 * Reads strictly from the public `Agent` / `InvokeApi` contract with no parallel session store.
 */
import {
  type Agent,
  AgentError,
  type ContentPart,
  type Entry,
  type InterruptResolution,
  type InvokeApi,
  type Json,
  type Message,
  type MessageStreamEvent,
  type PendingInterrupt,
  type SendRequest,
  hasEnded,
} from "../agent-api.ts";

/** Any FastAgent instance: an in-process `LocalAgent`, a remote `RemoteAgent`, or a plain `Agent`. */
export type ProtocolAgent = Agent & Partial<InvokeApi>;

export interface SessionTarget {
  readonly sessionId?: string;
  readonly conversation?: string;
}

const encoder = new TextEncoder();

function encodeSseData(payload: string): Uint8Array {
  return encoder.encode(`data: ${payload}\n\n`);
}

export function sseHeaders(extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  return {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    ...extra,
  };
}

export function randomId(prefix: string): string {
  return `${prefix}_${globalThis.crypto.randomUUID()}`;
}

export function extractToolResultData(entry: Entry):
  | {
      readonly toolCallId: string;
      readonly toolName: string;
      readonly isError: boolean;
      readonly text: string;
      readonly content: readonly ContentPart[];
    }
  | undefined {
  if (
    entry.kind !== "tool_result" ||
    typeof entry.data !== "object" ||
    entry.data === null ||
    Array.isArray(entry.data)
  ) {
    return undefined;
  }
  const data = entry.data as {
    toolCallId?: unknown;
    toolName?: unknown;
    isError?: unknown;
    content?: unknown;
  };
  if (typeof data.toolCallId !== "string") return undefined;
  const content = Array.isArray(data.content) ? (data.content as ContentPart[]) : [];
  const text = content
    .flatMap((part) => (part && typeof part === "object" && part.type === "text" ? [part.text] : []))
    .join("");
  return {
    toolCallId: data.toolCallId,
    toolName: typeof data.toolName === "string" ? data.toolName : "",
    isError: data.isError === true,
    text,
    content,
  };
}

export type SendContentPart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly mimeType: string; readonly data: string };

export function parseDataUrlImage(url: string, fallbackMediaType?: string): SendContentPart | undefined {
  if (!url.startsWith("data:")) return undefined;
  const comma = url.indexOf(",");
  if (comma === -1) return undefined;
  const meta = url.slice(5, comma);
  const body = url.slice(comma + 1);
  if (!meta.includes(";base64")) return undefined;
  const mimeType = meta.split(";")[0] || fallbackMediaType || "image/png";
  if (!mimeType.startsWith("image/")) return undefined;
  return { type: "image", mimeType, data: body };
}

export function toSendContent(parts: readonly SendContentPart[]): SendRequest["content"] | undefined {
  if (parts.length === 0) return undefined;
  if (parts.length === 1 && parts[0]?.type === "text") return parts[0].text;
  return [...parts];
}

/**
 * Stream a new message into `agent` using either an explicit `sessionId`, a caller-named `conversation`
 * via `InvokeApi.invokeStream`, or an ephemeral session when the agent exposes only base `Agent`.
 */
export async function* streamIntoAgent(
  agent: ProtocolAgent,
  input: {
    readonly sessionId?: string;
    readonly conversation?: string;
    readonly content: SendRequest["content"];
    readonly idempotencyKey?: string;
    readonly whenBusy?: SendRequest["whenBusy"];
    readonly metadata?: SendRequest["metadata"];
  },
  signal?: AbortSignal,
): AsyncIterable<MessageStreamEvent> {
  if (input.sessionId !== undefined) {
    yield* agent.messages.stream(
      {
        sessionId: input.sessionId,
        content: input.content,
        ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        ...(input.whenBusy === undefined ? {} : { whenBusy: input.whenBusy }),
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
      },
      signal === undefined ? undefined : { signal },
    );
    return;
  }
  if (typeof agent.invokeStream === "function") {
    yield* agent.invokeStream(
      {
        ...(input.conversation === undefined ? {} : { conversation: input.conversation }),
        content: input.content,
        ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        ...(input.whenBusy === undefined ? {} : { whenBusy: input.whenBusy }),
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
      },
      signal === undefined ? undefined : { signal },
    );
    return;
  }
  const created = await agent.sessions.create(
    input.conversation === undefined ? undefined : { title: input.conversation },
  );
  yield* agent.messages.stream(
    {
      sessionId: created.id,
      content: input.content,
      ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
      ...(input.whenBusy === undefined ? {} : { whenBusy: input.whenBusy }),
      ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
    },
    signal === undefined ? undefined : { signal },
  );
}

/**
 * Resolve one or more durable interrupts on a session and stream live events until the resumed message settles
 * (or parks on another interrupt).
 */
export async function* resolveAndStreamAgent(
  agent: ProtocolAgent,
  sessionId: string,
  resolutions: readonly {
    readonly interruptId: string;
    readonly resolution: InterruptResolution;
    readonly idempotencyKey?: string;
  }[],
  signal?: AbortSignal,
): AsyncIterable<MessageStreamEvent> {
  if (resolutions.length === 0) return;

  // Attach and pull the opening event (establishing the live subscription) BEFORE resolving
  // so no resumed delta or completion event can be missed on fast in-process or loopback runs.
  const eventsIter = agent.sessions
    .events(sessionId, signal === undefined ? undefined : { signal })
    [Symbol.asyncIterator]();
  let pendingNext: Promise<IteratorResult<import("../agent-api.ts").SessionEvent>> | undefined = eventsIter.next();

  let targetMessage: Message | undefined;
  try {
    // Wait for the initial session snapshot event when available so the watcher is guaranteed active.
    const opening = await pendingNext;
    pendingNext = undefined;
    if (!opening.done && opening.value.type !== "state") {
      pendingNext = Promise.resolve(opening);
    }

    for (const item of resolutions) {
      targetMessage = await agent.messages.resolve(
        {
          sessionId,
          interruptId: item.interruptId,
          resolution: item.resolution,
          ...(item.idempotencyKey === undefined ? {} : { idempotencyKey: item.idempotencyKey }),
        },
        signal === undefined ? undefined : { signal },
      );
    }
    if (targetMessage === undefined) return;
    yield { type: "message", message: targetMessage };
    if (hasEnded(targetMessage)) {
      yield { type: "done", message: targetMessage };
      return;
    }

    const targetMessageId = targetMessage.id;
    let sawRunningAfterResolve =
      targetMessage.status !== "awaiting_approval" && targetMessage.status !== "input_required";

    for (;;) {
      const next = pendingNext !== undefined ? await pendingNext : await eventsIter.next();
      pendingNext = undefined;
      if (next.done) break;
      const ev = next.value;
      if (ev.type === "state") {
        if (ev.session.status === "running") sawRunningAfterResolve = true;
        yield ev;
        continue;
      }
      if (ev.type === "interrupt_requested" && ev.interrupt.messageId === targetMessageId) {
        yield ev;
        if (sawRunningAfterResolve) {
          const refreshed = await agent.messages.get({ sessionId, messageId: targetMessageId });
          if (refreshed.status === "awaiting_approval" || refreshed.status === "input_required") {
            yield { type: "done", message: refreshed };
            return;
          }
        }
        continue;
      }
      if (ev.type === "done" && ev.message.id === targetMessageId) {
        yield ev;
        return;
      }
      if (ev.type === "stream_error") {
        yield ev;
        return;
      }
      yield ev;
    }
  } finally {
    await eventsIter.return?.().catch(() => undefined);
  }
}

/**
 * Wrap an async iterable of serialized SSE strings into a cancel-safe Web `ReadableStream<Uint8Array>`,
 * forwarding stream cancellation to `abortController` and emitting an optional terminal frame.
 */
export function sseReadableStream(
  source: AsyncIterable<string>,
  options?: {
    readonly abortController?: AbortController;
    readonly onClose?: () => void;
    readonly doneMarker?: string;
    readonly formatError?: (error: unknown) => string | undefined;
  },
): ReadableStream<Uint8Array> {
  const iterator = source[Symbol.asyncIterator]();
  let closed = false;

  const finish = (): void => {
    if (closed) return;
    closed = true;
    options?.onClose?.();
  };

  const closeUpstream = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    options?.abortController?.abort();
    try {
      await iterator.return?.().catch(() => undefined);
    } finally {
      options?.onClose?.();
    }
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (closed) return;
      try {
        const next = await iterator.next();
        if (next.done) {
          if (options?.doneMarker !== undefined) {
            controller.enqueue(encodeSseData(options.doneMarker));
          }
          finish();
          controller.close();
          return;
        }
        controller.enqueue(encodeSseData(next.value));
      } catch (error) {
        const frame = options?.formatError?.(error);
        if (frame !== undefined) {
          controller.enqueue(encodeSseData(frame));
        }
        if (options?.doneMarker !== undefined) {
          controller.enqueue(encodeSseData(options.doneMarker));
        }
        await closeUpstream();
        controller.close();
      }
    },
    async cancel() {
      await closeUpstream();
    },
  });
}

export function jsonErrorResponse(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status });
}

export async function parseJsonObjectBody(
  req: Request,
): Promise<
  { readonly ok: true; readonly value: Record<string, unknown> } | { readonly ok: false; readonly response: Response }
> {
  if (req.method !== "POST") {
    return { ok: false, response: jsonErrorResponse(405, "invalid_request", "Method not allowed; use POST") };
  }
  try {
    const parsed = await req.json();
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, response: jsonErrorResponse(400, "invalid_request", "Request body must be a JSON object") };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, response: jsonErrorResponse(400, "invalid_request", "Invalid JSON body") };
  }
}

export function linkAbortSignal(signal: AbortSignal | undefined): {
  readonly controller: AbortController;
  readonly cleanup: () => void;
} {
  const controller = new AbortController();
  if (signal === undefined) return { controller, cleanup: () => {} };
  if (signal.aborted) {
    controller.abort(signal.reason);
    return { controller, cleanup: () => {} };
  }
  const onAbort = () => controller.abort(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  return {
    controller,
    cleanup: () => signal.removeEventListener("abort", onAbort),
  };
}

export function errorSummary(error: unknown): {
  readonly code: string;
  readonly message: string;
  readonly status: number;
} {
  if (error instanceof AgentError) {
    const status =
      error.code === "invalid_request"
        ? 400
        : error.code === "unauthorized"
          ? 401
          : error.code === "not_found"
            ? 404
            : error.code === "conflict" || error.code === "session_busy"
              ? 409
              : error.code === "rate_limited"
                ? 429
                : error.code === "unavailable"
                  ? 503
                  : 500;
    return { code: error.code, message: error.message, status };
  }
  return {
    code: "internal",
    message: error instanceof Error ? error.message : String(error),
    status: 500,
  };
}

export function pendingInterruptSummary(interrupt: PendingInterrupt): { readonly [key: string]: Json } {
  return {
    id: interrupt.id,
    kind: interrupt.kind,
    sessionId: interrupt.sessionId,
    messageId: interrupt.messageId,
    summary: interrupt.summary,
    toolCallId: interrupt.toolCallId,
    toolName: interrupt.toolName,
    ...(interrupt.kind === "approval"
      ? {
          ...(interrupt.args === undefined ? {} : { args: interrupt.args }),
          ...(interrupt.policy === undefined ? {} : { policy: interrupt.policy }),
          ...(interrupt.supersedes === undefined ? {} : { supersedes: interrupt.supersedes }),
        }
      : {
          ...(interrupt.inputSchema === undefined ? {} : { inputSchema: interrupt.inputSchema }),
        }),
  };
}
