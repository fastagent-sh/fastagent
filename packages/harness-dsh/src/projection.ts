/**
 * Pure projection from DSH `SessionEvent` logs to FastAgent `Entry`, cursor pagination,
 * `Usage` / `ContextUsage` derivation, and `AgentErrorData` classification.
 */
import { isCompactCheckpointSource } from "@deepseek-ai/dsh-compaction/checkpoint";
import type { ContentBlock, LlmFailure, TokenUsage } from "@deepseek-ai/dsh-llm";
import type { SessionEvent, TurnEndReason } from "@deepseek-ai/dsh-session";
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
      readonly displayContent: readonly ContentPart[];
    };
    "fastagent-recovery": {
      readonly kind: "fastagent-recovery";
      readonly messageIds: readonly string[];
    };
  }
}

export const entryIdForSeq = (seq: number): string => `e_${seq}`;

export function seqForEntryId(entryId: string): number | undefined {
  if (!entryId.startsWith("e_")) return undefined;
  const parsed = Number(entryId.slice(2));
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

export function emptyUsage(): Usage {
  return { models: {}, tools: {} };
}

function addTokens(target: Record<string, Tokens>, key: string, delta: Tokens): void {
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

function toFastAgentTokens(usage: TokenUsage | undefined): Tokens {
  const cost = usage && "cost" in usage && typeof usage.cost === "number" ? usage.cost : undefined;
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

export function accountForEvent(total: Usage, event: SessionEvent): Usage {
  if (event.type === "session/end-seed" && event.data.inherited) return emptyUsage();
  if (event.type === "compaction/summary") return accountForReport(total, event.data.usage);
  if (event.type !== "assistant/message" && event.type !== "assistant/attempt") return total;
  const report = event.data.stream.findLast((record) => record.type === "chunk" && record.chunk.type === "usage");
  if (report?.type !== "chunk" || report.chunk.type !== "usage") return total;
  return accountForReport(total, report.chunk.usage);
}
function accountForReport(total: Usage, usage: TokenUsage | undefined): Usage {
  if (!usage || !("modelKey" in usage) || typeof usage.modelKey !== "string") return total;
  const models = { ...total.models };
  addTokens(models, usage.modelKey, toFastAgentTokens(usage));
  return { ...total, models };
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
  readonly hasToolCalls?: boolean;
  readonly assistantText?: string;
  readonly stop?: "max_tokens" | "failed" | "aborted";
}

/**
 * Project one DSH `SessionEvent` into a FastAgent `Entry`, or `undefined` for internal lifecycle events.
 */
export function projectSessionEvent(
  event: SessionEvent,
  toolNamesByCallId: Map<string, string>,
): ProjectedEntryResult | undefined {
  const id = entryIdForSeq(event.seq);
  const timestamp = event.time;

  if (event.type === "user/message") {
    const msg = event.data;
    if (msg.source.kind === "fastagent-recovery") return undefined;
    if (isCompactCheckpointSource(msg.source)) {
      return {
        seq: event.seq,
        entry: {
          id,
          timestamp,
          kind: "compaction",
          data: { summary: blocksToText(msg.content) },
        },
      };
    }
    if (msg.source.kind === "fastagent-user") {
      return {
        seq: event.seq,
        messageId: msg.id,
        entry: {
          id,
          timestamp,
          kind: "user",
          data: {
            content: msg.source.displayContent.map((part) => ({ ...part })),
            messageId: msg.id,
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
    const tokens = toFastAgentTokens(payload.usage);
    const data: Record<string, unknown> = {
      text,
      ...(thinking !== undefined ? { thinking } : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      ...(stop !== undefined ? { stop } : {}),
      usage: tokens,
    };
    return {
      seq: event.seq,
      hasToolCalls: toolCalls.length > 0,
      assistantText: text,
      ...(stop !== undefined ? { stop } : {}),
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
    const text = blocksToText(payload.message.content);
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
export function projectSessionLog(events: readonly SessionEvent[]): ProjectedEntryResult[] {
  const toolNamesByCallId = new Map<string, string>();
  const out: ProjectedEntryResult[] = [];
  for (const event of events) {
    const projected = projectSessionEvent(event, toolNamesByCallId);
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
    if (event.type === "user/message" && isCompactCheckpointSource(event.data.source)) {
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

export function outcome(
  row: DshStoredMessage,
  reason: TurnEndReason,
  answer: DshStoredMessage["answer"],
  updatedAt: number,
): DshStoredMessage | undefined {
  const base = { ...row, updatedAt };
  switch (reason.kind) {
    case "interrupted":
    case "forked":
      return undefined;
    case "aborted":
      return reason.reason.kind === "disposed" ? undefined : { ...base, status: "canceled" };
    case "error":
      return { ...base, status: "failed", error: classifyLlmFailure(reason.error) };
    case "blocked":
    case "completed":
    case "max-tokens":
      return {
        ...base,
        status: reason.kind === "max-tokens" || (reason.kind === "blocked" && !answer) ? "incomplete" : "completed",
        ...(answer && { answer }),
      };
  }
}

/** Convert a durable ledger message into the public Agent API `Message`. */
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
  if (failure.code === "DSH_CHECKPOINT_FAILED")
    return { code: "unavailable", message: failure.message, retryable: false };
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
