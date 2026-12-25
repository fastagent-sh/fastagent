/**
 * Live session runtime state, event channels, persistence helpers, and snapshot projection for
 * `@fastagent-sh/harness-dsh`.
 */
import { channel } from "node:diagnostics_channel";
import type { Context } from "@deepseek-ai/cordis";
import type { Agent as DshLoopAgent, AgentHandle } from "@deepseek-ai/dsh-agent";
import { LlmError } from "@deepseek-ai/dsh-llm";
import type { SessionEvent as DshSessionEventRecord } from "@deepseek-ai/dsh-session";
import {
  type ActiveTool,
  type AgentErrorData,
  type Message,
  type QueuedMessage,
  type Session,
  type SessionEvent,
  SessionId,
  agentError,
  hasEnded,
} from "@fastagent-sh/client/agent-api";
import type { EventChannelWatcher, PortableTool } from "@fastagent-sh/fastagent/harness";
import { deriveContextUsage, toPublicMessage } from "./projection.ts";
import type { DshEventStoreBackend, DshHarnessOptions, DshStoredMessage, DshStoredSession } from "./types.ts";

export interface SequencedEvent {
  readonly seq: number;
  readonly event: SessionEvent;
}

type Watcher = EventChannelWatcher<SequencedEvent>;

export interface Waiter {
  resolve(message: Message): void;
  reject(error: unknown): void;
}

export interface LiveSession {
  meta: DshStoredSession;
  dshAgent?: DshLoopAgent;
  dshHandle?: AgentHandle;
  instructionsDisposer?: (() => void) | undefined;
  toolsDisposer?: (() => void) | undefined;
  watchers: Set<Watcher>;
  waiters: Map<string, Set<Waiter>>;
  eventSeq: number;
  pendingSettlement?: Promise<void> | undefined;
  progressWrites: Promise<void>;
  pendingResults: Map<string, DshStoredMessage>;
  bufferedEvents: SessionEvent[];
  storageStatus: "ready" | "unconfirmed" | "broken";
  uncertainToolResults?: ReadonlySet<string>;
  toolNamesByCallId: Map<string, string>;
  costBySeq: Map<number, number>;
  pendingCosts: number[];
  liveReply: { active: boolean; text: string; thinking: string };
  activeTools: Map<string, ActiveTool>;
  activeTurnMessageIds: string[];
  queuedMessages: QueuedMessage[];
  lastAnswerInTurn?: { readonly entryId: string; readonly text: string } | undefined;
  retryCounts: Map<string, number>;
  cancelRequested: boolean;
  compacting: boolean;
  admitChain: Promise<void>;
  deleteLock?: Promise<void>;
}

/** Shared mutable runtime state owned by `openDshAgent` and passed to sibling runtime modules. */
export interface DshRuntimeState {
  readonly options: DshHarnessOptions;
  readonly ctx: Context;
  readonly store: DshEventStoreBackend;
  readonly toolsByName: Map<string, PortableTool>;
  readonly maxRetries: number;
  readonly baseDelayMs: number;
  readonly liveSessions: Map<string, LiveSession>;
  readonly allMessages: Map<string, Map<string, DshStoredMessage>>;
  readonly messagesByKey: Map<string, Map<string, string>>;
  nextSessionOrder: number;
  closing: boolean;
}

export function createLiveSession(meta: DshStoredSession, dshHandle?: AgentHandle): LiveSession {
  return {
    meta,
    ...(dshHandle !== undefined ? { dshAgent: dshHandle.agent, dshHandle } : {}),
    watchers: new Set(),
    waiters: new Map(),
    eventSeq: 0,
    progressWrites: Promise.resolve(),
    pendingResults: new Map(),
    bufferedEvents: [],
    storageStatus: "ready",
    toolNamesByCallId: new Map(),
    costBySeq: new Map(),
    pendingCosts: [],
    liveReply: { active: false, text: "", thinking: "" },
    activeTools: new Map(),
    activeTurnMessageIds: [],
    queuedMessages: [],
    retryCounts: new Map(),
    cancelRequested: false,
    compacting: false,
    admitChain: Promise.resolve(),
  };
}

function emitNow(live: LiveSession, event: SessionEvent): void {
  const seq = ++live.eventSeq;
  for (const watcher of live.watchers) watcher.push({ seq, event });
}

export function broadcast(live: LiveSession, event: SessionEvent): void {
  if (live.pendingSettlement !== undefined) {
    live.bufferedEvents.push(event);
    return;
  }
  emitNow(live, event);
}

export const storageFailures = channel("fastagent.dsh.storage.error");

export function failSessionWatchersAndWaiters(
  liveSessions: ReadonlyMap<string, LiveSession>,
  sessionId: string | undefined,
  error: unknown,
  status: "unconfirmed" | "broken" = "unconfirmed",
): void {
  storageFailures.publish({ sessionId, error });
  const message = "Could not confirm session storage. Check the original messages before taking further action.";
  const errData: AgentErrorData = { code: "unavailable", message, retryable: true };
  const targets = sessionId !== undefined ? [liveSessions.get(sessionId)].filter(Boolean) : [...liveSessions.values()];
  for (const live of targets as LiveSession[]) {
    if (live.storageStatus !== "broken") live.storageStatus = status;
    live.bufferedEvents.length = 0;
    const seq = ++live.eventSeq;
    for (const watcher of [...live.watchers]) {
      watcher.push({ seq, event: { type: "stream_error", error: errData } });
      watcher.end();
    }
    for (const [msgId, waiterSet] of live.waiters) {
      for (const waiter of [...waiterSet]) {
        waiter.reject(agentError("unconfirmed", message, { sessionId: live.meta.id, messageId: msgId }));
      }
      waiterSet.clear();
    }
  }
}

export async function persistSessionMeta(state: DshRuntimeState, meta: DshStoredSession): Promise<void> {
  if (state.store.putSessionMeta !== undefined) {
    await state.store.putSessionMeta(meta);
  }
}

async function saveResult(
  state: DshRuntimeState,
  live: LiveSession,
  result: DshStoredMessage,
): Promise<DshStoredMessage> {
  const { store } = state;
  try {
    await store.putMessage?.(result);
    return result;
  } catch (error) {
    // A lost reply is not permission to repeat a write. Only a confirmed open row can be retried.
    failSessionWatchersAndWaiters(state.liveSessions, live.meta.id, error);
    const row = await store.getMessage?.(result.sessionId, result.id).catch((readError: unknown) => {
      storageFailures.publish({ sessionId: result.sessionId, error: readError });
      return undefined;
    });
    if (!row || row.id !== result.id || row.sessionId !== result.sessionId) {
      live.storageStatus = "broken";
      throw checkpointFailure();
    }
    if (!hasEnded(row)) throw checkpointFailure();
    return row;
  }
}

export async function commitFlushedResults(
  state: DshRuntimeState,
  live: LiveSession,
  settlement?: Promise<void>,
): Promise<void> {
  if (live.pendingResults.size === 0) return;
  await live.progressWrites;
  if (live.storageStatus === "broken") throw checkpointFailure();
  const committed: DshStoredMessage[] = [];
  for (const result of live.pendingResults.values()) {
    const confirmed = await saveResult(state, live, result);
    indexMessage(state, confirmed);
    live.pendingResults.delete(confirmed.id);
    committed.push(confirmed);
  }
  live.meta = { ...live.meta, updatedAt: Date.now() };
  try {
    await persistSessionMeta(state, live.meta);
  } catch (error) {
    failSessionWatchersAndWaiters(state.liveSessions, live.meta.id, error);
    throw checkpointFailure();
  }
  if (live.pendingSettlement === settlement && live.storageStatus === "unconfirmed") live.storageStatus = "ready";
  for (const result of committed) {
    const message = toPublicMessage(result);
    emitNow(live, { type: "done", message });
    notifyMessageSettled(live, message);
  }
}

// AgentLoop preserves structured failure codes only for LlmError.
export function checkpointFailure(): LlmError {
  return LlmError.fromFailure({
    code: "DSH_CHECKPOINT_FAILED",
    message: "Could not confirm the DSH session checkpoint",
  });
}

export function indexMessage(state: DshRuntimeState, stored: DshStoredMessage): void {
  let bySession = state.allMessages.get(stored.sessionId);
  if (bySession === undefined) {
    bySession = new Map();
    state.allMessages.set(stored.sessionId, bySession);
  }
  bySession.set(stored.id, stored);
  if (stored.idempotencyKey !== undefined) {
    let keys = state.messagesByKey.get(stored.sessionId);
    if (keys === undefined) {
      keys = new Map();
      state.messagesByKey.set(stored.sessionId, keys);
    }
    keys.set(stored.idempotencyKey, stored.id);
  }
}

export async function persistMessage(state: DshRuntimeState, stored: DshStoredMessage): Promise<void> {
  indexMessage(state, stored);
  if (state.store.putMessage !== undefined) {
    await state.store.putMessage(stored);
  }
}

export function getStoredMessage(
  state: DshRuntimeState,
  sessionId: string,
  messageId: string,
): DshStoredMessage | undefined {
  return state.allMessages.get(sessionId)?.get(messageId);
}

export function notifyMessageSettled(live: LiveSession, message: Message): void {
  const waiters = live.waiters.get(message.id);
  if (waiters !== undefined) {
    for (const waiter of [...waiters]) waiter.resolve(message);
    waiters.clear();
    live.waiters.delete(message.id);
  }
}

export function requireSession(state: DshRuntimeState, sessionId: string): LiveSession {
  const live = state.liveSessions.get(sessionId);
  if (live === undefined || live.meta.deleted) {
    throw agentError("not_found", `session "${sessionId}" not found`);
  }
  return live;
}

export async function readSessionRawEvents(
  state: DshRuntimeState,
  live: LiveSession,
): Promise<readonly DshSessionEventRecord[]> {
  if (live.dshAgent !== undefined) {
    return live.dshAgent.session.snapshotEvents();
  }
  const handle = await state.store.open(live.meta.id, "read");
  try {
    const { events } = await handle.read();
    return events as unknown as readonly DshSessionEventRecord[];
  } finally {
    await handle.close();
  }
}

export function sessionBusy(live: LiveSession): boolean {
  return (
    live.dshAgent?.status === "running" ||
    live.activeTurnMessageIds.length > 0 ||
    live.queuedMessages.length > 0 ||
    live.pendingResults.size > 0 ||
    live.pendingSettlement !== undefined
  );
}

export function buildSessionSnapshotFromEvents(
  state: DshRuntimeState,
  live: LiveSession,
  rawEvents: readonly DshSessionEventRecord[],
): Session {
  const contextUsage = deriveContextUsage(rawEvents, state.options.models, live.meta.inheritedContextUsage);
  const reply = live.liveReply.active
    ? {
        text: live.liveReply.text,
        ...(live.liveReply.thinking.length > 0 ? { thinking: live.liveReply.thinking } : {}),
      }
    : undefined;
  const activeTools = live.activeTools.size > 0 ? [...live.activeTools.values()] : undefined;
  const queuedMessages = live.queuedMessages.length > 0 ? [...live.queuedMessages] : undefined;
  return {
    id: SessionId.make(live.meta.id),
    status: sessionBusy(live) ? "running" : "idle",
    ...(live.meta.title !== undefined ? { title: live.meta.title } : {}),
    createdAt: live.meta.createdAt,
    updatedAt: live.meta.updatedAt,
    ...(live.meta.model !== undefined ? { model: live.meta.model } : {}),
    ...(live.meta.thinkingLevel !== undefined ? { thinkingLevel: live.meta.thinkingLevel } : {}),
    ...(live.meta.instructions !== undefined ? { instructions: live.meta.instructions } : {}),
    ...(live.meta.tools !== undefined ? { tools: [...live.meta.tools] } : {}),
    ...(live.meta.maxSteps !== undefined ? { maxSteps: live.meta.maxSteps } : {}),
    ...(reply !== undefined ? { reply } : {}),
    ...(activeTools !== undefined ? { activeTools } : {}),
    ...(queuedMessages !== undefined ? { queuedMessages } : {}),
    ...(live.compacting ? { compacting: true } : {}),
    ...(contextUsage !== undefined ? { contextUsage } : {}),
    usage: structuredClone(live.meta.usage),
  };
}

export async function buildSessionSnapshot(state: DshRuntimeState, live: LiveSession): Promise<Session> {
  const rawEvents = await readSessionRawEvents(state, live);
  return buildSessionSnapshotFromEvents(state, live, rawEvents);
}

export async function pushStateSnapshot(state: DshRuntimeState, live: LiveSession): Promise<void> {
  if (live.watchers.size === 0) return;
  const session = await buildSessionSnapshot(state, live);
  broadcast(live, { type: "state", session });
}
