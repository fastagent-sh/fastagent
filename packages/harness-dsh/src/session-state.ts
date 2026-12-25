/**
 * Live session runtime state, event channels, persistence helpers, and snapshot projection for
 * `@fastagent-sh/harness-dsh`.
 */
import { channel } from "node:diagnostics_channel";
import type { Context } from "@deepseek-ai/cordis";
import type { Agent as DshLoopAgent, AgentHandle } from "@deepseek-ai/dsh-agent";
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
  bufferedEvents: SessionEvent[];
  storageErrored: boolean;
  toolNamesByCallId: Map<string, string>;
  costBySeq: Map<number, number>;
  pendingCosts: number[];
  liveReply: { active: boolean; text: string; thinking: string };
  activeTools: Map<string, ActiveTool>;
  activeTurnMessageIds: string[];
  queuedMessages: QueuedMessage[];
  lastAnswerInTurn?: { readonly entryId: string; readonly text: string } | undefined;
  retryCounts: Map<string, number>;
  readonly runningWrites: Set<Promise<void>>;
  unresolvedStop?: readonly string[] | undefined;
  stoppedTurn?: readonly DshStoredMessage[] | undefined;
  hitStepLimit: boolean;
  compacting: boolean;
  readonly failedSettlements: Set<string>;
  admitChain?: Promise<void> | undefined;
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
  closing?: Promise<void>;
}

export function createLiveSession(meta: DshStoredSession, dshHandle?: AgentHandle): LiveSession {
  return {
    meta,
    ...(dshHandle !== undefined ? { dshAgent: dshHandle.agent, dshHandle } : {}),
    watchers: new Set(),
    waiters: new Map(),
    eventSeq: 0,
    bufferedEvents: [],
    storageErrored: false,
    toolNamesByCallId: new Map(),
    costBySeq: new Map(),
    pendingCosts: [],
    liveReply: { active: false, text: "", thinking: "" },
    activeTools: new Map(),
    activeTurnMessageIds: [],
    queuedMessages: [],
    retryCounts: new Map(),
    runningWrites: new Set(),
    hitStepLimit: false,
    compacting: false,
    failedSettlements: new Set(),
  };
}

export function requireOpen(state: DshRuntimeState) {
  if (state.closing) throw agentError("unavailable", "The agent is closing");
}

export async function withAdmission<T>(state: DshRuntimeState, live: LiveSession, work: () => Promise<T>): Promise<T> {
  requireOpen(state);
  const previous = live.admitChain;
  const gate = Promise.withResolvers<void>();
  live.admitChain = gate.promise;
  await previous;
  try {
    if (live.meta.deleted) throw agentError("not_found", `session "${live.meta.id}" not found`);
    return await work();
  } finally {
    if (live.admitChain === gate.promise) live.admitChain = undefined;
    gate.resolve();
  }
}

export function emitNow(live: LiveSession, event: SessionEvent): void {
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

export function publishTerminal(state: DshRuntimeState, live: LiveSession, rows: readonly DshStoredMessage[]): void {
  for (const row of rows) {
    state.allMessages.get(row.sessionId)?.set(row.id, row);
    const message = toPublicMessage(row);
    broadcast(live, { type: "done", message });
    notifyMessageSettled(live, message);
  }
}

const storageFailures = channel("fastagent.dsh.storage.error");

async function readLedger(store: DshEventStoreBackend, sessionId: string, ids: readonly string[]) {
  const read = store.getMessage?.bind(store);
  if (!read) throw agentError("unconfirmed", "Storage cannot verify message outcomes", { sessionId });
  try {
    return await Promise.all(
      ids.map(async (id) => {
        const row = await read(sessionId, id);
        if (row?.sessionId !== sessionId || row.id !== id) throw new Error("Missing or mismatched message receipt");
        return row;
      }),
    );
  } catch (error) {
    storageFailures.publish({ sessionId, error });
    throw agentError("unconfirmed", "Could not verify the original message receipts", { sessionId });
  }
}

async function readStop(store: DshEventStoreBackend, sessionId: string, ids: readonly string[]) {
  const saved = await readLedger(store, sessionId, ids);
  if (saved.every((row) => row.status === "canceled")) return saved;
  if (saved.every((row) => !hasEnded(row))) return undefined;
  throw agentError("unconfirmed", "Inconsistent stop receipts", { sessionId });
}

export function confirmStop(state: DshRuntimeState, live: LiveSession, rows: readonly DshStoredMessage[]) {
  live.unresolvedStop = undefined;
  live.queuedMessages = [];
  live.storageErrored = false;
  const running = live.stoppedTurn ? 0 : live.activeTurnMessageIds.length;
  if (running > 0) live.stoppedTurn = rows.slice(0, running);
  publishTerminal(state, live, rows.slice(running));
}

function confirmSettlements(state: DshRuntimeState, live: LiveSession, saved: readonly DshStoredMessage[]) {
  const ended = saved.filter(hasEnded);
  for (const row of ended) live.failedSettlements.delete(row.id);
  publishTerminal(state, live, ended);
  const missing = saved.find((row) => !hasEnded(row));
  if (missing)
    throw agentError("unconfirmed", "Could not verify earlier message settlement", {
      sessionId: live.meta.id,
      messageId: missing.id,
    });
}

export async function verifySettlements(state: DshRuntimeState, live: LiveSession) {
  if (!live.failedSettlements.size) return;
  confirmSettlements(state, live, await readLedger(state.store, live.meta.id, [...live.failedSettlements]));
}

export function checkReceipt(state: DshRuntimeState, live: LiveSession, id: string) {
  if (!live.unresolvedStop?.includes(id) && !live.failedSettlements.has(id)) return undefined;
  // A detached reader releases its queue slot. A late store reply must not publish stale state.
  const detached = Promise.withResolvers<void>();
  let left = false;
  const checked = withAdmission(state, live, async () => {
    if (left) return;
    if (live.failedSettlements.has(id)) {
      const saved = await Promise.race([readLedger(state.store, live.meta.id, [id]), detached.promise]);
      if (saved && !left) confirmSettlements(state, live, saved);
    } else if (live.unresolvedStop?.includes(id)) {
      const saved = await Promise.race([readStop(state.store, live.meta.id, live.unresolvedStop), detached.promise]);
      if (saved && !left) confirmStop(state, live, saved);
    }
  });
  return {
    checked,
    leave() {
      left = true;
      detached.resolve();
    },
  };
}

// Check capability before signaling the native driver. A failed write may have lost only its reply.
export function prepareStopWrite(store: DshEventStoreBackend, sessionId: string, rows: readonly DshStoredMessage[]) {
  const batch = store.putMessages?.bind(store);
  const single = store.putMessage?.bind(store);
  const [only] = rows;
  const write = batch ? () => batch(rows) : single && only && rows.length === 1 ? () => single(only) : undefined;
  if (!write) throw agentError("unavailable", "DSH storage cannot commit the session stop atomically");

  return async () => {
    try {
      await write();
    } catch (error) {
      storageFailures.publish({ sessionId, error });
      const saved = await readStop(
        store,
        sessionId,
        rows.map(({ id }) => id),
      );
      if (!saved) throw error;
    }
  };
}

export function failSessionWatchersAndWaiters(
  liveSessions: ReadonlyMap<string, LiveSession>,
  sessionId: string | undefined,
  error: unknown,
): void {
  storageFailures.publish({ sessionId, error });
  const message = "Could not confirm session storage. Check the original messages before taking further action.";
  const errData: AgentErrorData = { code: "unavailable", message, retryable: true };
  const targets = sessionId !== undefined ? [liveSessions.get(sessionId)].filter(Boolean) : [...liveSessions.values()];
  for (const live of targets as LiveSession[]) {
    live.storageErrored = true;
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

export async function persistMessage(state: DshRuntimeState, stored: DshStoredMessage): Promise<void> {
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

export function hasSessionWork(live: LiveSession): boolean {
  return (
    live.unresolvedStop !== undefined ||
    live.failedSettlements.size > 0 ||
    live.dshAgent?.status === "running" ||
    live.activeTurnMessageIds.length > 0 ||
    live.queuedMessages.length > 0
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
    status: hasSessionWork(live) ? "running" : "idle",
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
