/**
 * Harness-neutral serving-layer interrupt coordinator (`awaiting_approval` / `input_required`).
 * Delegates pure state transitions to `./state-machine.ts`, resolved tool replay to `./tool-replay.ts`,
 * storage & transforms to `./store.ts`, tool staging to `./tool-wrapper.ts`, and read/SSE projections to
 * `./projection.ts`, owning only per-session lock serialization, persistence, waiters, and `Agent` delegation.
 */
import { randomUUID } from "node:crypto";
import {
  type Agent,
  AgentError,
  type ApprovalPolicyRef,
  IdempotencyKey,
  InterruptId,
  type Json,
  type Message,
  MessageId,
  MessageKey,
  ResolveInterruptRequest,
  SendRequest,
  type SessionEvent,
  SessionId,
  Wait,
  type WaitOptions,
  agentError,
  decodeRequest,
  errorData,
  hasEnded,
  isAwaitingAction,
} from "@fastagent-sh/client/agent-api";
import { messageStream } from "@fastagent-sh/client/stream";
import { type WorkTracker, createWorkTracker } from "../busy.ts";
import type { EventChannelWatcher } from "../harness.ts";
import type { Unfinished } from "../harnesses/assembly.ts";
import type { PortableTool } from "../harnesses/tool.ts";
import { log } from "../log.ts";
import { type ProjectionRuntimeView, createProjectedSessionEvents, readProjectedEntries } from "./projection.ts";
import {
  applyOutcomeRewrites,
  forkSessionInterruptState,
  interruptedRecoveryOutcomes,
  lookupInterruptForResolution,
  transitionCancelSession,
  transitionEnqueueSend,
  transitionResolveInterrupt,
  transitionSupersedeInterrupt,
  transitionToParked,
  transitionToReparked,
  transitionToSettled,
  transitionToTerminated,
} from "./state-machine.ts";
import {
  type ApprovalPendingInterrupt,
  type InterruptStore,
  type RewrittenToolResult,
  type SessionInterruptState,
  type StagedApprovalInterruptItem,
  type StoredApprovalInterruptItem,
  type StoredInterruptMessage,
  emptySessionState,
  formatContinuationPrompt,
  hashNormalizedArgs,
  isApprovalItem,
  normalizeApprovalDecision,
  overlaySession,
  rewriteModelInterruptMessages,
  toPublicInterruptMessage,
} from "./store.ts";
import { replayResolvedTools } from "./tool-replay.ts";
import {
  type ActiveAttempt,
  type PendingStreamToolEntry,
  makeParkReady,
  wrapToolForInterrupts,
} from "./tool-wrapper.ts";

interface MessageWaiter {
  resolve(message: Message): void;
  reject(error: unknown): void;
}

export interface ApprovalVerificationContext {
  readonly sessionId: SessionId;
  readonly messageId: MessageId;
  readonly interrupt: ApprovalPendingInterrupt;
  readonly responder?: string;
  readonly normalizedArgs: Json;
  readonly policy?: ApprovalPolicyRef;
}

export type ApprovalVerificationResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: string;
      /**
       * How to handle failed responder authority:
       * - `"supersede"` (default): mark the parked interrupt superseded and raise a fresh `awaiting_approval` interrupt.
       * - `"reject"`: reject `messages.resolve` with `unauthorized` without consuming the parked interrupt.
       */
      readonly mode?: "supersede" | "reject";
    };

/** Host-provided responder authority verifier executed before waking a parked `awaiting_approval` tool call. */
export type VerifyApprovalHook = (
  ctx: ApprovalVerificationContext,
) => ApprovalVerificationResult | Promise<ApprovalVerificationResult>;

export interface InterruptRuntimeHandle {
  wrapTools(tools: readonly PortableTool[]): PortableTool[];
  wrapModels<T extends object>(models: T): T;
  wrapAgent<T extends Agent & { busy(): boolean; close(): Promise<void> }>(inner: T): T;
}

export async function createInterruptCoordinator(options: {
  readonly store: InterruptStore;
  readonly work?: WorkTracker;
  readonly unfinished?: Unfinished;
  readonly verifyApproval?: VerifyApprovalHook;
  /** Returns `true` once the single-writer storage lease is lost or shutdown has started; blocks zombie writes. */
  readonly isFenced?: () => boolean;
}): Promise<InterruptRuntimeHandle> {
  const { store } = options;
  const work = options.work ?? createWorkTracker();
  const MAX_RETAINED_SETTLED_ATTEMPTS = 64;
  const states = new Map<string, SessionInterruptState>();
  const toolsByName = new Map<string, PortableTool>();
  const activeAttempts = new Map<string, ActiveAttempt>();
  const attemptsByInnerId = new Map<string, ActiveAttempt>();
  const sessionLocks = new Map<string, Promise<void>>();
  const extraWatchers = new Map<string, Set<EventChannelWatcher<SessionEvent>>>();
  const waiters = new Map<string, Set<MessageWaiter>>();
  const activeCancelControllers = new Map<string, AbortController>();
  let innerAgent: (Agent & { busy(): boolean; close(): Promise<void> }) | undefined;
  let closed = false;

  const isWriteFenced = (): boolean => closed || options.isFenced?.() === true;

  const pruneSettledAttempts = (): void => {
    let settledCount = 0;
    for (const attempt of attemptsByInnerId.values()) {
      if (attempt.settled === true) settledCount += 1;
    }
    if (settledCount <= MAX_RETAINED_SETTLED_ATTEMPTS) return;
    let toDrop = settledCount - MAX_RETAINED_SETTLED_ATTEMPTS;
    for (const [id, attempt] of attemptsByInnerId) {
      if (toDrop <= 0) break;
      if (attempt.settled === true) {
        attemptsByInnerId.delete(id);
        toDrop -= 1;
      }
    }
  };

  const trackAttemptByInnerId = (innerId: string, attempt: ActiveAttempt): void => {
    attemptsByInnerId.delete(innerId);
    attemptsByInnerId.set(innerId, attempt);
    pruneSettledAttempts();
  };

  const settleAttempt = (attempt: ActiveAttempt, events: readonly SessionEvent[] | undefined): void => {
    if (attempt.settled === true) return;
    attempt.settled = true;
    attempt.parkReady.resolve(events);
    pruneSettledAttempts();
  };

  const clearSessionAttempts = (sessionId: string): void => {
    const active = activeAttempts.get(sessionId);
    if (active !== undefined) {
      activeAttempts.delete(sessionId);
      settleAttempt(active, undefined);
    }
    for (const [innerId, attempt] of attemptsByInnerId) {
      if (attempt.sessionId === sessionId) {
        settleAttempt(attempt, undefined);
        attemptsByInnerId.delete(innerId);
      }
    }
  };

  const rejectMessageWaiters = (messageId: string, error: unknown): void => {
    const set = waiters.get(messageId);
    if (set === undefined) return;
    for (const waiter of [...set]) waiter.reject(error);
    set.clear();
    waiters.delete(messageId);
  };

  for (const loaded of await store.list()) {
    states.set(loaded.sessionId, loaded);
  }

  if (options.unfinished === "refuse") {
    const unfinishedSessions = [...states.values()].filter(
      (s) => s.activeMessageId !== undefined || s.queued.length > 0,
    );
    if (unfinishedSessions.length > 0) {
      const list = unfinishedSessions.map((s) => s.sessionId).join(", ");
      throw new Error(
        `the storage holds ${unfinishedSessions.length} session(s) with parked or queued interrupt work (sessions: ${list}), which this process would not finish: serve the agent until they end, then try again`,
      );
    }
  }

  const withSessionLock = async <T>(sessionId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = sessionLocks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(
      () => current,
      () => current,
    );
    sessionLocks.set(sessionId, chained);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (sessionLocks.get(sessionId) === chained) sessionLocks.delete(sessionId);
    }
  };

  const emitExtra = (sessionId: string, event: SessionEvent): void => {
    const set = extraWatchers.get(sessionId);
    if (set === undefined) return;
    for (const watcher of [...set]) watcher.push(event);
  };

  const notifyWaiters = (message: Message): void => {
    if (!hasEnded(message) && !isAwaitingAction(message)) return;
    const set = waiters.get(message.id);
    if (set === undefined) return;
    for (const waiter of [...set]) waiter.resolve(message);
  };

  const rejectSessionWaiters = (sessionId: string, error: unknown): void => {
    const state = states.get(sessionId);
    if (state === undefined) return;
    for (const msgId of Object.keys(state.messages)) {
      const set = waiters.get(msgId);
      if (set !== undefined) {
        for (const waiter of [...set]) waiter.reject(error);
        set.clear();
        waiters.delete(msgId);
      }
    }
  };

  const saveState = async (next: SessionInterruptState): Promise<void> => {
    if (isWriteFenced()) {
      throw agentError("unavailable", "Instance storage lease is no longer held");
    }
    await store.put(next);
    states.set(next.sessionId, next);
  };

  const requireInner = (): Agent & { busy(): boolean; close(): Promise<void> } => {
    if (innerAgent === undefined) throw new Error("Interrupt coordinator agent not initialized");
    return innerAgent;
  };

  const collectToolResultEntriesByCallId = async (
    sessionId: string,
    afterEntryId: string | undefined,
    callIds: ReadonlySet<string>,
  ): Promise<Map<string, string>> => {
    const page = await requireInner().sessions.entries(sessionId, {
      ...(afterEntryId === undefined ? {} : { after: afterEntryId }),
      limit: 100,
    });
    const byCallId = new Map<string, string>();
    for (const entry of page.data) {
      if (entry.kind !== "tool_result") continue;
      const callId = (entry.data as { toolCallId?: unknown } | null)?.toolCallId;
      if (typeof callId === "string" && callIds.has(callId)) {
        byCallId.set(callId, entry.id);
      }
    }
    return byCallId;
  };

  const buildPendingToolEntries = (
    items: StoredInterruptMessage["items"],
    outcomes: readonly RewrittenToolResult[],
  ): PendingStreamToolEntry[] =>
    outcomes.map((outcome, idx) => {
      const placeholderId = idx < outcomes.length - 1 ? items[idx]?.placeholderEntryId : undefined;
      return { ...(placeholderId === undefined ? {} : { placeholderId }), outcome };
    });

  const monitorInnerRun = async (params: {
    readonly sessionId: SessionId;
    readonly outerMessage: StoredInterruptMessage;
    readonly innerMessageId: MessageId;
    readonly attempt: ActiveAttempt;
    readonly outcomesToProject?: readonly RewrittenToolResult[];
  }): Promise<void> => {
    const doneRunWork = work.begin();
    try {
      const { sessionId, outerMessage, innerMessageId, attempt, outcomesToProject } = params;
      attempt.innerMessageId = innerMessageId;
      trackAttemptByInnerId(innerMessageId, attempt);
      const agent = requireInner();
      let settledInner: Message;
      try {
        for (;;) {
          settledInner = await agent.messages.get({ sessionId, messageId: innerMessageId }, { wait: 60 });
          if (hasEnded(settledInner) || closed) break;
        }
        if (!hasEnded(settledInner)) {
          settleAttempt(attempt, undefined);
          return;
        }
      } catch (error) {
        if (activeAttempts.get(sessionId) === attempt) activeAttempts.delete(sessionId);
        settleAttempt(attempt, undefined);
        if (!closed) {
          log.warn(`[fastagent] interrupt monitor failed for session ${sessionId}: ${String(error)}`);
          rejectMessageWaiters(outerMessage.id, error);
        }
        return;
      }

      try {
        await withSessionLock(sessionId, async () => {
          const currentState = states.get(sessionId) ?? emptySessionState(sessionId);
          const existingOuter = currentState.messages[outerMessage.id] ?? outerMessage;
          const { hiddenEntryIds, rewrittenEntries } = applyOutcomeRewrites(
            currentState.hiddenEntryIds,
            currentState.rewrittenEntries,
            existingOuter.items,
            outcomesToProject ?? [],
            settledInner.entryId,
          );
          const entryId = existingOuter.entryId ?? settledInner.entryId;

          if (attempt.staged.length > 0 && settledInner.status !== "canceled") {
            const placeholdersByCall = await collectToolResultEntriesByCallId(
              sessionId,
              settledInner.entryId,
              attempt.stagedToolCallIds,
            );
            const { nextState, parkedMsg, items } = transitionToParked({
              currentState,
              existingOuter,
              sessionId,
              entryId,
              staged: attempt.staged,
              placeholdersByCall,
              hiddenEntryIds,
              rewrittenEntries,
              now: Date.now(),
            });
            const rawSessionBeforeSave = await agent.sessions.get(sessionId);
            await saveState(nextState);
            const snap = overlaySession(rawSessionBeforeSave, nextState);
            if (activeAttempts.get(sessionId) === attempt) activeAttempts.delete(sessionId);
            settleAttempt(attempt, [
              ...items.map((item): SessionEvent => ({ type: "interrupt_requested", interrupt: item.interrupt })),
              { type: "state", session: snap },
            ]);
            notifyWaiters(toPublicInterruptMessage(parkedMsg));
            return;
          }

          if (activeAttempts.get(sessionId) === attempt) activeAttempts.delete(sessionId);
          if (states.has(sessionId) || outcomesToProject !== undefined) {
            const { nextState, finalMsg } = transitionToSettled({
              currentState,
              existingOuter,
              sessionId,
              entryId,
              settledInner,
              hiddenEntryIds,
              rewrittenEntries,
              now: Date.now(),
            });
            await saveState(nextState);
            const pub = toPublicInterruptMessage(finalMsg);
            if (outcomesToProject !== undefined) {
              const snap = overlaySession(await agent.sessions.get(sessionId), states.get(sessionId));
              settleAttempt(attempt, [
                { type: "done", message: pub },
                { type: "state", session: snap },
              ]);
            } else {
              settleAttempt(attempt, undefined);
            }
            notifyWaiters(pub);
            await drainQueuedMessagesLocked(sessionId);
          } else {
            settleAttempt(attempt, undefined);
            notifyWaiters(settledInner);
          }
        });
      } catch (error) {
        if (activeAttempts.get(sessionId) === attempt) activeAttempts.delete(sessionId);
        settleAttempt(attempt, undefined);
        if (!closed) {
          log.warn(`[fastagent] interrupt monitor state commit failed for session ${sessionId}: ${String(error)}`);
          rejectMessageWaiters(outerMessage.id, error);
        }
      }
    } finally {
      doneRunWork();
    }
  };

  // Bound verification without long-polling the inner message before checking for an interrupt.
  const readReceipt = async (key: MessageKey, options?: WaitOptions): Promise<Message> => {
    const { signal, wait } = options ?? {};
    signal?.throwIfAborted();
    const inner = requireInner();
    if (!wait) return inner.messages.get(key, signal ? { signal } : undefined);
    const deadline = new AbortController();
    const timer = setTimeout(() => {
      deadline.abort(
        agentError("unconfirmed", "The message receipt could not be verified in time", { sessionId: key.sessionId }),
      );
    }, wait * 1000);
    try {
      return await inner.messages.get(key, {
        signal: signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  };

  const dispatchAdmittedSendLocked = async (
    request: SendRequest,
    options?: WaitOptions,
  ): Promise<{ message: Message; replayed: boolean }> => {
    const agent = requireInner();
    const sessionId = SessionId.make(request.sessionId);
    const existingState = states.get(sessionId);
    if (request.idempotencyKey !== undefined && existingState !== undefined) {
      const prior = Object.values(existingState.messages).find((m) => m.idempotencyKey === request.idempotencyKey);
      if (prior !== undefined) return { message: toPublicInterruptMessage(prior), replayed: true };
      const queuedPrior = existingState.queued.find((q) => q.request.idempotencyKey === request.idempotencyKey);
      if (queuedPrior !== undefined) {
        return {
          message: {
            id: queuedPrior.id,
            sessionId,
            idempotencyKey: IdempotencyKey.make(request.idempotencyKey),
            ...(request.metadata === undefined ? {} : { metadata: request.metadata }),
            status: "queued",
          },
          replayed: true,
        };
      }
    }

    if (request.idempotencyKey !== undefined) {
      const innerExisting = await readReceipt({ sessionId, idempotencyKey: request.idempotencyKey }, options).catch(
        (err: unknown) => {
          options?.signal?.throwIfAborted();
          if ((err as { code?: unknown } | null)?.code === "not_found") return undefined;
          throw err;
        },
      );
      if (innerExisting !== undefined) return { message: innerExisting, replayed: true };
    }

    if (existingState?.activeMessageId !== undefined) {
      const { nextState, queuedMsg } = transitionEnqueueSend({
        existingState,
        sessionId,
        request,
        queuedId: MessageId.make(`msg_${randomUUID()}`),
        now: Date.now(),
      });
      await saveState(nextState);
      emitExtra(sessionId, { type: "state", session: overlaySession(await agent.sessions.get(sessionId), nextState) });
      return { message: toPublicInterruptMessage(queuedMsg), replayed: false };
    }

    const attempt: ActiveAttempt = { sessionId, staged: [], stagedToolCallIds: new Set(), parkReady: makeParkReady() };
    activeAttempts.set(sessionId, attempt);
    const doneAdmitWork = work.begin();
    try {
      const admitted = await agent.messages.send(request);
      attempt.outerMessageId = admitted.id;
      attempt.innerMessageId = admitted.id;
      if (hasEnded(admitted)) {
        if (activeAttempts.get(sessionId) === attempt) activeAttempts.delete(sessionId);
        settleAttempt(attempt, undefined);
        return { message: admitted, replayed: false };
      }
      trackAttemptByInnerId(admitted.id, attempt);
      const now = Date.now();
      const outerMsg: StoredInterruptMessage = {
        id: admitted.id,
        sessionId,
        ...(admitted.idempotencyKey === undefined ? {} : { idempotencyKey: admitted.idempotencyKey }),
        ...(admitted.metadata === undefined ? {} : { metadata: admitted.metadata }),
        ...(admitted.entryId === undefined ? {} : { entryId: admitted.entryId }),
        phase: "resuming",
        status: "running",
        items: [],
        activeInnerMessageId: admitted.id,
        createdAt: now,
        updatedAt: now,
      };
      void monitorInnerRun({ sessionId, outerMessage: outerMsg, innerMessageId: admitted.id, attempt });
      return { message: admitted, replayed: false };
    } catch (error) {
      if (activeAttempts.get(sessionId) === attempt) activeAttempts.delete(sessionId);
      settleAttempt(attempt, undefined);
      throw error;
    } finally {
      doneAdmitWork();
    }
  };

  const drainQueuedMessagesLocked = async (sessionId: SessionId): Promise<void> => {
    const state = states.get(sessionId);
    if (state === undefined || state.activeMessageId !== undefined || state.queued.length === 0) return;
    const [next, ...rest] = state.queued;
    if (next === undefined) return;
    const attempt: ActiveAttempt = {
      sessionId,
      outerMessageId: next.id,
      staged: [],
      stagedToolCallIds: new Set(),
      parkReady: makeParkReady(),
    };
    activeAttempts.set(sessionId, attempt);
    try {
      const innerAdmitted = await requireInner().messages.send({
        sessionId,
        content: next.request.content,
        ...(next.request.metadata === undefined ? {} : { metadata: next.request.metadata }),
      });
      const existingOuter = state.messages[next.id];
      const runningOuter: StoredInterruptMessage = {
        id: next.id,
        sessionId,
        ...(next.request.idempotencyKey === undefined
          ? {}
          : { idempotencyKey: IdempotencyKey.make(next.request.idempotencyKey) }),
        ...(next.request.metadata === undefined ? {} : { metadata: next.request.metadata }),
        ...(innerAdmitted.entryId === undefined ? {} : { entryId: innerAdmitted.entryId }),
        phase: "resuming",
        status: "running",
        items: [],
        activeInnerMessageId: innerAdmitted.id,
        createdAt: existingOuter?.createdAt ?? next.createdAt,
        updatedAt: Date.now(),
      };
      await saveState({
        ...state,
        messages: { ...state.messages, [next.id]: runningOuter },
        activeMessageId: next.id,
        queued: rest,
      });
      void monitorInnerRun({ sessionId, outerMessage: runningOuter, innerMessageId: innerAdmitted.id, attempt });
    } catch (error) {
      if (activeAttempts.get(sessionId) === attempt) activeAttempts.delete(sessionId);
      settleAttempt(attempt, undefined);
      log.warn(`[fastagent] failed draining queued message ${next.id} on session ${sessionId}: ${String(error)}`);
    }
  };

  const executeResolvedRound = async (sessionId: SessionId, messageId: MessageId): Promise<void> => {
    const doneWork = work.begin();
    const cancelCtrl = new AbortController();
    activeCancelControllers.set(sessionId, cancelCtrl);
    let roundAttempt: ActiveAttempt | undefined;
    try {
      const outer = states.get(sessionId)?.messages[messageId];
      if (outer === undefined || outer.phase !== "resuming") return;

      const replay = await replayResolvedTools({
        sessionId,
        items: outer.items,
        toolsByName,
        signal: cancelCtrl.signal,
        isClosed: () => closed,
        onProgress: (progress) => emitExtra(sessionId, { type: "tool_progress", ...progress }),
      });

      if (replay.kind === "aborted") return;

      if (replay.kind === "reparked") {
        await withSessionLock(sessionId, async () => {
          const cur = states.get(sessionId);
          if (cur === undefined) return;
          const transitioned = transitionToReparked({
            currentState: cur,
            messageId,
            sessionId,
            parkedItem: replay.parkedItem,
            now: Date.now(),
          });
          if (transitioned === undefined) return;
          const rawSnap = await requireInner().sessions.get(sessionId);
          await saveState(transitioned.nextState);
          emitExtra(sessionId, { type: "interrupt_requested", interrupt: transitioned.interrupt });
          emitExtra(sessionId, { type: "state", session: overlaySession(rawSnap, transitioned.nextState) });
          notifyWaiters(toPublicInterruptMessage(transitioned.reParked));
        });
        return;
      }

      if (replay.shouldTerminateImmediately) {
        await withSessionLock(sessionId, async () => {
          const cur = states.get(sessionId);
          if (cur === undefined) return;
          const terminated = transitionToTerminated({ currentState: cur, messageId, now: Date.now() });
          if (terminated === undefined) return;
          const rawSnap = await requireInner().sessions.get(sessionId);
          await saveState(terminated.nextState);
          const pub = toPublicInterruptMessage(terminated.completedMsg);
          emitExtra(sessionId, { type: "done", message: pub });
          emitExtra(sessionId, { type: "state", session: overlaySession(rawSnap, terminated.nextState) });
          notifyWaiters(pub);
          await drainQueuedMessagesLocked(sessionId);
        });
        return;
      }

      const nonce = randomUUID();
      await withSessionLock(sessionId, async () => {
        const cur = states.get(sessionId);
        if (cur === undefined) return;
        await saveState({ ...cur, continuationNonces: [...(cur.continuationNonces ?? []), nonce] });
      });
      const attempt: ActiveAttempt = {
        sessionId,
        outerMessageId: messageId,
        continuationNonce: nonce,
        pendingToolEntries: buildPendingToolEntries(outer.items, replay.outcomes),
        staged: [],
        stagedToolCallIds: new Set(),
        parkReady: makeParkReady(),
      };
      roundAttempt = attempt;
      activeAttempts.set(sessionId, attempt);
      const continuationAdmitted = await requireInner().messages.send({
        sessionId,
        content: formatContinuationPrompt(nonce, replay.outcomes),
      });
      attempt.innerMessageId = continuationAdmitted.id;
      trackAttemptByInnerId(continuationAdmitted.id, attempt);
      await withSessionLock(sessionId, async () => {
        const cur = states.get(sessionId);
        const curMsg = cur?.messages[messageId];
        if (cur === undefined || curMsg === undefined) return;
        const { hiddenEntryIds, rewrittenEntries } = applyOutcomeRewrites(
          cur.hiddenEntryIds,
          cur.rewrittenEntries,
          outer.items,
          replay.outcomes,
          continuationAdmitted.entryId,
        );
        await saveState({
          ...cur,
          messages: {
            ...cur.messages,
            [messageId]: { ...curMsg, activeInnerMessageId: continuationAdmitted.id, updatedAt: Date.now() },
          },
          hiddenEntryIds,
          rewrittenEntries,
        });
      });
      await monitorInnerRun({
        sessionId,
        outerMessage: outer,
        innerMessageId: continuationAdmitted.id,
        attempt,
        outcomesToProject: replay.outcomes,
      });
    } catch (error) {
      if (roundAttempt !== undefined) {
        if (activeAttempts.get(sessionId) === roundAttempt) activeAttempts.delete(sessionId);
        settleAttempt(roundAttempt, undefined);
      }
      if (!closed) {
        log.warn(`[fastagent] interrupt resume failed for session ${sessionId} (${messageId}): ${String(error)}`);
        const failure =
          error instanceof AgentError
            ? error
            : agentError("internal", error instanceof Error ? error.message : String(error));
        if (!isWriteFenced()) {
          try {
            await withSessionLock(sessionId, async () => {
              const cur = states.get(sessionId);
              const curMsg = cur?.messages[messageId];
              if (cur === undefined || curMsg === undefined || curMsg.phase === "settled") return;
              const settledFailure: Message = {
                id: messageId,
                sessionId,
                status: "failed",
                error: errorData(failure),
              };
              const { nextState, finalMsg } = transitionToSettled({
                currentState: cur,
                existingOuter: curMsg,
                sessionId,
                entryId: curMsg.entryId,
                settledInner: settledFailure,
                hiddenEntryIds: cur.hiddenEntryIds,
                rewrittenEntries: cur.rewrittenEntries,
                now: Date.now(),
              });
              await saveState(nextState);
              const pub = toPublicInterruptMessage(finalMsg);
              emitExtra(sessionId, { type: "done", message: pub });
              const rawSnap = await requireInner()
                .sessions.get(sessionId)
                .catch(() => undefined);
              if (rawSnap !== undefined) {
                emitExtra(sessionId, { type: "state", session: overlaySession(rawSnap, nextState) });
              }
              notifyWaiters(pub);
              await drainQueuedMessagesLocked(sessionId);
            });
            return;
          } catch (saveErr) {
            log.warn(
              `[fastagent] persisting interrupt resume failure failed for session ${sessionId}: ${String(saveErr)}`,
            );
          }
        }
        rejectMessageWaiters(messageId, failure);
      }
    } finally {
      if (activeCancelControllers.get(sessionId) === cancelCtrl) activeCancelControllers.delete(sessionId);
      doneWork();
    }
  };

  const getOuterMessage = async (sessionId: SessionId, messageId: MessageId): Promise<Message> => {
    const stored = states.get(sessionId)?.messages[messageId];
    return stored !== undefined
      ? toPublicInterruptMessage(stored)
      : requireInner().messages.get({ sessionId, messageId });
  };

  const waitForOuterMessage = async (
    key: { readonly sessionId: SessionId; readonly messageId?: MessageId; readonly idempotencyKey?: IdempotencyKey },
    waitOptions?: WaitOptions,
  ): Promise<Message> => {
    const waitSeconds = waitOptions?.wait === undefined ? undefined : decodeRequest(Wait, waitOptions.wait, "wait");
    const signal = waitOptions?.signal;
    if (signal?.aborted) throw signal.reason;

    const resolveCurrent = async (options?: WaitOptions): Promise<Message> => {
      const state = states.get(key.sessionId);
      if (state !== undefined) {
        if (key.messageId !== undefined && state.messages[key.messageId] !== undefined) {
          return toPublicInterruptMessage(state.messages[key.messageId] as StoredInterruptMessage);
        }
        if (key.idempotencyKey !== undefined) {
          const byKey = Object.values(state.messages).find((m) => m.idempotencyKey === key.idempotencyKey);
          if (byKey !== undefined) return toPublicInterruptMessage(byKey);
        }
      }
      const ref =
        key.messageId !== undefined
          ? { sessionId: key.sessionId, messageId: key.messageId }
          : { sessionId: key.sessionId, idempotencyKey: key.idempotencyKey as IdempotencyKey };
      return readReceipt(ref, options);
    };

    const started = performance.now();
    const initial = await resolveCurrent(waitOptions);
    if (signal?.aborted) throw signal.reason;
    if (hasEnded(initial) || isAwaitingAction(initial) || waitSeconds === undefined || waitSeconds <= 0) {
      return initial;
    }
    const remaining = Math.max(0, waitSeconds * 1000 - (performance.now() - started));
    if (remaining === 0) return initial;

    return new Promise<Message>((resolve, reject) => {
      let waiterSet = waiters.get(initial.id);
      if (waiterSet === undefined) {
        waiterSet = new Set();
        waiters.set(initial.id, waiterSet);
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        waiterSet?.delete(waiter);
      };
      const waiter: MessageWaiter = {
        resolve: (msg) => {
          cleanup();
          resolve(msg);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      };
      const onAbort = () => {
        cleanup();
        reject(signal?.reason);
      };
      if (Number.isFinite(waitSeconds)) {
        timer = setTimeout(() => {
          cleanup();
          void resolveCurrent().then(resolve, reject);
        }, remaining);
      }
      waiterSet.add(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });

      if (states.get(key.sessionId)?.messages[initial.id] === undefined) {
        void requireInner()
          .messages.get(
            { sessionId: key.sessionId, messageId: initial.id },
            { wait: remaining / 1000, ...(signal ? { signal } : {}) },
          )
          .then((innerMsg) => {
            const doneAttempt = attemptsByInnerId.get(initial.id) ?? activeAttempts.get(key.sessionId);
            if (doneAttempt !== undefined && doneAttempt.staged.length > 0) {
              return doneAttempt.parkReady.promise.then(() => resolveCurrent()).then(waiter.resolve, waiter.reject);
            }
            const afterState = states.get(key.sessionId)?.messages[initial.id];
            waiter.resolve(afterState !== undefined ? toPublicInterruptMessage(afterState) : innerMsg);
          })
          .catch((err) => {
            if (signal?.aborted) waiter.reject(signal.reason);
            else waiter.reject(err);
          });
      }
    });
  };

  const collectValidContinuationNonces = (): ReadonlySet<string> => {
    const nonces = new Set<string>();
    for (const state of states.values()) {
      for (const nonce of state.continuationNonces ?? []) nonces.add(nonce);
    }
    for (const attempt of activeAttempts.values()) {
      if (attempt.continuationNonce !== undefined) nonces.add(attempt.continuationNonce);
    }
    return nonces;
  };

  return {
    wrapTools(tools) {
      return tools.map((tool) => wrapToolForInterrupts(tool, toolsByName, activeAttempts));
    },

    wrapModels<T extends object>(models: T): T {
      return new Proxy(models, {
        get(target, prop, receiver) {
          if (prop === "stream" || prop === "streamSimple") {
            const method = Reflect.get(target, prop, target);
            if (typeof method !== "function") return method;
            return (
              model: unknown,
              context: { readonly messages: readonly { readonly role: string }[]; readonly [key: string]: unknown },
              ...rest: unknown[]
            ) => {
              const validNonces = collectValidContinuationNonces();
              const nextContext =
                validNonces.size > 0 && Array.isArray(context?.messages)
                  ? { ...context, messages: rewriteModelInterruptMessages(context.messages, validNonces) }
                  : context;
              return (method as (...args: unknown[]) => unknown).call(target, model, nextContext, ...rest);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },

    wrapAgent<T extends Agent & { busy(): boolean; close(): Promise<void> }>(inner: T): T {
      innerAgent = inner;

      for (const state of options.unfinished === "hold" ? [] : states.values()) {
        if (state.activeMessageId === undefined) continue;
        const active = state.messages[state.activeMessageId];
        if (active === undefined || active.phase !== "resuming") continue;
        if (active.activeInnerMessageId !== undefined) {
          const attempt: ActiveAttempt = {
            sessionId: state.sessionId,
            outerMessageId: active.id,
            innerMessageId: active.activeInnerMessageId,
            staged: [],
            stagedToolCallIds: new Set(),
            parkReady: makeParkReady(),
          };
          activeAttempts.set(state.sessionId, attempt);
          trackAttemptByInnerId(active.activeInnerMessageId, attempt);
          void monitorInnerRun({
            sessionId: state.sessionId,
            outerMessage: active,
            innerMessageId: active.activeInnerMessageId,
            attempt,
          });
        } else {
          const allReplaySafe = active.items.every(
            (item) => item.state.status === "denied" || toolsByName.get(item.interrupt.toolName)?.replay === "safe",
          );
          if (allReplaySafe) {
            void executeResolvedRound(state.sessionId, active.id);
          } else {
            void withSessionLock(state.sessionId, async () => {
              const interruptedOutcomes = interruptedRecoveryOutcomes(active.items);
              const nonce = randomUUID();
              const cur = states.get(state.sessionId);
              if (cur !== undefined) {
                await saveState({ ...cur, continuationNonces: [...(cur.continuationNonces ?? []), nonce] });
              }
              const attempt: ActiveAttempt = {
                sessionId: state.sessionId,
                outerMessageId: active.id,
                continuationNonce: nonce,
                pendingToolEntries: buildPendingToolEntries(active.items, interruptedOutcomes),
                staged: [],
                stagedToolCallIds: new Set(),
                parkReady: makeParkReady(),
              };
              activeAttempts.set(state.sessionId, attempt);
              try {
                const cont = await inner.messages.send({
                  sessionId: state.sessionId,
                  content: formatContinuationPrompt(nonce, interruptedOutcomes),
                });
                attempt.innerMessageId = cont.id;
                trackAttemptByInnerId(cont.id, attempt);
                const latest = states.get(state.sessionId);
                const latestMsg = latest?.messages[active.id];
                if (latest !== undefined && latestMsg !== undefined) {
                  const { hiddenEntryIds, rewrittenEntries } = applyOutcomeRewrites(
                    latest.hiddenEntryIds,
                    latest.rewrittenEntries,
                    active.items,
                    interruptedOutcomes,
                    cont.entryId,
                  );
                  await saveState({
                    ...latest,
                    messages: {
                      ...latest.messages,
                      [active.id]: { ...latestMsg, activeInnerMessageId: cont.id, updatedAt: Date.now() },
                    },
                    hiddenEntryIds,
                    rewrittenEntries,
                  });
                }
                void monitorInnerRun({
                  sessionId: state.sessionId,
                  outerMessage: active,
                  innerMessageId: cont.id,
                  attempt,
                  outcomesToProject: interruptedOutcomes,
                });
              } catch (error) {
                if (activeAttempts.get(state.sessionId) === attempt) activeAttempts.delete(state.sessionId);
                settleAttempt(attempt, undefined);
                throw error;
              }
            }).catch((err) => log.warn(`[fastagent] interrupted continuation recovery failed: ${String(err)}`));
          }
        }
      }

      const projectionView: ProjectionRuntimeView = {
        inner,
        states,
        activeAttempts,
        attemptsByInnerId,
        extraWatchers,
      };
      const entriesOf = (sid: string, opts?: Parameters<Agent["sessions"]["entries"]>[1]) =>
        readProjectedEntries(projectionView, sid, opts);
      const eventsOf = (sid: string, opts?: Parameters<Agent["sessions"]["events"]>[1]) =>
        createProjectedSessionEvents(projectionView, sid, opts);

      const decorated: T = {
        ...inner,
        busy: () => work.active() > 0 || inner.busy(),
        async close() {
          closed = true;
          for (const ctrl of activeCancelControllers.values()) ctrl.abort();
          activeCancelControllers.clear();
          for (const attempt of activeAttempts.values()) settleAttempt(attempt, undefined);
          activeAttempts.clear();
          for (const attempt of attemptsByInnerId.values()) settleAttempt(attempt, undefined);
          attemptsByInnerId.clear();
          for (const set of extraWatchers.values()) {
            for (const w of set) w.end();
          }
          extraWatchers.clear();
          await inner.close();
        },
        sessions: {
          ...inner.sessions,
          async create(createOptions) {
            const created = await inner.sessions.create(createOptions);
            if (createOptions?.forkFrom !== undefined) {
              const sourceState = states.get(createOptions.forkFrom.sessionId);
              if (sourceState !== undefined) {
                await saveState(forkSessionInterruptState(created.id, sourceState));
              }
            }
            return created;
          },
          async get(sessionId) {
            return overlaySession(await inner.sessions.get(sessionId), states.get(sessionId));
          },
          async list(listOptions) {
            const page = await inner.sessions.list(listOptions);
            return { ...page, data: page.data.map((s) => overlaySession(s, states.get(s.id))) };
          },
          async delete(sessionId) {
            if (isWriteFenced()) {
              throw agentError("unavailable", "Instance storage lease is no longer held");
            }
            activeCancelControllers.get(sessionId)?.abort();
            await inner.sessions.delete(sessionId);
            clearSessionAttempts(sessionId);
            const deletedErr = agentError("not_found", `Session ${sessionId} was deleted`);
            const set = extraWatchers.get(sessionId);
            if (set !== undefined) {
              for (const w of [...set]) {
                w.push({ type: "stream_error", error: errorData(deletedErr) });
                w.end();
              }
              set.clear();
              extraWatchers.delete(sessionId);
            }
            rejectSessionWaiters(sessionId, deletedErr);
            states.delete(sessionId);
            if (isWriteFenced()) {
              throw agentError("unavailable", "Instance storage lease is no longer held");
            }
            await store.delete(SessionId.make(sessionId));
          },
          entries: entriesOf,
          events: eventsOf,
          async cancel(sessionId) {
            await inner.sessions.get(sessionId);
            activeCancelControllers.get(sessionId)?.abort();
            return withSessionLock(sessionId, async () => {
              const innerCancelled = await inner.sessions.cancel(sessionId);
              const state = states.get(sessionId);
              if (state === undefined || (state.activeMessageId === undefined && state.queued.length === 0)) {
                return innerCancelled;
              }
              const canceled = transitionCancelSession({
                state,
                sessionId: SessionId.make(sessionId),
                now: Date.now(),
              });
              const rawSnap = await inner.sessions.get(sessionId);
              await saveState(canceled.nextState);
              for (const ev of canceled.events) emitExtra(sessionId, ev);
              for (const msg of canceled.doneMessages) notifyWaiters(msg);
              emitExtra(sessionId, { type: "state", session: overlaySession(rawSnap, canceled.nextState) });
              return { stopped: [...new Set([...canceled.stoppedIds, ...innerCancelled.stopped])] };
            });
          },
        },
        messages: {
          async send(rawRequest, sendOptions) {
            const decoded = decodeRequest(SendRequest, rawRequest, "messages.send");
            if (sendOptions?.wait !== undefined) decodeRequest(Wait, sendOptions.wait, "wait");
            if (sendOptions?.signal?.aborted) throw sendOptions.signal.reason;
            const started = performance.now();
            const { message, replayed } = await withSessionLock(decoded.sessionId, () =>
              dispatchAdmittedSendLocked(rawRequest, sendOptions),
            );
            if (sendOptions?.wait === undefined || hasEnded(message)) return message;
            const wait = replayed
              ? Math.max(0, sendOptions.wait - (performance.now() - started) / 1000)
              : sendOptions.wait;
            if (wait === 0) return message;
            try {
              return await waitForOuterMessage(
                { sessionId: message.sessionId, messageId: message.id },
                { ...sendOptions, wait },
              );
            } catch (error) {
              if (sendOptions.signal?.aborted) throw sendOptions.signal.reason;
              if ((error as { code?: unknown } | null)?.code === "unconfirmed") throw error;
              const msg = error instanceof Error ? error.message : String(error);
              throw agentError("unconfirmed", `The message was recorded, and waiting for it failed: ${msg}`, {
                sessionId: message.sessionId,
                messageId: message.id,
                ...(message.idempotencyKey === undefined ? {} : { idempotencyKey: message.idempotencyKey }),
              });
            }
          },
          stream(rawRequest, streamOptions) {
            let decoded: ReturnType<typeof decodeRequest<typeof SendRequest>>;
            try {
              decoded = decodeRequest(SendRequest, rawRequest, "messages.stream");
            } catch (error) {
              return {
                [Symbol.asyncIterator]: () => ({
                  next: () => Promise.reject(error),
                  return: async () => ({ done: true as const, value: undefined }),
                }),
              };
            }
            return messageStream(
              {
                events: (sid, after) => eventsOf(sid, after === undefined ? {} : { after }),
                admit: (req) =>
                  withSessionLock(decoded.sessionId, () => dispatchAdmittedSendLocked(req, streamOptions)),
                get: (sid, mid) => getOuterMessage(SessionId.make(sid), MessageId.make(mid)),
                entry: async (sid, eid) => {
                  let cursor: string | undefined;
                  for (;;) {
                    const page = await entriesOf(sid, {
                      ...(cursor === undefined ? {} : { before: cursor }),
                      limit: 500,
                    });
                    const found = page.data.find((e) => e.id === eid);
                    if (found !== undefined) return found;
                    if (page.prev === undefined) break;
                    cursor = page.prev;
                  }
                  throw agentError("not_found", `Entry ${eid} not found in session ${sid}`);
                },
                entries: entriesOf,
              },
              rawRequest,
              streamOptions?.signal,
            );
          },
          async get(rawKey, getOptions) {
            const key = decodeRequest(MessageKey, rawKey, "messages.get");
            await inner.sessions.get(key.sessionId);
            return waitForOuterMessage(key, getOptions);
          },
          async resolve(rawRequest, resolveOptions) {
            const decoded = decodeRequest(ResolveInterruptRequest, rawRequest, "messages.resolve");
            const { sessionId, interruptId, resolution, idempotencyKey, responder } = decoded;
            await inner.sessions.get(sessionId);

            const decision = await withSessionLock(sessionId, async () => {
              const lookup = lookupInterruptForResolution({
                state: states.get(sessionId),
                sessionId,
                interruptId,
                resolution,
                idempotencyKey,
              });
              if (lookup.kind === "replay") {
                return { shouldExecuteRound: false, messageId: lookup.messageId };
              }

              const { state: liveState, activeMsg, itemIndex, targetItem } = lookup;
              if (isApprovalItem(targetItem) && resolution.action === "approve") {
                const wakeCheck = await verifyApprovalBeforeWake({
                  sessionId,
                  messageId: activeMsg.id,
                  targetItem,
                  responder,
                  toolsByName,
                  verifyApproval: options.verifyApproval,
                });
                if (wakeCheck.kind === "reject") {
                  throw agentError("unauthorized", wakeCheck.reason, {
                    reason: wakeCheck.reason,
                    interruptId,
                  });
                }
                if (wakeCheck.kind === "conflict") {
                  throw agentError("conflict", wakeCheck.reason, {
                    reason: wakeCheck.reason,
                    interruptId,
                    validationError: wakeCheck.validationError,
                  });
                }
                if (wakeCheck.kind === "supersede") {
                  const superseded = transitionSupersedeInterrupt({
                    state: liveState,
                    activeMsg,
                    itemIndex,
                    oldItem: targetItem,
                    replacement: wakeCheck.replacement,
                    reason: wakeCheck.reason,
                    idempotencyKey,
                    ...(responder === undefined ? {} : { responder }),
                    now: Date.now(),
                  });
                  const rawSnap = await inner.sessions.get(sessionId);
                  await saveState(superseded.nextState);
                  emitExtra(sessionId, {
                    type: "interrupt_resolved",
                    interruptId,
                    messageId: activeMsg.id,
                    outcome: superseded.outcome,
                  });
                  emitExtra(sessionId, {
                    type: "interrupt_requested",
                    interrupt: superseded.newInterrupt,
                  });
                  emitExtra(sessionId, { type: "state", session: overlaySession(rawSnap, superseded.nextState) });
                  notifyWaiters(toPublicInterruptMessage(superseded.nextMsg));
                  return { shouldExecuteRound: false, messageId: activeMsg.id };
                }
              }

              const result = transitionResolveInterrupt({
                state: liveState,
                sessionId,
                interruptId,
                resolution,
                idempotencyKey,
                ...(responder === undefined ? {} : { responder }),
                now: Date.now(),
              });
              if (result.kind === "replay") {
                return { shouldExecuteRound: false, messageId: result.messageId };
              }

              let finalState = result.nextState;
              let shouldExecuteRound = result.shouldExecuteRound;
              const siblingEvents: SessionEvent[] = [];

              // When the last interrupt in a parallel round settles, re-verify any earlier approved sibling items
              // against live policy, normalized arguments, and responder authority to eliminate TOCTOU drift.
              if (shouldExecuteRound) {
                const candidateMsg = finalState.messages[result.messageId];
                if (candidateMsg !== undefined) {
                  for (let idx = 0; idx < candidateMsg.items.length; idx++) {
                    if (idx === itemIndex) continue;
                    const sibling = finalState.messages[result.messageId]?.items[idx];
                    if (sibling === undefined || !isApprovalItem(sibling) || sibling.state.status !== "approved") {
                      continue;
                    }
                    const siblingResponder = sibling.state.outcome.resolvedBy;
                    const siblingCheck = await verifyApprovalBeforeWake({
                      sessionId,
                      messageId: result.messageId,
                      targetItem: sibling,
                      responder: siblingResponder,
                      toolsByName,
                      verifyApproval: options.verifyApproval,
                    });
                    if (siblingCheck.kind === "ok") continue;
                    const currentMsg = finalState.messages[result.messageId];
                    if (currentMsg === undefined) break;
                    const replacement: StagedApprovalInterruptItem =
                      siblingCheck.kind === "supersede"
                        ? siblingCheck.replacement
                        : createSupersedingApprovalItem(sibling, {}, Date.now());
                    const superseded = transitionSupersedeInterrupt({
                      state: finalState,
                      activeMsg: currentMsg,
                      itemIndex: idx,
                      oldItem: sibling,
                      replacement,
                      reason: siblingCheck.reason,
                      idempotencyKey: sibling.state.key,
                      ...(siblingResponder === undefined ? {} : { responder: siblingResponder }),
                      now: Date.now(),
                    });
                    finalState = superseded.nextState;
                    shouldExecuteRound = false;
                    siblingEvents.push(
                      {
                        type: "interrupt_resolved",
                        interruptId: sibling.interrupt.id,
                        messageId: result.messageId,
                        outcome: superseded.outcome,
                      },
                      {
                        type: "interrupt_requested",
                        interrupt: superseded.newInterrupt,
                      },
                    );
                  }
                }
              }

              const rawSnap = await inner.sessions.get(sessionId);
              await saveState(finalState);
              emitExtra(sessionId, {
                type: "interrupt_resolved",
                interruptId,
                messageId: result.messageId,
                outcome: result.outcome,
              });
              for (const ev of siblingEvents) emitExtra(sessionId, ev);
              emitExtra(sessionId, { type: "state", session: overlaySession(rawSnap, finalState) });
              if (!shouldExecuteRound) {
                const updatedMsg = finalState.messages[result.messageId];
                if (updatedMsg !== undefined) notifyWaiters(toPublicInterruptMessage(updatedMsg));
              }
              return { shouldExecuteRound, messageId: result.messageId };
            });

            if (decision.shouldExecuteRound) {
              void executeResolvedRound(sessionId, decision.messageId);
            }

            if (resolveOptions?.wait === undefined) {
              return getOuterMessage(sessionId, decision.messageId);
            }
            return waitForOuterMessage({ sessionId, messageId: decision.messageId }, resolveOptions);
          },
        },
      };

      return decorated;
    },
  };
}

type WakeVerificationOutcome =
  | { readonly kind: "ok" }
  | { readonly kind: "reject"; readonly reason: string }
  | { readonly kind: "conflict"; readonly reason: string; readonly validationError: string }
  | { readonly kind: "supersede"; readonly reason: string; readonly replacement: StagedApprovalInterruptItem };

function policiesEqual(a: ApprovalPolicyRef | undefined, b: ApprovalPolicyRef | undefined): boolean {
  return a?.ruleId === b?.ruleId && a?.ruleVersion === b?.ruleVersion && a?.requiredRole === b?.requiredRole;
}

function createSupersedingApprovalItem(
  targetItem: StoredApprovalInterruptItem,
  overrides: {
    readonly summary?: string;
    readonly args?: Json | undefined;
    readonly policy?: ApprovalPolicyRef | undefined;
    readonly normalizedArgs?: Json;
    readonly argsHash?: string;
  } = {},
  now: number = Date.now(),
): StagedApprovalInterruptItem {
  const { interrupt, rawArgs } = targetItem;
  const nextSummary = overrides.summary ?? interrupt.summary;
  const nextArgs = "args" in overrides ? overrides.args : interrupt.args;
  const nextPolicy = "policy" in overrides ? overrides.policy : interrupt.policy;
  const nextNormalized =
    overrides.normalizedArgs !== undefined
      ? overrides.normalizedArgs
      : (structuredClone(targetItem.normalizedArgs) as Json);
  const nextArgsHash =
    overrides.argsHash ??
    (overrides.normalizedArgs !== undefined ? hashNormalizedArgs(nextNormalized) : targetItem.argsHash);
  return {
    id: InterruptId.make(`int_${randomUUID()}`),
    kind: "approval",
    toolCallId: interrupt.toolCallId,
    toolName: interrupt.toolName,
    summary: nextSummary,
    ...(nextArgs === undefined ? {} : { args: nextArgs }),
    ...(nextPolicy === undefined ? {} : { policy: nextPolicy }),
    supersedes: interrupt.id,
    rawArgs: structuredClone(rawArgs) as Json,
    normalizedArgs: nextNormalized,
    argsHash: nextArgsHash,
    createdAt: now,
  };
}

async function verifyApprovalBeforeWake(params: {
  readonly sessionId: SessionId;
  readonly messageId: MessageId;
  readonly targetItem: StoredApprovalInterruptItem;
  readonly responder: string | undefined;
  readonly toolsByName: ReadonlyMap<string, PortableTool>;
  readonly verifyApproval: VerifyApprovalHook | undefined;
}): Promise<WakeVerificationOutcome> {
  const { sessionId, messageId, targetItem, responder, toolsByName, verifyApproval } = params;
  const { interrupt, rawArgs } = targetItem;
  const tool = toolsByName.get(interrupt.toolName);
  const now = Date.now();
  const buildReplacement = (overrides?: Parameters<typeof createSupersedingApprovalItem>[1]) =>
    createSupersedingApprovalItem(targetItem, overrides, now);

  let liveNormalizedArgs: Json = targetItem.normalizedArgs;
  let liveArgsHash = hashNormalizedArgs(liveNormalizedArgs);

  if (tool !== undefined) {
    let parsedArgs: unknown = rawArgs;
    if (tool.validateArguments !== undefined) {
      const checked = await tool.validateArguments(rawArgs);
      if (!checked.ok) {
        return {
          kind: "conflict",
          reason: `Tool "${tool.name}" arguments are no longer valid under the current schema: ${checked.message}; deny this interrupt so the agent can retry`,
          validationError: checked.message,
        };
      }
      parsedArgs = checked.value;
    }
    liveNormalizedArgs = structuredClone(parsedArgs) as Json;
    liveArgsHash = hashNormalizedArgs(liveNormalizedArgs);

    let liveDecision:
      | {
          readonly required: true;
          readonly summary: string;
          readonly args?: Json;
          readonly policy?: ApprovalPolicyRef;
        }
      | { readonly required: false }
      | undefined;
    if (tool.requiresApproval !== undefined) {
      const rawDecision =
        typeof tool.requiresApproval === "function" ? await tool.requiresApproval(parsedArgs) : tool.requiresApproval;
      liveDecision = normalizeApprovalDecision(tool.name, rawDecision, parsedArgs);
    }

    const decisionOverrides = liveDecision?.required
      ? {
          summary: liveDecision.summary,
          args: liveDecision.args,
          policy: liveDecision.policy,
          normalizedArgs: liveNormalizedArgs,
          argsHash: liveArgsHash,
        }
      : { normalizedArgs: liveNormalizedArgs, argsHash: liveArgsHash };

    if (liveArgsHash !== targetItem.argsHash) {
      return {
        kind: "supersede",
        reason: `Tool "${tool.name}" normalized arguments drifted before approval wake`,
        replacement: buildReplacement(decisionOverrides),
      };
    }

    if (liveDecision?.required) {
      if (liveDecision.summary !== interrupt.summary || !policiesEqual(liveDecision.policy, interrupt.policy)) {
        return {
          kind: "supersede",
          reason: `Tool "${tool.name}" approval policy changed before wake`,
          replacement: buildReplacement(decisionOverrides),
        };
      }
    }
  }

  if (verifyApproval !== undefined) {
    const authResult = await verifyApproval({
      sessionId,
      messageId,
      interrupt,
      ...(responder === undefined ? {} : { responder }),
      normalizedArgs: liveNormalizedArgs,
      ...(interrupt.policy === undefined ? {} : { policy: interrupt.policy }),
    });
    if (!authResult.ok) {
      const reason = authResult.reason.trim() || "Approval authority verification failed";
      if (authResult.mode === "reject") {
        return { kind: "reject", reason };
      }
      return {
        kind: "supersede",
        reason,
        replacement: buildReplacement({ normalizedArgs: liveNormalizedArgs, argsHash: liveArgsHash }),
      };
    }
  }

  return { kind: "ok" };
}
