/**
 * Read-side entry pagination (`sessions.entries`) and live SSE stream projection (`sessions.events`)
 * for the serving-layer interrupt coordinator. Ensures run-plane continuations and observation-plane
 * streams read from the exact same verified nonces and rewritten outcomes without duplication.
 */
import {
  type Agent,
  EntriesOptions,
  type Entry,
  LIMITS,
  type Page,
  type SessionEvent,
  decodeRequest,
} from "@fastagent-sh/client/agent-api";
import { leavableIterator } from "@fastagent-sh/client/stream";
import { createEventChannel, type EventChannelWatcher } from "../harness.ts";
import {
  type SessionInterruptState,
  applyEntryProjection,
  extractVerifiedContinuation,
  overlaySession,
  toToolResultEntry,
} from "./store.ts";
import type { ActiveAttempt, PendingStreamToolEntry } from "./tool-wrapper.ts";

export interface ProjectionRuntimeView {
  readonly inner: Agent;
  readonly states: ReadonlyMap<string, SessionInterruptState>;
  readonly activeAttempts: ReadonlyMap<string, ActiveAttempt>;
  readonly attemptsByInnerId: ReadonlyMap<string, ActiveAttempt>;
  readonly extraWatchers: Map<string, Set<EventChannelWatcher<SessionEvent>>>;
}

async function walkProjectedCursor(
  inner: Agent,
  sessionId: string,
  direction: "before" | "after",
  startCursor: string,
  limit: number,
  projectOne: (entry: Entry) => Entry | undefined,
): Promise<Page<Entry>> {
  const collected: Entry[] = [];
  let cursor: string | undefined = startCursor;
  let hasMore = false;

  for (;;) {
    const page = await inner.sessions.entries(
      sessionId,
      direction === "before" ? { before: cursor, limit } : { after: cursor, limit },
    );
    const projected = page.data.flatMap((entry) => {
      const p = projectOne(entry);
      return p === undefined ? [] : [p];
    });
    if (direction === "before") collected.unshift(...projected);
    else collected.push(...projected);

    const nextCursor = direction === "before" ? page.prev : page.next;
    if (collected.length >= limit || nextCursor === undefined) {
      hasMore = collected.length > limit || nextCursor !== undefined;
      break;
    }
    cursor = nextCursor;
  }

  const data = direction === "before" ? collected.slice(-limit) : collected.slice(0, limit);
  const first = data[0];
  const last = data.at(-1);
  if (direction === "before") {
    return {
      data,
      ...(hasMore && first !== undefined ? { prev: first.id } : {}),
      ...(last !== undefined ? { next: last.id } : {}),
    };
  }
  return {
    data,
    ...(first !== undefined ? { prev: first.id } : {}),
    ...(hasMore && last !== undefined ? { next: last.id } : {}),
  };
}

export async function readProjectedEntries(
  view: ProjectionRuntimeView,
  sessionId: string,
  entriesOptions?: EntriesOptions,
): Promise<Page<Entry>> {
  const state = view.states.get(sessionId);
  const activeAttempt = view.activeAttempts.get(sessionId);
  const hasRunningContinuation = activeAttempt?.continuationNonce !== undefined;
  const hasActivePark = (activeAttempt?.staged.length ?? 0) > 0;
  if (state === undefined && !hasRunningContinuation && !hasActivePark) {
    return view.inner.sessions.entries(sessionId, entriesOptions);
  }
  const extraNonce = activeAttempt?.continuationNonce;
  const extraInterruptIds =
    activeAttempt && activeAttempt.staged.length > 0 ? new Set(activeAttempt.staged.map((s) => s.id)) : undefined;
  const projectOne = (entry: Entry) => applyEntryProjection(entry, state, extraNonce, extraInterruptIds);
  const decoded = decodeRequest(EntriesOptions, entriesOptions ?? {}, "sessions.entries");
  const limit = decoded.limit ?? LIMITS.pageDefault;

  if (decoded.before !== undefined && decoded.after === undefined) {
    return walkProjectedCursor(view.inner, sessionId, "before", decoded.before, limit, projectOne);
  }
  if (decoded.after !== undefined) {
    return walkProjectedCursor(view.inner, sessionId, "after", decoded.after, limit, projectOne);
  }

  const rawPage = await view.inner.sessions.entries(sessionId, {
    limit: Math.min(500, limit + (state?.hiddenEntryIds.length ?? 0) + 4),
  });
  const projected = rawPage.data.flatMap((entry) => {
    const p = projectOne(entry);
    return p === undefined ? [] : [p];
  });
  const data = projected.slice(-limit);
  const hasPrev = projected.length > limit || rawPage.prev !== undefined;
  return {
    data,
    ...(hasPrev && data[0] !== undefined ? { prev: data[0].id } : {}),
  };
}

export function createProjectedSessionEvents(
  view: ProjectionRuntimeView,
  sessionId: string,
  eventsOptions?: { after?: string; signal?: AbortSignal },
): AsyncIterable<SessionEvent> {
  return {
    [Symbol.asyncIterator]() {
      const innerIter = view.inner.sessions
        .events(sessionId, { ...(eventsOptions?.after === undefined ? {} : { after: eventsOptions.after }) })
        [Symbol.asyncIterator]();
      const { watcher, iterable: extraIterable } = createEventChannel<SessionEvent>(() => {
        view.extraWatchers.get(sessionId)?.delete(watcher);
      });
      let watcherSet = view.extraWatchers.get(sessionId);
      if (watcherSet === undefined) {
        watcherSet = new Set();
        view.extraWatchers.set(sessionId, watcherSet);
      }
      watcherSet.add(watcher);
      const extraIter = extraIterable[Symbol.asyncIterator]();

      const leave = () => {
        watcherSet?.delete(watcher);
        watcher.end();
        void innerIter.return?.();
        void extraIter.return?.();
      };

      const handledInnerIds = new Set<string>();
      for (const [innerId, existing] of view.attemptsByInnerId) {
        if (existing.sessionId === sessionId && existing.settled === true) {
          handledInnerIds.add(innerId);
        }
      }

      async function* merged(): AsyncGenerator<SessionEvent> {
        try {
          const firstInner = await innerIter.next();
          if (firstInner.done) return;
          const emittedEntryIds = new Set<string>();
          if (firstInner.value.type === "state" && firstInner.value.session.status === "idle") {
            for (const [innerId, existing] of view.attemptsByInnerId) {
              if (existing.sessionId === sessionId && existing.settled === true) {
                handledInnerIds.add(innerId);
              }
            }
          }

          type StreamStep = { readonly src: "inner" | "extra"; readonly res: IteratorResult<SessionEvent> };
          let nextInner: Promise<StreamStep> | undefined = Promise.resolve({ src: "inner", res: firstInner });
          let nextExtra: Promise<StreamStep> | undefined = extraIter
            .next()
            .then((res): StreamStep => ({ src: "extra", res }));

          while (nextInner !== undefined || nextExtra !== undefined) {
            const racers: Promise<StreamStep>[] = [
              ...(nextInner === undefined ? [] : [nextInner]),
              ...(nextExtra === undefined ? [] : [nextExtra]),
            ];
            const winner: StreamStep = await Promise.race(racers);
            if (winner.src === "inner") {
              nextInner = winner.res.done
                ? undefined
                : innerIter.next().then((res): StreamStep => ({ src: "inner", res }));
              if (winner.res.done) break;
              const ev = winner.res.value;
              if (ev.type === "stream_error") {
                yield ev;
                return;
              }
              const attempt = view.activeAttempts.get(sessionId);
              const state = view.states.get(sessionId);
              if (ev.type === "entry") {
                if (ev.entry.kind === "tool_result") {
                  const callId = (ev.entry.data as { toolCallId?: unknown } | null)?.toolCallId;
                  if (typeof callId === "string" && attempt?.stagedToolCallIds.has(callId)) continue;
                }
                if (ev.entry.kind === "user") {
                  const latestState = view.states.get(sessionId);
                  const validNonces = new Set([
                    ...(latestState?.continuationNonces ?? []),
                    ...(attempt?.continuationNonce === undefined ? [] : [attempt.continuationNonce]),
                  ]);
                  const verified = extractVerifiedContinuation(ev.entry, validNonces);
                  if (verified !== undefined) {
                    const entriesToEmit: readonly PendingStreamToolEntry[] =
                      attempt?.pendingToolEntries !== undefined && attempt.continuationNonce === verified.nonce
                        ? attempt.pendingToolEntries
                        : verified.outcomes.map((outcome, idx) => {
                            if (idx === verified.outcomes.length - 1) return { outcome };
                            const matchEntryId = Object.entries(latestState?.rewrittenEntries ?? {}).find(
                              ([eid, r]) => eid !== ev.entry.id && r.toolCallId === outcome.toolCallId,
                            )?.[0];
                            return {
                              ...(matchEntryId === undefined ? {} : { placeholderId: matchEntryId }),
                              outcome,
                            };
                          });
                    for (let i = 0; i < entriesToEmit.length; i++) {
                      const item = entriesToEmit[i];
                      if (item === undefined) continue;
                      const isLast = i === entriesToEmit.length - 1;
                      const entryId = isLast ? ev.entry.id : (item.placeholderId ?? `${ev.entry.id}:${i}`);
                      if (emittedEntryIds.has(entryId)) continue;
                      emittedEntryIds.add(entryId);
                      yield {
                        type: "entry",
                        entry: toToolResultEntry(entryId, ev.entry.timestamp, item.outcome),
                      };
                    }
                    continue;
                  }
                }
                const projected = applyEntryProjection(
                  ev.entry,
                  state,
                  attempt?.continuationNonce,
                  attempt && attempt.staged.length > 0 ? new Set(attempt.staged.map((s) => s.id)) : undefined,
                );
                if (projected !== undefined && !emittedEntryIds.has(projected.id)) {
                  emittedEntryIds.add(projected.id);
                  yield { type: "entry", entry: projected };
                }
                continue;
              }
              if (ev.type === "done") {
                const doneAttempt = view.attemptsByInnerId.get(ev.message.id);
                if (doneAttempt !== undefined) {
                  const replacementEvents = await doneAttempt.parkReady.promise;
                  handledInnerIds.add(ev.message.id);
                  if (replacementEvents !== undefined) {
                    yield* replacementEvents;
                    continue;
                  }
                }
                if (attempt !== undefined && attempt.staged.length > 0) {
                  const replacementEvents = await attempt.parkReady.promise;
                  if (attempt.innerMessageId !== undefined) handledInnerIds.add(attempt.innerMessageId);
                  if (replacementEvents !== undefined) yield* replacementEvents;
                  continue;
                }
                const trackedByInner = Object.values(view.states.get(sessionId)?.messages ?? {}).find(
                  (m) => m.activeInnerMessageId === ev.message.id && m.id !== ev.message.id,
                );
                if (trackedByInner !== undefined) continue;
                const parkedSelf = view.states.get(sessionId)?.messages[ev.message.id];
                if (parkedSelf !== undefined && parkedSelf.phase === "parked") continue;
                yield ev;
                continue;
              }
              if (ev.type === "state") {
                let pendingDoneForSession = attempt !== undefined && attempt.staged.length > 0;
                if (!pendingDoneForSession) {
                  for (const [innerId, tracked] of view.attemptsByInnerId) {
                    if (tracked.sessionId === sessionId && tracked.staged.length > 0 && !handledInnerIds.has(innerId)) {
                      pendingDoneForSession = true;
                      break;
                    }
                  }
                }
                if (pendingDoneForSession) {
                  if (ev.session.status !== "idle") yield ev;
                  continue;
                }
                yield { type: "state", session: overlaySession(ev.session, view.states.get(sessionId)) };
                continue;
              }
              yield ev;
            } else {
              nextExtra = winner.res.done
                ? undefined
                : extraIter.next().then((res): StreamStep => ({ src: "extra", res }));
              if (winner.res.done) continue;
              yield winner.res.value;
            }
          }
        } finally {
          leave();
        }
      }

      return leavableIterator(merged(), leave, eventsOptions?.signal);
    },
  };
}
