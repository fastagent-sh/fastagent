/**
 * Pure projection from DSH `SessionEvent` logs to FastAgent `Entry`, cursor pagination,
 * `Usage` / `ContextUsage` derivation, and `AgentErrorData` classification.
 */
import type { ContentBlock, LlmFailure, TokenUsage } from "@deepseek-ai/dsh-llm";
import { TOOL_NOT_STARTED, type SessionEvent, type TurnEndReason } from "@deepseek-ai/dsh-session";
import type { Models } from "@earendil-works/pi-ai";
import {
  type AgentErrorData,
  type ContentPart,
  type ContextUsage,
  EntriesOptions,
  type Entry,
  IdempotencyKey,
  type Json,
  LIMITS,
  type Message,
  MessageId,
  type Page,
  SessionId,
  type Tokens,
  type Usage,
  agentError,
  decodeRequest,
} from "@fastagent-sh/client/agent-api";
import type { DshStoredMessage } from "./types.ts";

declare module "@deepseek-ai/dsh-llm" {
  interface MessageSourceMap {
    "fastagent-user": {
      readonly kind: "fastagent-user";
      readonly dispatchCheckpoint?: true;
      readonly messageId: string;
      readonly displayContent: readonly ContentPart[];
    };
    "fastagent-compaction": {
      readonly kind: "fastagent-compaction";
      readonly summary: string;
    };
    "fastagent-recovery": {
      readonly kind: "fastagent-recovery";
      readonly dispatchCheckpoint?: true;
      readonly messageId: string;
    };
  }
}

const entryIdForSeq = (seq: number): string => `e_${seq}`;

export function seqForEntryId(entryId: string): number | undefined {
  if (!entryId.startsWith("e_")) return undefined;
  const parsed = Number(entryId.slice(2));
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

export function emptyUsage(): Usage {
  return { models: {}, tools: {} };
}

export function addTokens(target: Record<string, Tokens>, key: string, delta: Tokens): void {
  const existing = target[key];
  if (existing === undefined) {
    target[key] = { ...delta };
    return;
  }
  const cacheReadTokens = (existing.cacheReadTokens ?? 0) + (delta.cacheReadTokens ?? 0);
  const cacheWriteTokens = (existing.cacheWriteTokens ?? 0) + (delta.cacheWriteTokens ?? 0);
  const cost = (existing.cost ?? 0) + (delta.cost ?? 0);
  target[key] = {
    inputTokens: existing.inputTokens + delta.inputTokens,
    outputTokens: existing.outputTokens + delta.outputTokens,
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    ...(cost > 0 ? { cost } : {}),
  };
}

export function mergeUsages(usages: readonly Usage[]): Usage {
  const out = emptyUsage();
  for (const usage of usages) {
    for (const [model, tokens] of Object.entries(usage.models)) addTokens(out.models, model, tokens);
    for (const [tool, tokens] of Object.entries(usage.tools)) addTokens(out.tools, tool, tokens);
  }
  return out;
}

function toFastAgentTokens(usage: TokenUsage | undefined, cost?: number): Tokens {
  return {
    inputTokens: usage?.inputTokens ?? 0,
    outputTokens: usage?.outputTokens ?? 0,
    ...(usage?.cacheReadTokens !== undefined && usage.cacheReadTokens > 0
      ? { cacheReadTokens: usage.cacheReadTokens }
      : {}),
    ...(usage?.cacheWriteTokens !== undefined && usage.cacheWriteTokens > 0
      ? { cacheWriteTokens: usage.cacheWriteTokens }
      : {}),
    ...(cost !== undefined && cost > 0 ? { cost } : {}),
  };
}

function blocksToText(blocks: readonly ContentBlock[]): string {
  return blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

function blocksToThinking(blocks: readonly ContentBlock[]): string | undefined {
  const thinking = blocks.flatMap((block) => (block.type === "reasoning" ? [block.text] : [])).join("");
  return thinking.length > 0 ? thinking : undefined;
}

function parseJsonArgs(raw: string): Json {
  try {
    return JSON.parse(raw || "{}") as Json;
  } catch {
    return {} as Json;
  }
}

function extractFinishStop(stream: readonly unknown[]): "max_tokens" | "failed" | "aborted" | undefined {
  for (let i = stream.length - 1; i >= 0; i--) {
    const rec = stream[i] as { type?: string; chunk?: { type?: string; reason?: { kind?: string } } } | undefined;
    if (rec?.type === "chunk" && rec.chunk?.type === "finish") {
      const kind = rec.chunk.reason?.kind;
      if (kind === "max-tokens") return "max_tokens";
      if (kind === "aborted") return "aborted";
      if (kind === "error") return "failed";
      return undefined;
    }
  }
  return undefined;
}

export interface ProjectedEntryResult {
  readonly entry: Entry;
  readonly seq: number;
  readonly messageId?: string;
  readonly answer?: DshStoredMessage["answer"];
  readonly stop?: "max_tokens" | "failed" | "aborted";
  readonly modelKey?: string;
  readonly tokens?: Tokens;
}

export const unknownDispatch =
  "The tool may have run, but its outcome is unknown. Verify external state or ask the user before repeating an action with side effects.";

// A writer can lose a call start, or even the entire response. Only an incorporated
// input identifies the policy of the worker that actually ran that turn.
export function dispatchEvidence(events: readonly SessionEvent[]) {
  const uncertain = new Set<string>();
  const inputs = new Set<string>();
  let guarded = false;
  let advertised = false;
  let stepped = false;
  let queuedHead: string | undefined;
  let proposed: string | undefined;
  let undispatched: string | undefined;
  let interrupted = false;
  for (const event of events) {
    switch (event.type) {
      case "agent/inbox/spliced": {
        if (event.data.target !== "next-turn" || event.data.start !== 0) break;
        const source = event.data.inserted[0]?.source;
        queuedHead =
          source?.kind === "fastagent-user" || source?.kind === "fastagent-recovery" ? source.messageId : undefined;
        break;
      }
      case "turn/start":
        proposed = queuedHead;
        guarded = false;
        stepped = false;
        undispatched = undefined;
        interrupted = false;
        inputs.clear();
        advertised = false;
        break;
      case "step/start":
        stepped = true;
        advertised = false;
        break;
      case "user/message": {
        const source = event.data.source;
        if (source.kind === "fastagent-user" || source.kind === "fastagent-recovery") {
          inputs.add(source.messageId);
          guarded ||= source.dispatchCheckpoint === true;
        }
        break;
      }
      case "assistant/message":
        advertised = event.data.message.content.some((block) => block.type === "tool-call");
        break;
      case "tool/result":
        if (
          !guarded &&
          event.data.error?.code === TOOL_NOT_STARTED &&
          event.data.error.name === "ToolNotStartedError"
        ) {
          uncertain.add(event.data.message.id);
        }
        break;
      case "turn/end": {
        const { reason } = event.data;
        const disposed = reason.kind === "aborted" && reason.reason.kind === "disposed";
        if (disposed && !stepped) undispatched = proposed;
        interrupted = (disposed && stepped) || reason.kind === "interrupted";
        break;
      }
    }
  }
  return {
    uncertain,
    inputs,
    undispatched,
    unsafeStep: interrupted && !guarded && !advertised,
  };
}

export function projectSessionEvent(
  event: SessionEvent,
  toolNamesByCallId: Map<string, string>,
  costBySeq?: ReadonlyMap<number, number>,
  uncertain?: ReadonlySet<string>,
): ProjectedEntryResult | undefined {
  const id = entryIdForSeq(event.seq);
  const timestamp = event.time;

  if (event.type === "user/message") {
    const msg = event.data;
    if (msg.source.kind === "fastagent-recovery") return undefined;
    if (msg.source.kind === "fastagent-compaction") {
      return {
        seq: event.seq,
        entry: {
          id,
          timestamp,
          kind: "compaction",
          data: { summary: msg.source.summary },
        },
      };
    }
    if (msg.source.kind === "fastagent-user") {
      return {
        seq: event.seq,
        messageId: msg.source.messageId,
        entry: {
          id,
          timestamp,
          kind: "user",
          data: {
            content: msg.source.displayContent.map((part) => ({ ...part })),
            messageId: msg.source.messageId,
          },
        },
      };
    }
    const text = blocksToText(msg.content);
    return {
      seq: event.seq,
      entry: {
        id,
        timestamp,
        kind: "user",
        data: { content: [{ type: "text", text }] },
      },
    };
  }

  if (event.type === "assistant/message") {
    const payload = event.data;
    const text = blocksToText(payload.message.content);
    const thinking = blocksToThinking(payload.message.content);
    const toolCalls = payload.message.content.flatMap((block) => {
      if (block.type !== "tool-call") return [];
      toolNamesByCallId.set(block.id, block.name);
      return [{ id: block.id, name: block.name, args: parseJsonArgs(block.arguments) }];
    });
    const stop = payload.interrupted ? "aborted" : extractFinishStop(payload.stream);
    const modelKey = `${payload.message.source.provider}/${payload.message.source.model}`;
    const tokens = toFastAgentTokens(payload.usage, costBySeq?.get(event.seq));
    const data: Record<string, unknown> = {
      text,
      ...(thinking !== undefined ? { thinking } : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      ...(stop !== undefined ? { stop } : {}),
      usage: tokens,
    };
    return {
      seq: event.seq,
      ...(toolCalls.length ? {} : { answer: { entryId: id, text } }),
      ...(stop !== undefined ? { stop } : {}),
      modelKey,
      tokens,
      entry: {
        id,
        timestamp,
        kind: "assistant",
        data: data as Json,
      },
    };
  }

  if (event.type === "tool/result") {
    const payload = event.data;
    const toolCallId = payload.message.toolCallId;
    const toolName = toolNamesByCallId.get(toolCallId) ?? "tool";
    const text = uncertain?.has(payload.message.id) ? unknownDispatch : blocksToText(payload.message.content);
    const hasDetails = payload.meta !== undefined && payload.meta !== null;
    const data: Record<string, unknown> = {
      toolCallId,
      toolName,
      isError: payload.message.isError === true,
      content: text.length > 0 ? [{ type: "text", text }] : [],
      ...(hasDetails ? { details: structuredClone(payload.meta) } : {}),
    };
    return {
      seq: event.seq,
      entry: {
        id,
        timestamp,
        kind: "tool_result",
        data: data as Json,
      },
    };
  }

  return undefined;
}

/**
 * Project a full DSH event log into FastAgent entries.
 */
export function projectSessionLog(
  events: readonly SessionEvent[],
  costBySeq?: ReadonlyMap<number, number>,
): ProjectedEntryResult[] {
  const toolNamesByCallId = new Map<string, string>();
  const out: ProjectedEntryResult[] = [];
  const { uncertain } = dispatchEvidence(events);
  for (const event of events) {
    const projected = projectSessionEvent(event, toolNamesByCallId, costBySeq, uncertain);
    if (projected !== undefined) out.push(projected);
  }
  return out;
}

/**
 * Derive current context usage from the latest assistant/message after the latest compaction.
 */
export function deriveContextUsage(
  events: readonly SessionEvent[],
  models: Models | undefined,
  fallback?: ContextUsage,
): ContextUsage | undefined {
  let lastCompactionIdx = -1;
  let lastAssistantIdx = -1;
  let lastAssistantEvent: Extract<SessionEvent, { type: "assistant/message" }> | undefined;

  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    if (event === undefined) continue;
    if (event.type === "user/message" && event.data.source.kind === "fastagent-compaction") {
      lastCompactionIdx = i;
    } else if (event.type === "assistant/message" && event.data.usage !== undefined) {
      lastAssistantIdx = i;
      lastAssistantEvent = event;
    }
  }

  if (lastCompactionIdx > lastAssistantIdx) return undefined;
  if (lastAssistantEvent === undefined || lastAssistantEvent.data.usage === undefined) return fallback;

  const u = lastAssistantEvent.data.usage;
  const tokens = u.totalTokens ?? u.inputTokens + u.outputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
  if (tokens <= 0) return fallback;
  const resolvedModel = models?.getModel(
    lastAssistantEvent.data.message.source.provider,
    lastAssistantEvent.data.message.source.model,
  );
  return {
    tokens,
    ...(resolvedModel?.contextWindow !== undefined ? { contextWindow: resolvedModel.contextWindow } : {}),
  };
}

/**
 * Cursor pagination over projected entries matching `agent-api-conformance.ts`.
 */
export function paginateEntries(entries: readonly Entry[], rawOptions: EntriesOptions = {}): Page<Entry> {
  const options = decodeRequest(EntriesOptions, rawOptions, "sessions.entries");
  if (options.after !== undefined && options.before !== undefined) {
    throw agentError("invalid_request", "entries accepts either after or before, not both");
  }
  const limit = options.limit ?? LIMITS.pageDefault;

  if (options.after !== undefined) {
    const idx = entries.findIndex((entry) => entry.id === options.after);
    if (idx === -1) throw agentError("not_found", `unknown entry cursor "${options.after}"`);
    const start = idx + 1;
    const slice = entries.slice(start, start + limit);
    const hasPrev = start > 0 && slice.length > 0;
    const hasNext = start + slice.length < entries.length;
    const lastAfter = slice.at(-1);
    return {
      data: slice,
      ...(hasPrev && slice[0] !== undefined ? { prev: slice[0].id } : {}),
      ...(hasNext && lastAfter !== undefined ? { next: lastAfter.id } : {}),
    };
  }

  if (options.before !== undefined) {
    const idx = entries.findIndex((entry) => entry.id === options.before);
    if (idx === -1) throw agentError("not_found", `unknown entry cursor "${options.before}"`);
    const start = Math.max(0, idx - limit);
    const slice = entries.slice(start, idx);
    const hasPrev = start > 0 && slice.length > 0;
    const hasNext = idx < entries.length && slice.length > 0;
    const lastBefore = slice.at(-1);
    return {
      data: slice,
      ...(hasPrev && slice[0] !== undefined ? { prev: slice[0].id } : {}),
      ...(hasNext && lastBefore !== undefined ? { next: lastBefore.id } : {}),
    };
  }

  const start = Math.max(0, entries.length - limit);
  const slice = entries.slice(start);
  const hasPrev = start > 0 && slice.length > 0;
  return {
    data: slice,
    ...(hasPrev && slice[0] !== undefined ? { prev: slice[0].id } : {}),
  };
}

// A durable turn can outlive its ledger write. Match only inputs incorporated in that same turn.
export function recordedTurnResults(
  events: readonly SessionEvent[],
  unfinished: readonly DshStoredMessage[],
): ReadonlyMap<string, DshStoredMessage> {
  const candidates = new Map(unfinished.map((m) => [m.id, m]));
  const results = new Map<string, DshStoredMessage>();
  const inputs = new Map<string, DshStoredMessage>();
  let turn: number | undefined;
  let answer: DshStoredMessage["answer"];
  for (const event of events) {
    if (event.type === "turn/start") {
      turn = event.data.turn;
      inputs.clear();
      answer = undefined;
    } else if (turn !== undefined && event.type === "user/message") {
      const source = event.data.source;
      if (source.kind !== "fastagent-user" && source.kind !== "fastagent-recovery") continue;
      const row = candidates.get(source.messageId);
      if (row)
        inputs.set(row.id, source.kind === "fastagent-user" ? { ...row, entryId: entryIdForSeq(event.seq) } : row);
    } else if (event.type === "assistant/message" && inputs.size && event.data.turn === turn) {
      answer = projectSessionEvent(event, new Map())?.answer;
    } else if (event.type === "turn/end" && event.data.turn === turn) {
      for (const row of inputs.values()) {
        const result = turnResult(row, event.data.reason, answer, event.time);
        if (result) results.set(row.id, result);
      }
      turn = undefined;
    }
  }
  return results;
}

export function turnResult(
  stored: DshStoredMessage,
  reason: TurnEndReason,
  answer: DshStoredMessage["answer"],
  updatedAt: number,
): DshStoredMessage | undefined {
  const base = { ...stored, updatedAt };
  switch (reason.kind) {
    case "interrupted":
    case "forked":
      return undefined;
    case "aborted":
      return reason.reason.kind === "disposed" ? undefined : { ...base, status: "canceled" };
    case "error":
      return { ...base, status: "failed", error: classifyLlmFailure(reason.error) };
    case "blocked":
      // The adapter's step limit is the only pre-step rejection in this composition.
      return answer ? { ...base, status: "completed", answer } : { ...base, status: "incomplete" };
    case "max-tokens":
    case "completed":
      return { ...base, status: reason.kind === "completed" ? "completed" : "incomplete", ...(answer && { answer }) };
  }
}

export function toPublicMessage(stored: DshStoredMessage): Message {
  return {
    id: MessageId.make(stored.id),
    sessionId: SessionId.make(stored.sessionId),
    ...(stored.idempotencyKey !== undefined ? { idempotencyKey: IdempotencyKey.make(stored.idempotencyKey) } : {}),
    ...(stored.metadata !== undefined ? { metadata: stored.metadata } : {}),
    status: stored.status,
    ...(stored.entryId !== undefined ? { entryId: stored.entryId } : {}),
    ...(stored.answer !== undefined ? { answer: stored.answer } : {}),
    ...(stored.error !== undefined ? { error: stored.error } : {}),
  };
}

/** Whether a DSH `LlmFailure` represents a transient failure eligible for retry. */
export function isRetryableLlmFailure(failure: LlmFailure): boolean {
  if (failure.code === "PI_AI_ERROR") return false;
  return (
    failure.code === "RATE_LIMIT" ||
    failure.code === "SERVER" ||
    failure.status === 429 ||
    (failure.status !== undefined && failure.status >= 500)
  );
}

/** Classify a DSH `LlmFailure` into FastAgent's `AgentErrorData`. */
export function classifyLlmFailure(failure: LlmFailure): AgentErrorData {
  if (failure.code === "DSH_CHECKPOINT_FAILED") {
    return { code: "unavailable", message: failure.message, retryable: false };
  }
  if (failure.code === "AUTH") {
    return { code: "auth_required", message: failure.message, retryable: false };
  }
  if (failure.code === "UNKNOWN_MODEL") {
    return { code: "missing_model", message: failure.message, retryable: false };
  }
  return {
    code: "model_error",
    message: failure.message,
    retryable: isRetryableLlmFailure(failure),
  };
}
