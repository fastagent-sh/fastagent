/**
 * Stateless AAIF A2A 1.0 protocol projection (`a2a-protocol.org/latest/whats-new-v1/`).
 * Derives `GET /.well-known/agent-card.json` (and `/.well-known/agent.json`) directly from `agent.info()`,
 * and maps JSON-RPC 2.0 `SendMessage`, `SendStreamingMessage`, `GetTask`, and `CancelTask` onto
 * FastAgent's `Agent` + `InvokeApi` with zero second session store and zero Node.js dependencies.
 */
import {
  AgentError,
  type AgentInfo,
  type InterruptResolution,
  type Json,
  type Message,
  type MessageStreamEvent,
  type PendingInterrupt,
  type SendRequest,
  hasEnded,
  isAwaitingAction,
} from "../agent-api.ts";
import {
  type ProtocolAgent,
  type SendContentPart,
  errorSummary,
  linkAbortSignal,
  pendingInterruptSummary,
  randomId,
  resolveAndStreamAgent,
  sseHeaders,
  sseReadableStream,
  streamIntoAgent,
  toSendContent,
} from "./shared.ts";

export const A2A_PROTOCOL_VERSION = "1.0";

export type A2aTaskState =
  | "TASK_STATE_SUBMITTED"
  | "TASK_STATE_WORKING"
  | "TASK_STATE_COMPLETED"
  | "TASK_STATE_FAILED"
  | "TASK_STATE_CANCELED"
  | "TASK_STATE_REJECTED"
  | "TASK_STATE_INPUT_REQUIRED"
  | "TASK_STATE_AUTH_REQUIRED";

export type A2aPart =
  | { readonly text: string; readonly mediaType?: string }
  | { readonly raw: string; readonly mediaType?: string; readonly filename?: string }
  | { readonly url: string; readonly mediaType?: string; readonly filename?: string }
  | { readonly data: Json; readonly mediaType?: string };

export interface A2aMessage {
  readonly messageId: string;
  readonly role: "ROLE_USER" | "ROLE_AGENT";
  readonly parts: readonly A2aPart[];
  readonly contextId?: string;
  readonly taskId?: string;
}

export interface A2aArtifact {
  readonly artifactId: string;
  readonly name?: string;
  readonly parts: readonly A2aPart[];
}

export interface A2aTaskStatus {
  readonly state: A2aTaskState;
  readonly message?: A2aMessage;
  readonly timestamp: string;
}

export interface A2aTask {
  readonly id: string;
  readonly contextId: string;
  readonly status: A2aTaskStatus;
  readonly artifacts?: readonly A2aArtifact[];
  readonly metadata?: Record<string, unknown>;
}

export interface A2aAgentInterface {
  readonly url: string;
  readonly protocolBinding: "JSONRPC";
  readonly protocolVersion: string;
}

export interface A2aAgentSkill {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly examples?: readonly string[];
}

export interface A2aAgentCard {
  readonly name: string;
  readonly description: string;
  readonly version: string;
  readonly supportedInterfaces: readonly A2aAgentInterface[];
  readonly capabilities: {
    readonly streaming: boolean;
    readonly pushNotifications: boolean;
    readonly extendedAgentCard: boolean;
  };
  readonly defaultInputModes: readonly string[];
  readonly defaultOutputModes: readonly string[];
  readonly skills: readonly A2aAgentSkill[];
  readonly securitySchemes?: Readonly<Record<string, unknown>>;
  readonly securityRequirements?: readonly Readonly<Record<string, readonly string[]>>[];
}

export interface AgentCardOptions {
  /** Public URL of the A2A JSON-RPC endpoint (e.g. `https://agent.example.com/v1/a2a`). */
  readonly url: string;
  /** Semantic version advertised in the Agent Card. Default: `"1.0.0"`. */
  readonly version?: string;
  /** Advertise HTTP Bearer authentication in `securitySchemes` / `securityRequirements`. Default: `false`. */
  readonly bearerAuth?: boolean;
}

export interface A2aHandlerOptions {
  /** Public URL of the A2A JSON-RPC endpoint advertised in the Agent Card. Defaults to request origin + `rpcPath`. */
  readonly url?: string;
  /** Path appended to the request origin when `url` is omitted. Default: `"/v1/a2a"`. */
  readonly rpcPath?: string;
  /** Semantic version advertised in the Agent Card. Default: `"1.0.0"`. */
  readonly version?: string;
  /** Advertise HTTP Bearer authentication in the Agent Card. Default: `false`. */
  readonly bearerAuth?: boolean;
  /** Bounded wait window in seconds for synchronous `SendMessage` calls. Default: `60`. */
  readonly waitSeconds?: number;
  readonly headers?: Readonly<Record<string, string>>;
}

const TASK_ID_SEPARATOR = "::";

export function formatA2aTaskId(sessionId: string, messageId: string): string {
  return `${sessionId}${TASK_ID_SEPARATOR}${messageId}`;
}

export function parseA2aTaskId(taskId: string): { readonly sessionId: string; readonly messageId: string } | undefined {
  const idx = taskId.lastIndexOf(TASK_ID_SEPARATOR);
  if (idx <= 0 || idx + TASK_ID_SEPARATOR.length >= taskId.length) return undefined;
  return {
    sessionId: taskId.slice(0, idx),
    messageId: taskId.slice(idx + TASK_ID_SEPARATOR.length),
  };
}

/**
 * Derive an AAIF A2A 1.0 `AgentCard` directly from FastAgent's `agent.info()` snapshot.
 */
export function agentCardFromInfo(info: AgentInfo, options: AgentCardOptions): A2aAgentCard {
  const skills: A2aAgentSkill[] = info.commands.map((cmd) => ({
    id: cmd.name.replace(/[^A-Za-z0-9._-]+/g, "-"),
    name: cmd.name,
    description: cmd.description ?? `Invoke /${cmd.name}`,
    tags: cmd.name.startsWith("skill:") ? ["skill"] : ["command"],
  }));

  if (skills.length === 0) {
    skills.push({
      id: info.name.replace(/[^A-Za-z0-9._-]+/g, "-") || "default",
      name: info.agent.name,
      description: info.agent.description ?? `Interact with ${info.agent.name}`,
      tags: ["agent"],
      ...(info.starters !== undefined && info.starters.length > 0 ? { examples: [...info.starters] } : {}),
    });
  } else if (info.starters !== undefined && info.starters.length > 0 && skills[0] !== undefined) {
    skills[0] = { ...skills[0], examples: [...info.starters] };
  }

  return {
    name: info.agent.name,
    description: info.agent.description ?? info.agent.name,
    version: options.version ?? "1.0.0",
    supportedInterfaces: [
      {
        url: options.url,
        protocolBinding: "JSONRPC",
        protocolVersion: A2A_PROTOCOL_VERSION,
      },
    ],
    capabilities: {
      streaming: true,
      pushNotifications: false,
      extendedAgentCard: false,
    },
    defaultInputModes: ["text/plain", "image/png", "image/jpeg"],
    defaultOutputModes: ["text/plain", "application/json"],
    skills,
    ...(options.bearerAuth === true
      ? {
          securitySchemes: {
            bearerAuth: {
              type: "http",
              scheme: "bearer",
            },
          },
          securityRequirements: [{ bearerAuth: [] }],
        }
      : {}),
  };
}

function mapMessageStatusToA2aState(message: Message): A2aTaskState {
  switch (message.status) {
    case "queued":
      return "TASK_STATE_SUBMITTED";
    case "running":
      return "TASK_STATE_WORKING";
    case "completed":
    case "incomplete":
      return "TASK_STATE_COMPLETED";
    case "failed":
      return message.error?.code === "auth_required" ? "TASK_STATE_AUTH_REQUIRED" : "TASK_STATE_FAILED";
    case "canceled":
      return "TASK_STATE_CANCELED";
    case "awaiting_approval":
    case "input_required":
      return "TASK_STATE_INPUT_REQUIRED";
    default:
      return "TASK_STATE_WORKING";
  }
}

export function messageToA2aTask(message: Message, contextId?: string): A2aTask {
  const state = mapMessageStatusToA2aState(message);
  const taskId = formatA2aTaskId(message.sessionId, message.id);
  const resolvedContextId = contextId ?? message.sessionId;
  const timestamp = new Date().toISOString();

  let statusMessage: A2aMessage | undefined;
  if (state === "TASK_STATE_INPUT_REQUIRED" && message.interrupts !== undefined && message.interrupts.length > 0) {
    const parts: A2aPart[] = message.interrupts.flatMap((interrupt): A2aPart[] => [
      { text: interrupt.summary, mediaType: "text/plain" },
      { data: pendingInterruptSummary(interrupt), mediaType: "application/json" },
    ]);
    statusMessage = {
      messageId: `interrupt-${message.id}`,
      role: "ROLE_AGENT",
      parts,
      contextId: resolvedContextId,
      taskId,
    };
  } else if (message.status === "failed" && message.error !== undefined) {
    statusMessage = {
      messageId: `error-${message.id}`,
      role: "ROLE_AGENT",
      parts: [{ text: message.error.message, mediaType: "text/plain" }],
      contextId: resolvedContextId,
      taskId,
    };
  }

  const artifacts: A2aArtifact[] | undefined =
    message.answer !== undefined
      ? [
          {
            artifactId: message.answer.entryId || `answer-${message.id}`,
            name: "answer",
            parts: [{ text: message.answer.text, mediaType: "text/plain" }],
          },
        ]
      : undefined;

  return {
    id: taskId,
    contextId: resolvedContextId,
    status: {
      state,
      ...(statusMessage === undefined ? {} : { message: statusMessage }),
      timestamp,
    },
    ...(artifacts === undefined ? {} : { artifacts }),
    metadata: {
      sessionId: message.sessionId,
      messageId: message.id,
      fastagentStatus: message.status,
    },
  };
}

interface JsonRpcRequest {
  readonly jsonrpc?: unknown;
  readonly id?: string | number | null;
  readonly method?: unknown;
  readonly params?: unknown;
}

function jsonRpcSuccess(
  id: string | number | null,
  result: unknown,
  headers?: Readonly<Record<string, string>>,
): Response {
  return Response.json({ jsonrpc: "2.0", id, result }, headers === undefined ? undefined : { headers: { ...headers } });
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
  httpStatus = 200,
  headers?: Readonly<Record<string, string>>,
): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      id,
      error: {
        code,
        message,
        ...(data === undefined ? {} : { data }),
      },
    },
    { status: httpStatus, ...(headers === undefined ? {} : { headers: { ...headers } }) },
  );
}

function extractA2aContent(parts: unknown): SendRequest["content"] | undefined {
  if (!Array.isArray(parts)) return undefined;
  const out: SendContentPart[] = [];
  for (const raw of parts) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const part = raw as { text?: unknown; raw?: unknown; mediaType?: unknown; data?: unknown };
    if (typeof part.text === "string" && part.text.length > 0) {
      out.push({ type: "text", text: part.text });
    } else if (
      typeof part.raw === "string" &&
      typeof part.mediaType === "string" &&
      part.mediaType.startsWith("image/")
    ) {
      out.push({ type: "image", mimeType: part.mediaType, data: part.raw });
    } else if (part.data !== undefined) {
      out.push({ type: "text", text: JSON.stringify(part.data) });
    }
  }
  return toSendContent(out);
}

function extractA2aInterruptResolution(
  parts: unknown,
  parked: Message,
): { readonly interruptId: string; readonly resolution: InterruptResolution } | undefined {
  const pending = parked.interrupts;
  if (!Array.isArray(pending) || pending.length === 0 || !Array.isArray(parts)) return undefined;
  const firstPending = pending[0];
  if (firstPending === undefined) return undefined;

  for (const raw of parts) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const part = raw as { data?: unknown; text?: unknown };
    if (part.data && typeof part.data === "object" && !Array.isArray(part.data)) {
      const obj = part.data as {
        interruptId?: unknown;
        action?: unknown;
        approved?: unknown;
        reason?: unknown;
        input?: unknown;
      };
      const interruptId = typeof obj.interruptId === "string" ? obj.interruptId : firstPending.id;
      if (obj.action === "approve" || obj.approved === true) {
        return { interruptId, resolution: { action: "approve" } };
      }
      if (obj.action === "deny" || obj.approved === false) {
        return {
          interruptId,
          resolution: { action: "deny", ...(typeof obj.reason === "string" ? { reason: obj.reason } : {}) },
        };
      }
      if (obj.action === "submit" && obj.input && typeof obj.input === "object" && !Array.isArray(obj.input)) {
        return { interruptId, resolution: { action: "submit", input: obj.input as Record<string, Json> } };
      }
      if (firstPending.kind === "input") {
        return { interruptId, resolution: { action: "submit", input: obj as Record<string, Json> } };
      }
    }
  }

  // Fallback for plain text approval responses ("approve" / "deny") when one approval interrupt is parked.
  if (pending.length === 1 && firstPending.kind === "approval") {
    for (const raw of parts) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const text = (raw as { text?: unknown }).text;
      if (typeof text !== "string") continue;
      const lower = text.trim().toLowerCase();
      if (lower === "approve" || lower === "approved" || lower === "yes") {
        return { interruptId: firstPending.id, resolution: { action: "approve" } };
      }
      if (lower === "deny" || lower === "denied" || lower === "no") {
        return { interruptId: firstPending.id, resolution: { action: "deny" } };
      }
    }
  }
  return undefined;
}

async function resolveSendParams(
  agent: ProtocolAgent,
  params: unknown,
  signal?: AbortSignal,
): Promise<
  | {
      readonly kind: "resume";
      readonly sessionId: string;
      readonly contextId: string;
      readonly interruptId: string;
      readonly resolution: InterruptResolution;
    }
  | {
      readonly kind: "send";
      readonly sessionId?: string;
      readonly conversation?: string;
      readonly contextId?: string;
      readonly content: SendRequest["content"];
      readonly idempotencyKey?: string;
    }
> {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw new Error("params must be an object containing message");
  }
  const raw = params as { message?: unknown };
  if (typeof raw.message !== "object" || raw.message === null || Array.isArray(raw.message)) {
    throw new Error("params.message must be a Message object");
  }
  const msg = raw.message as {
    messageId?: unknown;
    parts?: unknown;
    contextId?: unknown;
    taskId?: unknown;
  };
  const contextId = typeof msg.contextId === "string" && msg.contextId.trim() !== "" ? msg.contextId.trim() : undefined;
  const taskId = typeof msg.taskId === "string" && msg.taskId.trim() !== "" ? msg.taskId.trim() : undefined;
  const idempotencyKey =
    typeof msg.messageId === "string" && msg.messageId.trim() !== "" ? msg.messageId.trim() : undefined;

  if (taskId !== undefined) {
    const parsedTask = parseA2aTaskId(taskId);
    if (parsedTask === undefined) {
      throw new Error(`Invalid taskId "${taskId}"`);
    }
    const existing = await agent.messages.get(parsedTask, signal === undefined ? undefined : { signal });
    if (existing.status === "awaiting_approval" || existing.status === "input_required") {
      const resolved = extractA2aInterruptResolution(msg.parts, existing);
      if (resolved === undefined) {
        throw new Error(
          "Task is awaiting input; provide a data part with { action: 'approve' | 'deny' | 'submit', ... }",
        );
      }
      return {
        kind: "resume",
        sessionId: parsedTask.sessionId,
        contextId: contextId ?? parsedTask.sessionId,
        interruptId: resolved.interruptId,
        resolution: resolved.resolution,
      };
    }
    const content = extractA2aContent(msg.parts);
    if (content === undefined) throw new Error("params.message.parts must contain at least one non-empty part");
    return {
      kind: "send",
      sessionId: parsedTask.sessionId,
      contextId: contextId ?? parsedTask.sessionId,
      content,
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    };
  }

  const content = extractA2aContent(msg.parts);
  if (content === undefined) {
    throw new Error("params.message.parts must contain at least one non-empty part");
  }
  return {
    kind: "send",
    ...(contextId === undefined ? {} : { conversation: contextId, contextId }),
    content,
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
  };
}

/**
 * Stateless Web `Request -> Response` handler serving AAIF A2A 1.0 discovery (`GET /.well-known/agent-card.json`
 * and `/.well-known/agent.json`) and JSON-RPC 2.0 operations (`SendMessage`, `SendStreamingMessage`, `GetTask`,
 * `CancelTask`) directly over any FastAgent `Agent` / `RemoteAgent`.
 */
export function a2aHandler(agent: ProtocolAgent, options: A2aHandlerOptions = {}): (req: Request) => Promise<Response> {
  const rpcPath = options.rpcPath ?? "/v1/a2a";
  const waitSeconds = options.waitSeconds ?? 60;

  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (
      req.method === "GET" &&
      (url.pathname === "/.well-known/agent-card.json" || url.pathname === "/.well-known/agent.json")
    ) {
      try {
        const info = await agent.info();
        const endpointUrl = options.url ?? `${url.origin}${rpcPath}`;
        const card = agentCardFromInfo(info, {
          url: endpointUrl,
          ...(options.version === undefined ? {} : { version: options.version }),
          ...(options.bearerAuth === undefined ? {} : { bearerAuth: options.bearerAuth }),
        });
        return Response.json(card, {
          headers: {
            "cache-control": "no-cache",
            ...(options.headers ?? {}),
          },
        });
      } catch (error) {
        const summary = errorSummary(error);
        return Response.json({ error: { code: summary.code, message: summary.message } }, { status: summary.status });
      }
    }

    if (req.method !== "POST") {
      return Response.json({ error: { code: "invalid_request", message: "Method not allowed" } }, { status: 405 });
    }

    let rpc: JsonRpcRequest;
    try {
      const parsed = await req.json();
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return jsonRpcError(null, -32600, "Invalid Request: body must be a JSON-RPC 2.0 object", undefined, 400);
      }
      rpc = parsed as JsonRpcRequest;
    } catch {
      return jsonRpcError(null, -32700, "Parse error: invalid JSON", undefined, 400);
    }

    const rpcId = rpc.id === undefined ? null : rpc.id;
    if (rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string") {
      return jsonRpcError(
        rpcId,
        -32600,
        'Invalid Request: expected { jsonrpc: "2.0", method: string }',
        undefined,
        400,
      );
    }

    try {
      switch (rpc.method) {
        case "GetTask": {
          const id = (rpc.params as { id?: unknown } | undefined)?.id;
          if (typeof id !== "string") {
            return jsonRpcError(rpcId, -32602, "Invalid params: id must be a string", undefined, 400);
          }
          const parsedTask = parseA2aTaskId(id);
          if (parsedTask === undefined) {
            return jsonRpcError(rpcId, -32001, `Task not found: ${id}`);
          }
          const message = await agent.messages.get(parsedTask, { signal: req.signal });
          return jsonRpcSuccess(rpcId, messageToA2aTask(message), options.headers);
        }

        case "CancelTask": {
          const id = (rpc.params as { id?: unknown } | undefined)?.id;
          if (typeof id !== "string") {
            return jsonRpcError(rpcId, -32602, "Invalid params: id must be a string", undefined, 400);
          }
          const parsedTask = parseA2aTaskId(id);
          if (parsedTask === undefined) {
            return jsonRpcError(rpcId, -32001, `Task not found: ${id}`);
          }
          await agent.sessions.cancel(parsedTask.sessionId);
          const message = await agent.messages.get(parsedTask, { signal: req.signal });
          return jsonRpcSuccess(rpcId, messageToA2aTask(message), options.headers);
        }

        case "SendMessage": {
          let plan: Awaited<ReturnType<typeof resolveSendParams>>;
          try {
            plan = await resolveSendParams(agent, rpc.params, req.signal);
          } catch (paramError) {
            if (paramError instanceof AgentError) throw paramError;
            return jsonRpcError(
              rpcId,
              -32602,
              paramError instanceof Error ? paramError.message : String(paramError),
              undefined,
              400,
            );
          }

          let settled: Message;
          if (plan.kind === "resume") {
            settled = await agent.messages.resolve(
              {
                sessionId: plan.sessionId,
                interruptId: plan.interruptId,
                resolution: plan.resolution,
              },
              { wait: waitSeconds, signal: req.signal },
            );
          } else if (plan.sessionId !== undefined) {
            settled = await agent.messages.send(
              {
                sessionId: plan.sessionId,
                content: plan.content,
                ...(plan.idempotencyKey === undefined ? {} : { idempotencyKey: plan.idempotencyKey }),
              },
              { wait: waitSeconds, signal: req.signal },
            );
          } else if (typeof agent.invoke === "function") {
            settled = await agent.invoke(
              {
                ...(plan.conversation === undefined ? {} : { conversation: plan.conversation }),
                content: plan.content,
                ...(plan.idempotencyKey === undefined ? {} : { idempotencyKey: plan.idempotencyKey }),
              },
              { wait: waitSeconds, signal: req.signal },
            );
          } else {
            const created = await agent.sessions.create(
              plan.conversation === undefined ? undefined : { title: plan.conversation },
            );
            settled = await agent.messages.send(
              {
                sessionId: created.id,
                content: plan.content,
                ...(plan.idempotencyKey === undefined ? {} : { idempotencyKey: plan.idempotencyKey }),
              },
              { wait: waitSeconds, signal: req.signal },
            );
          }

          return jsonRpcSuccess(rpcId, { task: messageToA2aTask(settled, plan.contextId) }, options.headers);
        }

        case "SendStreamingMessage": {
          let plan: Awaited<ReturnType<typeof resolveSendParams>>;
          try {
            plan = await resolveSendParams(agent, rpc.params, req.signal);
          } catch (paramError) {
            if (paramError instanceof AgentError) throw paramError;
            return jsonRpcError(
              rpcId,
              -32602,
              paramError instanceof Error ? paramError.message : String(paramError),
              undefined,
              400,
            );
          }

          const { controller, cleanup } = linkAbortSignal(req.signal);
          const events: AsyncIterable<MessageStreamEvent> =
            plan.kind === "resume"
              ? resolveAndStreamAgent(
                  agent,
                  plan.sessionId,
                  [{ interruptId: plan.interruptId, resolution: plan.resolution }],
                  controller.signal,
                )
              : streamIntoAgent(
                  agent,
                  {
                    ...(plan.sessionId === undefined ? {} : { sessionId: plan.sessionId }),
                    ...(plan.sessionId === undefined && plan.conversation !== undefined
                      ? { conversation: plan.conversation }
                      : {}),
                    content: plan.content,
                    ...(plan.idempotencyKey === undefined ? {} : { idempotencyKey: plan.idempotencyKey }),
                  },
                  controller.signal,
                );

          async function* streamFrames(): AsyncIterable<string> {
            let taskId = "";
            let contextId = plan.contextId ?? "";
            const artifactId = randomId("artifact");
            let emittedDelta = false;
            const parkedInterrupts = new Map<string, PendingInterrupt>();
            try {
              for await (const ev of events) {
                if (ev.type === "interrupt_requested") {
                  parkedInterrupts.set(ev.interrupt.id, ev.interrupt);
                } else if (ev.type === "state" && parkedInterrupts.size > 0 && isAwaitingAction(ev.session)) {
                  const list = [...parkedInterrupts.values()];
                  const first = list[0];
                  if (first !== undefined) {
                    if (!taskId) taskId = formatA2aTaskId(first.sessionId, first.messageId);
                    if (!contextId) contextId = plan.contextId ?? first.sessionId;
                  }
                  const parts: A2aPart[] = list.flatMap((interrupt): A2aPart[] => [
                    { text: interrupt.summary, mediaType: "text/plain" },
                    { data: pendingInterruptSummary(interrupt), mediaType: "application/json" },
                  ]);
                  yield JSON.stringify({
                    jsonrpc: "2.0",
                    id: rpcId,
                    result: {
                      statusUpdate: {
                        taskId,
                        contextId,
                        status: {
                          state: "TASK_STATE_INPUT_REQUIRED",
                          message: {
                            messageId: randomId("interrupt"),
                            role: "ROLE_AGENT",
                            parts,
                            contextId,
                            taskId,
                          },
                          timestamp: new Date().toISOString(),
                        },
                      },
                    },
                  });
                  return;
                } else if (ev.type === "message") {
                  taskId = formatA2aTaskId(ev.message.sessionId, ev.message.id);
                  contextId = plan.contextId ?? ev.message.sessionId;
                  yield JSON.stringify({
                    jsonrpc: "2.0",
                    id: rpcId,
                    result: { task: messageToA2aTask(ev.message, contextId) },
                  });
                  if (hasEnded(ev.message)) return;
                } else if (ev.type === "delta" && ev.channel === "text" && ev.text.length > 0) {
                  const append = emittedDelta;
                  emittedDelta = true;
                  yield JSON.stringify({
                    jsonrpc: "2.0",
                    id: rpcId,
                    result: {
                      artifactUpdate: {
                        taskId,
                        contextId,
                        artifact: {
                          artifactId,
                          name: "answer",
                          parts: [{ text: ev.text, mediaType: "text/plain" }],
                        },
                        append,
                        lastChunk: false,
                      },
                    },
                  });
                } else if (ev.type === "done") {
                  taskId = formatA2aTaskId(ev.message.sessionId, ev.message.id);
                  contextId = plan.contextId ?? ev.message.sessionId;
                  if (emittedDelta) {
                    yield JSON.stringify({
                      jsonrpc: "2.0",
                      id: rpcId,
                      result: {
                        artifactUpdate: {
                          taskId,
                          contextId,
                          artifact: {
                            artifactId,
                            name: "answer",
                            parts: [{ text: "", mediaType: "text/plain" }],
                          },
                          append: true,
                          lastChunk: true,
                        },
                      },
                    });
                  } else if (ev.message.answer?.text) {
                    yield JSON.stringify({
                      jsonrpc: "2.0",
                      id: rpcId,
                      result: {
                        artifactUpdate: {
                          taskId,
                          contextId,
                          artifact: {
                            artifactId: ev.message.answer.entryId || artifactId,
                            name: "answer",
                            parts: [{ text: ev.message.answer.text, mediaType: "text/plain" }],
                          },
                          append: false,
                          lastChunk: true,
                        },
                      },
                    });
                  }
                  const finalTask = messageToA2aTask(ev.message, contextId);
                  yield JSON.stringify({
                    jsonrpc: "2.0",
                    id: rpcId,
                    result: {
                      statusUpdate: {
                        taskId: finalTask.id,
                        contextId: finalTask.contextId,
                        status: finalTask.status,
                      },
                    },
                  });
                  return;
                } else if (ev.type === "stream_error") {
                  yield JSON.stringify({
                    jsonrpc: "2.0",
                    id: rpcId,
                    result: {
                      statusUpdate: {
                        taskId,
                        contextId,
                        status: {
                          state: "TASK_STATE_FAILED",
                          message: {
                            messageId: randomId("err"),
                            role: "ROLE_AGENT",
                            parts: [{ text: ev.error.message, mediaType: "text/plain" }],
                            ...(contextId ? { contextId } : {}),
                            ...(taskId ? { taskId } : {}),
                          },
                          timestamp: new Date().toISOString(),
                        },
                      },
                    },
                  });
                  return;
                }
              }
            } finally {
              cleanup();
            }
          }

          const stream = sseReadableStream(streamFrames(), {
            abortController: controller,
            onClose: cleanup,
            formatError: (error) => {
              const summary = errorSummary(error);
              return JSON.stringify({
                jsonrpc: "2.0",
                id: rpcId,
                error: { code: -32603, message: summary.message, data: { code: summary.code } },
              });
            },
          });

          return new Response(stream, {
            status: 200,
            headers: sseHeaders(options.headers),
          });
        }

        default:
          return jsonRpcError(rpcId, -32601, `Method not found: ${rpc.method}`);
      }
    } catch (error) {
      const summary = errorSummary(error);
      const rpcCode = summary.code === "not_found" ? -32001 : summary.code === "invalid_request" ? -32602 : -32603;
      return jsonRpcError(rpcId, rpcCode, summary.message, { code: summary.code });
    }
  };
}
