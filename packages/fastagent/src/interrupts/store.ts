/**
 * Durable persistence & pure state projections for serving-layer human-in-the-loop interrupts
 * (`interrupts.sqlite`, PostgreSQL `fastagent_interrupts`, or in-memory), backed by `ScopedKvStore`.
 */
import { createHash } from "node:crypto";
import {
  type AgentErrorData,
  type ApprovalPolicyRef,
  type ContentPart,
  type DecodedInterruptResolution,
  type Entry,
  type IdempotencyKey,
  type InterruptId,
  type InterruptOutcome,
  type Json,
  type Message,
  type MessageId,
  type MessageStatus,
  type Metadata,
  type PendingInterrupt,
  type QueuedMessage,
  type SendRequest,
  type Session,
  type SessionId,
  agentError,
} from "@fastagent-sh/client/agent-api";
import type { ToolApprovalDecision } from "../harnesses/tool.ts";
import type { FencedPgWriter } from "../storage/postgres-kit.ts";
import type { PostgresDatabase } from "../postgres.ts";
import { type ScopedKvStore, openMemoryKvStore, openPostgresKvStore, openSqliteKvStore } from "../storage/kv.ts";

const CONTINUATION_HEADER = "[fastagent:interrupt-resume]";
export const PLACEHOLDER_PREFIX = "[fastagent:interrupt-parked:";

const INTERRUPT_KV_SPEC = {
  table: "fastagent_interrupts",
  keyColumn: "session_id",
  valueColumn: "state_json",
  label: "Interrupt store",
} as const;

export type ApprovalPendingInterrupt = Extract<PendingInterrupt, { readonly kind: "approval" }>;
type InputPendingInterrupt = Extract<PendingInterrupt, { readonly kind: "input" }>;

type StoredInterruptState =
  | { readonly status: "pending" }
  | {
      readonly status: "approved";
      readonly outcome: Extract<InterruptOutcome, { readonly status: "approved" }>;
      readonly key?: IdempotencyKey;
    }
  | {
      readonly status: "denied";
      readonly outcome: Extract<InterruptOutcome, { readonly status: "denied" }>;
      readonly key?: IdempotencyKey;
    }
  | {
      readonly status: "submitted";
      readonly outcome: Extract<InterruptOutcome, { readonly status: "submitted" }>;
      readonly input: Record<string, Json>;
      readonly key?: IdempotencyKey;
    }
  | { readonly status: "canceled"; readonly outcome: Extract<InterruptOutcome, { readonly status: "canceled" }> };

export type StoredApprovalInterruptItem = {
  readonly interrupt: ApprovalPendingInterrupt;
  readonly rawArgs: Json;
  /** Validated/normalized tool arguments captured when the approval parked, re-verified on wake. */
  readonly normalizedArgs: Json;
  /** Deterministic SHA-256 hex digest of canonicalized `normalizedArgs` captured when parked. */
  readonly argsHash: string;
  readonly placeholderEntryId?: string;
  readonly state: StoredInterruptState;
};

interface SubmittedQuestion {
  readonly summary: string;
  readonly inputSchema?: Record<string, Json>;
  readonly input: Record<string, Json>;
}

type StoredInputInterruptItem = {
  readonly priorAnswers: readonly SubmittedQuestion[];
  readonly interrupt: InputPendingInterrupt;
  readonly rawArgs: Json;
  readonly placeholderEntryId?: string;
  readonly state: StoredInterruptState;
};

export type StoredInterruptItem = StoredApprovalInterruptItem | StoredInputInterruptItem;

export const isApprovalItem = (item: StoredInterruptItem): item is StoredApprovalInterruptItem =>
  item.interrupt.kind === "approval";

export interface StoredResolvedRecord {
  readonly key?: IdempotencyKey;
  readonly messageId: MessageId;
  readonly outcome: InterruptOutcome;
}

export interface StoredInterruptMessage {
  readonly id: MessageId;
  readonly sessionId: SessionId;
  readonly idempotencyKey?: IdempotencyKey;
  readonly metadata?: Metadata;
  readonly entryId?: string;
  readonly phase: "parked" | "resuming" | "settled";
  readonly status: MessageStatus;
  readonly answer?: { readonly entryId: string; readonly text: string };
  readonly error?: AgentErrorData;
  readonly items: readonly StoredInterruptItem[];
  readonly activeInnerMessageId?: MessageId;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface StoredQueuedSend {
  readonly id: MessageId;
  readonly request: SendRequest;
  readonly mode: "steer" | "queue";
  readonly createdAt: number;
}

export interface RewrittenToolResult {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly isError: boolean;
  readonly content: readonly ContentPart[];
  readonly details?: Json;
}

export interface SessionInterruptState {
  readonly sessionId: SessionId;
  readonly messages: Readonly<Record<string, StoredInterruptMessage>>;
  readonly activeMessageId?: MessageId;
  readonly queued: readonly StoredQueuedSend[];
  readonly resolvedKeys: Readonly<Record<string, StoredResolvedRecord>>;
  readonly hiddenEntryIds: readonly string[];
  readonly rewrittenEntries: Readonly<Record<string, RewrittenToolResult>>;
  readonly continuationNonces?: readonly string[];
  readonly parkedInterruptIds?: readonly string[];
}

export interface InterruptStore {
  list(): Promise<readonly SessionInterruptState[]>;
  get(sessionId: SessionId): Promise<SessionInterruptState | undefined>;
  put(state: SessionInterruptState): Promise<void>;
  delete(sessionId: SessionId): Promise<void>;
  close(): Promise<void>;
}

export function emptySessionState(sessionId: SessionId): SessionInterruptState {
  return {
    sessionId,
    messages: {},
    queued: [],
    resolvedKeys: {},
    hiddenEntryIds: [],
    rewrittenEntries: {},
    continuationNonces: [],
    parkedInterruptIds: [],
  };
}

function interruptStoreOver(kv: ScopedKvStore): InterruptStore {
  return {
    async list() {
      const rows = await kv.list();
      return rows.map((row) => JSON.parse(row.value) as SessionInterruptState);
    },
    async get(sessionId) {
      const raw = await kv.get(sessionId);
      return raw === undefined ? undefined : (JSON.parse(raw) as SessionInterruptState);
    },
    async put(state) {
      await kv.put(state.sessionId, JSON.stringify(state));
    },
    async delete(sessionId) {
      await kv.del(sessionId);
    },
    close: () => kv.close(),
  };
}

export function memoryInterruptStore(): InterruptStore {
  return interruptStoreOver(openMemoryKvStore());
}

export function sqliteInterruptStore(filePath: string): InterruptStore {
  return interruptStoreOver(
    openSqliteKvStore(filePath, {
      ...INTERRUPT_KV_SPEC,
      journalMode: "WAL",
      closedError: () => agentError("unavailable", "Interrupt store is closed"),
    }),
  );
}

export function postgresInterruptStore(
  database: PostgresDatabase,
  instanceName: string,
  writer: FencedPgWriter,
): InterruptStore {
  if (!instanceName) {
    throw new Error("postgresInterruptStore requires a non-empty instance name");
  }
  return interruptStoreOver(openPostgresKvStore(database, instanceName, INTERRUPT_KV_SPEC, writer));
}

export type StagedApprovalInterruptItem = {
  readonly id: InterruptId;
  readonly kind: "approval";
  readonly toolCallId: string;
  readonly toolName: string;
  readonly summary: string;
  readonly args?: Json;
  readonly policy?: ApprovalPolicyRef;
  readonly supersedes?: InterruptId;
  readonly rawArgs: Json;
  readonly normalizedArgs: Json;
  readonly argsHash: string;
  readonly createdAt: number;
};

type StagedInputInterruptItem = {
  readonly priorAnswers: readonly SubmittedQuestion[];
  readonly id: InterruptId;
  readonly kind: "input";
  readonly toolCallId: string;
  readonly toolName: string;
  readonly summary: string;
  readonly inputSchema?: Record<string, Json>;
  readonly rawArgs: Json;
  readonly createdAt: number;
};

export type StagedInterruptItem = StagedApprovalInterruptItem | StagedInputInterruptItem;

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalizeJson(item));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).toSorted()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = canonicalizeJson(entry);
    }
    return out;
  }
  return value;
}

/** Compute a deterministic SHA-256 hex digest of normalized tool arguments (object key order independent). */
export function hashNormalizedArgs(value: unknown): string {
  const serialized = JSON.stringify(canonicalizeJson(value)) ?? "null";
  return createHash("sha256").update(serialized).digest("hex");
}

function pendingInterruptsOf(items: readonly StoredInterruptItem[]): PendingInterrupt[] {
  return items.flatMap((item) => (item.state.status === "pending" ? [item.interrupt] : []));
}

export function parkedStatusOf(items: readonly StoredInterruptItem[]): "awaiting_approval" | "input_required" {
  const pending = pendingInterruptsOf(items);
  return pending.some((item) => item.kind === "approval") ? "awaiting_approval" : "input_required";
}

export function toPublicInterruptMessage(stored: StoredInterruptMessage): Message {
  const pending = pendingInterruptsOf(stored.items);
  return {
    id: stored.id,
    sessionId: stored.sessionId,
    ...(stored.idempotencyKey === undefined ? {} : { idempotencyKey: stored.idempotencyKey }),
    ...(stored.metadata === undefined ? {} : { metadata: stored.metadata }),
    status: stored.status,
    ...(stored.entryId === undefined ? {} : { entryId: stored.entryId }),
    ...(pending.length > 0 ? { interrupts: pending } : {}),
    ...(stored.answer === undefined ? {} : { answer: stored.answer }),
    ...(stored.error === undefined ? {} : { error: stored.error }),
  };
}

function normalizePolicyRef(policy: ApprovalPolicyRef | undefined): ApprovalPolicyRef | undefined {
  if (policy === undefined) return undefined;
  const ruleId = typeof policy.ruleId === "string" && policy.ruleId.trim() !== "" ? policy.ruleId.trim() : undefined;
  const ruleVersion =
    typeof policy.ruleVersion === "string" && policy.ruleVersion.trim() !== "" ? policy.ruleVersion.trim() : undefined;
  const requiredRole =
    typeof policy.requiredRole === "string" && policy.requiredRole.trim() !== ""
      ? policy.requiredRole.trim()
      : undefined;
  if (ruleId === undefined && ruleVersion === undefined && requiredRole === undefined) return undefined;
  return {
    ...(ruleId === undefined ? {} : { ruleId }),
    ...(ruleVersion === undefined ? {} : { ruleVersion }),
    ...(requiredRole === undefined ? {} : { requiredRole }),
  };
}

export function normalizeApprovalDecision(
  toolName: string,
  decision: ToolApprovalDecision,
  parsedArgs: unknown,
):
  | { required: false }
  | {
      required: true;
      summary: string;
      args?: Json;
      policy?: ApprovalPolicyRef;
    } {
  if (decision === false) return { required: false };
  if (decision === true) return { required: true, summary: `Approve tool "${toolName}"` };
  if (typeof decision === "string") {
    return { required: true, summary: decision.trim() || `Approve tool "${toolName}"` };
  }
  const summary = decision.summary?.trim() || `Approve tool "${toolName}"`;
  const policy = normalizePolicyRef(decision.policy);
  return {
    required: true,
    summary,
    ...(decision.includeArgs ? { args: structuredClone(parsedArgs) as Json } : {}),
    ...(policy === undefined ? {} : { policy }),
  };
}

function validateJsonSchemaType(expectedType: unknown, actual: unknown): boolean {
  switch (expectedType) {
    case "string":
      return typeof actual === "string";
    case "number":
      return typeof actual === "number" && Number.isFinite(actual);
    case "integer":
      return typeof actual === "number" && Number.isInteger(actual);
    case "boolean":
      return typeof actual === "boolean";
    case "null":
      return actual === null;
    case "array":
      return Array.isArray(actual);
    case "object":
      return typeof actual === "object" && actual !== null && !Array.isArray(actual);
    default:
      return true;
  }
}

function validateSubmittedInputAgainstJsonSchema(
  schema: Record<string, Json> | undefined,
  input: Record<string, Json>,
): string | undefined {
  if (schema === undefined) return undefined;
  const required = Array.isArray(schema.required)
    ? schema.required.filter((k): k is string => typeof k === "string")
    : [];
  for (const key of required) {
    if (!(key in input) || input[key] === undefined) {
      return `missing required field "${key}"`;
    }
  }
  const properties =
    typeof schema.properties === "object" && schema.properties !== null && !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, Record<string, unknown>>)
      : undefined;
  if (properties !== undefined) {
    for (const [key, propSchema] of Object.entries(properties)) {
      if (!(key in input) || input[key] === undefined) continue;
      const value = input[key];
      if (propSchema.type !== undefined && !validateJsonSchemaType(propSchema.type, value)) {
        return `field "${key}" must be of type ${String(propSchema.type)}`;
      }
      if (Array.isArray(propSchema.enum) && !propSchema.enum.includes(value)) {
        return `field "${key}" must be one of (${propSchema.enum.map((v) => JSON.stringify(v)).join(", ")})`;
      }
    }
    if (schema.additionalProperties === false) {
      const extra = Object.keys(input).find((k) => !(k in properties));
      if (extra !== undefined) return `unexpected field "${extra}"`;
    }
  }
  return undefined;
}

export function validateResolutionPayload(item: StoredInterruptItem, resolution: DecodedInterruptResolution): void {
  const { interrupt } = item;
  if (interrupt.kind === "approval" && resolution.action === "submit") {
    throw agentError(
      "invalid_request",
      `Interrupt ${interrupt.id} is a tool approval: pass action "approve" or "deny"`,
    );
  }
  if (interrupt.kind === "input" && resolution.action === "approve") {
    throw agentError(
      "invalid_request",
      `Interrupt ${interrupt.id} requires structured input: pass action "submit" with input (or "deny")`,
    );
  }
  if (interrupt.kind === "input" && resolution.action === "submit") {
    const schemaProblem = validateSubmittedInputAgainstJsonSchema(interrupt.inputSchema, resolution.input);
    if (schemaProblem !== undefined) {
      throw agentError("invalid_request", `Invalid input for interrupt ${interrupt.id}: ${schemaProblem}`);
    }
  }
}

export function formatContinuationPrompt(nonce: string, outcomes: readonly RewrittenToolResult[]): string {
  const sections = outcomes.map((outcome) => {
    const text = outcome.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
    return [
      CONTINUATION_HEADER,
      `nonce: ${nonce}`,
      `toolCallId: ${outcome.toolCallId}`,
      `toolName: ${outcome.toolName}`,
      `status: ${outcome.isError ? "error" : "ok"}`,
      "output:",
      text,
    ].join("\n");
  });
  return sections.join("\n---\n");
}

export function toToolResultEntry(id: string, timestamp: number, rewritten: RewrittenToolResult): Entry {
  return {
    id,
    timestamp,
    kind: "tool_result",
    data: {
      toolCallId: rewritten.toolCallId,
      toolName: rewritten.toolName,
      isError: rewritten.isError,
      content: rewritten.content.map((part) => ({ ...part })),
      ...(rewritten.details === undefined ? {} : { details: rewritten.details }),
    },
  };
}

function parseContinuationBlock(
  block: string,
): { readonly nonce: string; readonly outcome: RewrittenToolResult } | undefined {
  if (!block.startsWith(CONTINUATION_HEADER)) return undefined;
  const nonce = /^nonce:\s*(.+)$/m.exec(block)?.[1]?.trim();
  const toolCallId = /^toolCallId:\s*(.+)$/m.exec(block)?.[1]?.trim();
  const toolName = /^toolName:\s*(.+)$/m.exec(block)?.[1]?.trim();
  const status = /^status:\s*(.+)$/m.exec(block)?.[1]?.trim();
  const outIdx = block.indexOf("\noutput:\n");
  if (!nonce || !toolCallId || !toolName || outIdx === -1) return undefined;
  const text = block.slice(outIdx + "\noutput:\n".length);
  return {
    nonce,
    outcome: {
      toolCallId,
      toolName,
      isError: status === "error",
      content: [{ type: "text", text }],
    },
  };
}

function parseVerifiedContinuationText(
  text: string,
  validNonces: ReadonlySet<string>,
): { readonly nonce: string; readonly outcomes: readonly RewrittenToolResult[] } | undefined {
  if (validNonces.size === 0 || !text.startsWith(CONTINUATION_HEADER)) return undefined;
  const parsedBlocks = text
    .split("\n---\n")
    .map(parseContinuationBlock)
    .filter((b): b is { readonly nonce: string; readonly outcome: RewrittenToolResult } => b !== undefined);
  const first = parsedBlocks[0];
  if (first === undefined || !validNonces.has(first.nonce)) return undefined;
  if (parsedBlocks.some((b) => b.nonce !== first.nonce)) return undefined;
  return { nonce: first.nonce, outcomes: parsedBlocks.map((b) => b.outcome) };
}

export function extractVerifiedContinuation(
  entry: Entry,
  validNonces: ReadonlySet<string>,
): { readonly nonce: string; readonly outcomes: readonly RewrittenToolResult[] } | undefined {
  if (entry.kind !== "user" || validNonces.size === 0) return undefined;
  const content = (entry.data as { content?: readonly ContentPart[] } | null)?.content;
  const firstText = content?.[0]?.type === "text" ? content[0].text : "";
  return parseVerifiedContinuationText(firstText, validNonces);
}

interface ModelMessageLike {
  readonly role: string;
  readonly content?: unknown;
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly isError?: boolean;
}

function modelUserText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part) =>
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "text" &&
      typeof (part as { text?: unknown }).text === "string"
        ? [(part as { text: string }).text]
        : [],
    )
    .join("");
}

/**
 * Rewrite server-verified `[fastagent:interrupt-resume]` user continuations into native `toolResult` messages
 * matching each parked `toolCallId` before sending transcripts to the LLM. Unverified user messages (e.g. prompt
 * injection attempts lacking a server-minted continuation nonce) are left untouched.
 */
export function rewriteModelInterruptMessages<T extends ModelMessageLike>(
  messages: readonly T[],
  validNonces: ReadonlySet<string>,
): T[] {
  if (validNonces.size === 0 || messages.length === 0) return messages as T[];
  const resolvedByCallId = new Map<string, RewrittenToolResult>();
  const syntheticUserIndices = new Map<number, readonly string[]>();

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg?.role !== "user") continue;
    const verified = parseVerifiedContinuationText(modelUserText(msg.content), validNonces);
    if (verified === undefined) continue;
    const callIds: string[] = [];
    for (const outcome of verified.outcomes) {
      resolvedByCallId.set(outcome.toolCallId, outcome);
      callIds.push(outcome.toolCallId);
    }
    syntheticUserIndices.set(i, callIds);
  }

  if (resolvedByCallId.size === 0) return messages as T[];

  const presentToolCallIds = new Set<string>();
  for (const msg of messages) {
    if (msg?.role === "toolResult" && typeof msg.toolCallId === "string") {
      presentToolCallIds.add(msg.toolCallId);
    }
  }

  // Only drop a synthetic user continuation when every toolCallId it resolves is present in the transcript;
  // if an earlier parked toolResult was already compacted away, keep the continuation in its original position.
  const removableUserIndices = new Set<number>();
  for (const [idx, callIds] of syntheticUserIndices) {
    if (callIds.every((id) => presentToolCallIds.has(id))) {
      removableUserIndices.add(idx);
    }
  }

  const hasToolCallPart = (msg: ModelMessageLike | undefined): boolean =>
    Array.isArray(msg?.content) &&
    msg.content.some(
      (part) => part !== null && typeof part === "object" && (part as { type?: unknown }).type === "toolCall",
    );

  // If the inner harness produced a stale text-only assistant message after a parked tool round (e.g. when a parallel
  // non-gated tool ran alongside a parked tool), drop that stale assistant message so the transcript ends cleanly on
  // the rewritten `toolResult`s rather than leaving an invalid trailing `assistant` message.
  const staleAssistantIndices = new Set<number>();
  for (const userIdx of removableUserIndices) {
    const callIdSet = new Set(syntheticUserIndices.get(userIdx) ?? []);
    let lastToolResultIdx = -1;
    for (let j = userIdx - 1; j >= 0; j--) {
      const m = messages[j];
      if (m?.role === "toolResult") {
        if (lastToolResultIdx === -1) lastToolResultIdx = j;
        if (typeof m.toolCallId === "string" && callIdSet.has(m.toolCallId)) {
          for (let k = lastToolResultIdx + 1; k < userIdx; k++) {
            if (messages[k]?.role === "assistant" && !hasToolCallPart(messages[k])) staleAssistantIndices.add(k);
          }
          break;
        }
      } else if (m?.role === "user") {
        break;
      }
    }
  }

  const rewritten: T[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i] as T;
    if (removableUserIndices.has(i) || staleAssistantIndices.has(i)) continue;
    if (msg.role === "toolResult" && typeof msg.toolCallId === "string") {
      const outcome = resolvedByCallId.get(msg.toolCallId);
      if (outcome !== undefined) {
        rewritten.push({
          ...msg,
          toolName: outcome.toolName,
          isError: outcome.isError,
          content: outcome.content.map((part) => ({ ...part })),
        });
        continue;
      }
    }
    rewritten.push(msg);
  }
  return rewritten;
}

function isVerifiedParkPlaceholder(entry: Entry, validInterruptIds: ReadonlySet<string>): boolean {
  if (entry.kind !== "tool_result" || validInterruptIds.size === 0) return false;
  const content = (entry.data as { content?: readonly ContentPart[] } | null)?.content;
  const firstText = content?.[0]?.type === "text" ? content[0].text : "";
  if (!firstText.startsWith(PLACEHOLDER_PREFIX)) return false;
  const endBracket = firstText.indexOf("]", PLACEHOLDER_PREFIX.length);
  if (endBracket === -1) return false;
  const id = firstText.slice(PLACEHOLDER_PREFIX.length, endBracket);
  return validInterruptIds.has(id);
}

export function applyEntryProjection(
  entry: Entry,
  state: SessionInterruptState | undefined,
  extraNonce?: string,
  extraInterruptIds?: ReadonlySet<string>,
): Entry | undefined {
  if (state?.hiddenEntryIds.includes(entry.id)) return undefined;
  const rewritten = state?.rewrittenEntries[entry.id];
  if (rewritten !== undefined) {
    return toToolResultEntry(entry.id, entry.timestamp, rewritten);
  }
  const validInterrupts = new Set([...(state?.parkedInterruptIds ?? []), ...(extraInterruptIds ?? [])]);
  if (isVerifiedParkPlaceholder(entry, validInterrupts)) return undefined;
  const validNonces = new Set([
    ...(state?.continuationNonces ?? []),
    ...(extraNonce === undefined ? [] : [extraNonce]),
  ]);
  const verified = extractVerifiedContinuation(entry, validNonces);
  const lastOutcome = verified?.outcomes.at(-1);
  if (lastOutcome !== undefined) return toToolResultEntry(entry.id, entry.timestamp, lastOutcome);
  return entry;
}

export function overlaySession(raw: Session, state: SessionInterruptState | undefined): Session {
  if (state === undefined) return raw;
  const active = state.activeMessageId === undefined ? undefined : state.messages[state.activeMessageId];
  const queuedExtras: QueuedMessage[] = state.queued.map((q) => ({ id: q.id, mode: q.mode }));
  const mergedQueued = [...(raw.queuedMessages ?? []), ...queuedExtras];
  if (active === undefined) {
    if (queuedExtras.length === 0) return raw;
    return { ...raw, queuedMessages: mergedQueued };
  }
  const pending = pendingInterruptsOf(active.items);
  const status = active.phase === "parked" ? parkedStatusOf(active.items) : "running";
  const { reply: _reply, activeTools: _tools, interrupts: _prevInt, queuedMessages: _prevQueued, ...base } = raw;
  return {
    ...base,
    status,
    ...(active.phase === "resuming" && raw.reply !== undefined ? { reply: raw.reply } : {}),
    ...(active.phase === "resuming" && raw.activeTools !== undefined ? { activeTools: raw.activeTools } : {}),
    ...(pending.length > 0 ? { interrupts: pending } : {}),
    ...(mergedQueued.length > 0 ? { queuedMessages: mergedQueued } : {}),
  };
}
