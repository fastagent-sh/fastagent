/**
 * Pure immutable state transitions for the serving-layer interrupt coordinator.
 * All validation, queue ordering, outcome entry rewrites, cancellation, and interrupt resolution rules
 * live here as side-effect-free functions over `SessionInterruptState`.
 */
import {
  IdempotencyKey,
  type InterruptId,
  type InterruptOutcome,
  type InterruptResolution,
  LIMITS,
  type Message,
  type MessageId,
  type MessageStatus,
  type PendingInterrupt,
  type SendRequest,
  type SessionEvent,
  type SessionId,
  agentError,
  hasEnded,
} from "@fastagent-sh/client/agent-api";
import {
  type ApprovalPendingInterrupt,
  type RewrittenToolResult,
  type SessionInterruptState,
  type StagedApprovalInterruptItem,
  type StagedInterruptItem,
  type StoredApprovalInterruptItem,
  type StoredInterruptItem,
  type StoredInterruptMessage,
  type StoredQueuedSend,
  type StoredResolvedRecord,
  emptySessionState,
  hashJson,
  parkedStatusOf,
  toPublicInterruptMessage,
  validateResolutionPayload,
} from "./store.ts";

function toStoredItem(
  sessionId: SessionId,
  messageId: MessageId,
  staged: StagedInterruptItem,
  placeholderEntryId?: string,
): StoredInterruptItem {
  if (staged.kind === "approval") {
    const interrupt: ApprovalPendingInterrupt = {
      id: staged.id,
      sessionId,
      messageId,
      kind: "approval",
      toolCallId: staged.toolCallId,
      toolName: staged.toolName,
      summary: staged.summary,
      ...(staged.args === undefined ? {} : { args: staged.args }),
      ...(staged.policy === undefined ? {} : { policy: staged.policy }),
      ...(staged.supersedes === undefined ? {} : { supersedes: staged.supersedes }),
      createdAt: staged.createdAt,
    };
    return {
      interrupt,
      rawArgs: staged.rawArgs,
      normalizedArgs: staged.normalizedArgs,
      argsHash: staged.argsHash,
      ...(placeholderEntryId === undefined ? {} : { placeholderEntryId }),
      state: { status: "pending" },
    };
  }
  return {
    interrupt: {
      id: staged.id,
      sessionId,
      messageId,
      kind: "input",
      toolCallId: staged.toolCallId,
      toolName: staged.toolName,
      summary: staged.summary,
      ...(staged.inputSchema === undefined ? {} : { inputSchema: staged.inputSchema }),
      createdAt: staged.createdAt,
    },
    rawArgs: staged.rawArgs,
    priorAnswers: staged.priorAnswers,
    ...(placeholderEntryId === undefined ? {} : { placeholderEntryId }),
    state: { status: "pending" },
  };
}

/**
 * Un-hide placeholder tool-result entries for secondary outcomes and map every outcome to its projected entry id.
 */
export function applyOutcomeRewrites(
  currentHidden: readonly string[],
  currentRewritten: Readonly<Record<string, RewrittenToolResult>>,
  items: readonly StoredInterruptItem[],
  outcomes: readonly RewrittenToolResult[],
  primaryEntryId: string | undefined,
): {
  readonly hiddenEntryIds: readonly string[];
  readonly rewrittenEntries: Readonly<Record<string, RewrittenToolResult>>;
} {
  if (outcomes.length === 0) {
    return { hiddenEntryIds: currentHidden, rewrittenEntries: currentRewritten };
  }
  const hiddenSet = new Set(currentHidden);
  const rewrittenEntries: Record<string, RewrittenToolResult> = { ...currentRewritten };

  for (let i = 0; i < outcomes.length - 1; i++) {
    const outcome = outcomes[i];
    const placeholderId = items[i]?.placeholderEntryId;
    if (outcome !== undefined && placeholderId !== undefined) {
      hiddenSet.delete(placeholderId);
      rewrittenEntries[placeholderId] = outcome;
    }
  }
  const primary = outcomes.at(-1);
  if (primary !== undefined && primaryEntryId !== undefined) {
    rewrittenEntries[primaryEntryId] = primary;
  }
  return { hiddenEntryIds: [...hiddenSet], rewrittenEntries };
}

export function transitionToParked(params: {
  readonly currentState: SessionInterruptState;
  readonly existingOuter: StoredInterruptMessage;
  readonly sessionId: SessionId;
  readonly entryId: string | undefined;
  readonly staged: readonly StagedInterruptItem[];
  readonly placeholdersByCall: ReadonlyMap<string, string>;
  readonly hiddenEntryIds: readonly string[];
  readonly rewrittenEntries: Readonly<Record<string, RewrittenToolResult>>;
  readonly now: number;
}): {
  readonly nextState: SessionInterruptState;
  readonly parkedMsg: StoredInterruptMessage;
  readonly items: readonly StoredInterruptItem[];
} {
  const { currentState, existingOuter, sessionId, entryId, staged, placeholdersByCall, rewrittenEntries, now } = params;
  const hiddenSet = new Set(params.hiddenEntryIds);
  for (const pid of placeholdersByCall.values()) hiddenSet.add(pid);

  const items: StoredInterruptItem[] = staged.map((item) =>
    toStoredItem(sessionId, existingOuter.id, item, placeholdersByCall.get(item.toolCallId)),
  );

  const parkedMsg: StoredInterruptMessage = {
    id: existingOuter.id,
    sessionId,
    ...(existingOuter.idempotencyKey === undefined ? {} : { idempotencyKey: existingOuter.idempotencyKey }),
    ...(existingOuter.metadata === undefined ? {} : { metadata: existingOuter.metadata }),
    ...(entryId === undefined ? {} : { entryId }),
    phase: "parked",
    status: parkedStatusOf(items),
    items,
    createdAt: existingOuter.createdAt,
    updatedAt: now,
  };

  const parkedInterruptIds = [
    ...new Set([...(currentState.parkedInterruptIds ?? []), ...items.map((i) => i.interrupt.id)]),
  ];
  const nextState: SessionInterruptState = {
    ...currentState,
    messages: { ...currentState.messages, [parkedMsg.id]: parkedMsg },
    activeMessageId: parkedMsg.id,
    hiddenEntryIds: [...hiddenSet],
    rewrittenEntries,
    parkedInterruptIds,
  };
  return { nextState, parkedMsg, items };
}

export function transitionToSettled(params: {
  readonly currentState: SessionInterruptState;
  readonly existingOuter: StoredInterruptMessage;
  readonly sessionId: SessionId;
  readonly entryId: string | undefined;
  readonly settledInner: Message;
  readonly hiddenEntryIds: readonly string[];
  readonly rewrittenEntries: Readonly<Record<string, RewrittenToolResult>>;
  readonly now: number;
}): {
  readonly nextState: SessionInterruptState;
  readonly finalMsg: StoredInterruptMessage;
} {
  const { currentState, existingOuter, sessionId, entryId, settledInner, hiddenEntryIds, rewrittenEntries, now } =
    params;
  const finalMsg: StoredInterruptMessage = {
    id: existingOuter.id,
    sessionId,
    ...(existingOuter.idempotencyKey === undefined ? {} : { idempotencyKey: existingOuter.idempotencyKey }),
    ...(existingOuter.metadata === undefined ? {} : { metadata: existingOuter.metadata }),
    ...(entryId === undefined ? {} : { entryId }),
    phase: "settled",
    status: settledInner.status as MessageStatus,
    ...(settledInner.answer === undefined ? {} : { answer: settledInner.answer }),
    ...(settledInner.error === undefined ? {} : { error: settledInner.error }),
    items: [],
    createdAt: existingOuter.createdAt,
    updatedAt: now,
  };
  const clearedActive = currentState.activeMessageId === finalMsg.id ? undefined : currentState.activeMessageId;
  if (clearedActive === undefined) {
    const { activeMessageId: _dropped, ...rest } = currentState;
    return {
      nextState: {
        ...rest,
        messages: { ...currentState.messages, [finalMsg.id]: finalMsg },
        hiddenEntryIds,
        rewrittenEntries,
      },
      finalMsg,
    };
  }
  return {
    nextState: {
      ...currentState,
      messages: { ...currentState.messages, [finalMsg.id]: finalMsg },
      activeMessageId: clearedActive,
      hiddenEntryIds,
      rewrittenEntries,
    },
    finalMsg,
  };
}

export function transitionToReparked(params: {
  readonly currentState: SessionInterruptState;
  readonly messageId: MessageId;
  readonly sessionId: SessionId;
  readonly parkedItem: StagedInterruptItem;
  readonly now: number;
}):
  | {
      readonly nextState: SessionInterruptState;
      readonly reParked: StoredInterruptMessage;
      readonly interrupt: PendingInterrupt;
    }
  | undefined {
  const { currentState, messageId, sessionId, parkedItem, now } = params;
  const curMsg = currentState.messages[messageId];
  if (curMsg === undefined) return undefined;
  const nextItem = toStoredItem(sessionId, messageId, parkedItem, curMsg.items[0]?.placeholderEntryId);
  const reParked: StoredInterruptMessage = {
    ...curMsg,
    phase: "parked",
    status: parkedStatusOf([nextItem]),
    items: [nextItem],
    updatedAt: now,
  };
  const parkedInterruptIds = [...new Set([...(currentState.parkedInterruptIds ?? []), nextItem.interrupt.id])];
  const nextState: SessionInterruptState = {
    ...currentState,
    messages: { ...currentState.messages, [messageId]: reParked },
    activeMessageId: messageId,
    parkedInterruptIds,
  };
  return { nextState, reParked, interrupt: nextItem.interrupt };
}

export function transitionToTerminated(params: {
  readonly currentState: SessionInterruptState;
  readonly messageId: MessageId;
  readonly now: number;
}): { readonly nextState: SessionInterruptState; readonly completedMsg: StoredInterruptMessage } | undefined {
  const { currentState, messageId, now } = params;
  const curMsg = currentState.messages[messageId];
  if (curMsg === undefined) return undefined;
  const completedMsg: StoredInterruptMessage = {
    ...curMsg,
    phase: "settled",
    status: "completed",
    items: [],
    updatedAt: now,
  };
  const { activeMessageId: _dropped, ...restState } = currentState;
  return {
    nextState: {
      ...restState,
      messages: { ...currentState.messages, [messageId]: completedMsg },
    },
    completedMsg,
  };
}

export function transitionEnqueueSend(params: {
  readonly existingState: SessionInterruptState;
  readonly sessionId: SessionId;
  readonly request: SendRequest;
  readonly queuedId: MessageId;
  readonly now: number;
}): { readonly nextState: SessionInterruptState; readonly queuedMsg: StoredInterruptMessage } {
  const { existingState, sessionId, request, queuedId, now } = params;
  const active =
    existingState.activeMessageId === undefined ? undefined : existingState.messages[existingState.activeMessageId];
  const whenBusy = request.whenBusy ?? "queue";
  if (whenBusy === "reject") {
    const reason = active?.phase === "parked" ? active.status : "running";
    throw agentError("busy", `Session ${sessionId} is currently ${reason}`, { reason });
  }
  if (existingState.queued.length >= LIMITS.queuedPerSession) {
    throw agentError("busy", `Session ${sessionId} queue is full`, { reason: "queue_full" });
  }
  const mode: "steer" | "queue" = whenBusy === "steer" ? "steer" : "queue";
  const queuedEntry: StoredQueuedSend = { id: queuedId, request, mode, createdAt: now };
  const steers = existingState.queued.filter((q) => q.mode === "steer");
  const queues = existingState.queued.filter((q) => q.mode === "queue");
  const nextQueued = mode === "steer" ? [...steers, queuedEntry, ...queues] : [...steers, ...queues, queuedEntry];
  const queuedMsg: StoredInterruptMessage = {
    id: queuedId,
    sessionId,
    ...(request.idempotencyKey === undefined ? {} : { idempotencyKey: IdempotencyKey.make(request.idempotencyKey) }),
    ...(request.metadata === undefined ? {} : { metadata: request.metadata }),
    phase: "resuming",
    status: "queued",
    items: [],
    createdAt: now,
    updatedAt: now,
  };
  return {
    nextState: {
      ...existingState,
      messages: { ...existingState.messages, [queuedId]: queuedMsg },
      queued: nextQueued,
    },
    queuedMsg,
  };
}

export function transitionCancelSession(params: {
  readonly state: SessionInterruptState;
  readonly sessionId: SessionId;
  readonly now: number;
}): {
  readonly nextState: SessionInterruptState;
  readonly stoppedIds: readonly string[];
  readonly events: readonly SessionEvent[];
  readonly doneMessages: readonly Message[];
} {
  const { state, sessionId, now } = params;
  const stoppedIds: string[] = [];
  const events: SessionEvent[] = [];
  const doneMessages: Message[] = [];
  const nextMessages: Record<string, StoredInterruptMessage> = { ...state.messages };

  if (state.activeMessageId !== undefined) {
    const active = nextMessages[state.activeMessageId];
    if (active !== undefined && !hasEnded(active)) {
      stoppedIds.push(active.id);
      const pendingItems = active.items.filter((i) => i.state.status === "pending");
      const canceledOutcome: Extract<InterruptOutcome, { readonly status: "canceled" }> = {
        status: "canceled",
        resolvedAt: now,
      };
      const canceledItems = active.items.map((item) =>
        item.state.status === "pending"
          ? { ...item, state: { status: "canceled" as const, outcome: canceledOutcome } }
          : item,
      );
      const canceledMsg: StoredInterruptMessage = {
        ...active,
        phase: "settled",
        status: "canceled",
        items: canceledItems,
        updatedAt: now,
      };
      nextMessages[active.id] = canceledMsg;
      for (const p of pendingItems) {
        events.push({
          type: "interrupt_resolved",
          interruptId: p.interrupt.id,
          messageId: active.id,
          outcome: canceledOutcome,
        });
      }
      const pub = toPublicInterruptMessage(canceledMsg);
      events.push({ type: "done", message: pub });
      doneMessages.push(pub);
    }
  }

  for (const q of state.queued) {
    stoppedIds.push(q.id);
    const existingQ = nextMessages[q.id];
    const canceledQ: StoredInterruptMessage = {
      id: q.id,
      sessionId,
      ...(q.request.idempotencyKey === undefined
        ? {}
        : { idempotencyKey: IdempotencyKey.make(q.request.idempotencyKey) }),
      ...(q.request.metadata === undefined ? {} : { metadata: q.request.metadata }),
      phase: "settled",
      status: "canceled",
      items: [],
      createdAt: existingQ?.createdAt ?? q.createdAt,
      updatedAt: now,
    };
    nextMessages[q.id] = canceledQ;
    const pubQ = toPublicInterruptMessage(canceledQ);
    events.push({ type: "done", message: pubQ });
    doneMessages.push(pubQ);
  }

  const { activeMessageId: _dropped, ...withoutActive } = state;
  return {
    nextState: { ...withoutActive, messages: nextMessages, queued: [] },
    stoppedIds,
    events,
    doneMessages,
  };
}

export type ResolveInterruptDecision =
  | { readonly kind: "replay"; readonly messageId: MessageId }
  | {
      readonly kind: "resolved";
      readonly nextState: SessionInterruptState;
      readonly messageId: MessageId;
      readonly shouldExecuteRound: boolean;
      readonly outcome: Extract<InterruptOutcome, { readonly status: "approved" | "denied" | "submitted" }>;
    };

export type PendingInterruptLookup =
  | { readonly kind: "replay"; readonly messageId: MessageId }
  | {
      readonly kind: "pending";
      readonly state: SessionInterruptState;
      readonly activeMsg: StoredInterruptMessage;
      readonly itemIndex: number;
      readonly targetItem: StoredInterruptItem;
    };

function responseHash(key: IdempotencyKey, resolution: InterruptResolution, responder: string | undefined) {
  return hashJson({ key, resolution, responder });
}

function conflictMessage(interruptId: InterruptId, outcome: InterruptOutcome): string {
  const byNote = "resolvedBy" in outcome && outcome.resolvedBy !== undefined ? ` by ${outcome.resolvedBy}` : "";
  return `Interrupt ${interruptId} has already been ${outcome.status}${byNote}`;
}

/**
 * Inspect whether `interruptId` can be resolved now, replays idempotently, or conflicts with an earlier settlement.
 * Used before running async wake verification so already-settled interrupts fail fast with first-write-wins details.
 */
export function lookupInterruptForResolution(params: {
  readonly state: SessionInterruptState | undefined;
  readonly sessionId: SessionId;
  readonly interruptId: InterruptId;
  readonly resolution: InterruptResolution;
  readonly idempotencyKey: IdempotencyKey | undefined;
  readonly responder?: string;
}): PendingInterruptLookup {
  const { state, sessionId, interruptId, resolution, idempotencyKey } = params;
  if (state === undefined) {
    throw agentError("not_found", `Interrupt ${interruptId} not found in session ${sessionId}`);
  }

  const prevResolved = Object.hasOwn(state.resolvedKeys, interruptId) ? state.resolvedKeys[interruptId] : undefined;
  if (prevResolved !== undefined) {
    if (
      idempotencyKey !== undefined &&
      prevResolved.retryHash === responseHash(idempotencyKey, resolution, params.responder)
    ) {
      return { kind: "replay", messageId: prevResolved.messageId };
    }
    throw agentError("conflict", conflictMessage(interruptId, prevResolved.outcome), {
      messageId: prevResolved.messageId,
      outcome: prevResolved.outcome,
    });
  }

  const activeId = state.activeMessageId;
  const activeMsg = activeId === undefined ? undefined : state.messages[activeId];
  const itemIndex = activeMsg?.items.findIndex((item) => item.interrupt.id === interruptId) ?? -1;

  if (activeMsg === undefined || itemIndex === -1) {
    const historical = Object.values(state.messages).find((m) => m.items.some((i) => i.interrupt.id === interruptId));
    if (historical !== undefined) {
      const foundItem = historical.items.find((i) => i.interrupt.id === interruptId);
      const outcome =
        foundItem !== undefined && foundItem.state.status !== "pending" ? foundItem.state.outcome : undefined;
      throw agentError(
        "conflict",
        outcome === undefined
          ? `Interrupt ${interruptId} is no longer pending (${historical.status})`
          : conflictMessage(interruptId, outcome),
        outcome === undefined ? { messageId: historical.id } : { messageId: historical.id, outcome },
      );
    }
    throw agentError("not_found", `Interrupt ${interruptId} not found in session ${sessionId}`);
  }

  const targetItem = activeMsg.items[itemIndex] as StoredInterruptItem;
  if (targetItem.state.status !== "pending") {
    throw agentError("conflict", conflictMessage(interruptId, targetItem.state.outcome), {
      messageId: activeMsg.id,
      outcome: targetItem.state.outcome,
    });
  }

  validateResolutionPayload(targetItem, resolution);
  return { kind: "pending", state, activeMsg, itemIndex, targetItem };
}

export function transitionResolveInterrupt(params: {
  readonly state: SessionInterruptState | undefined;
  readonly sessionId: SessionId;
  readonly interruptId: InterruptId;
  readonly resolution: InterruptResolution;
  readonly idempotencyKey: IdempotencyKey | undefined;
  readonly responder?: string;
  readonly now: number;
}): ResolveInterruptDecision {
  const { interruptId, resolution, idempotencyKey, responder, now } = params;
  const lookup = lookupInterruptForResolution(params);
  if (lookup.kind === "replay") return lookup;

  const { state: liveState, activeMsg, itemIndex, targetItem } = lookup;

  let outcome: Extract<InterruptOutcome, { readonly status: "approved" | "denied" | "submitted" }>;
  let nextItemState: StoredInterruptItem["state"];
  if (resolution.action === "approve") {
    outcome = {
      status: "approved",
      ...(responder === undefined ? {} : { resolvedBy: responder }),
      resolvedAt: now,
    };
    nextItemState = { status: "approved", outcome, ...(idempotencyKey === undefined ? {} : { key: idempotencyKey }) };
  } else if (resolution.action === "deny") {
    outcome = {
      status: "denied",
      ...(resolution.reason === undefined ? {} : { reason: resolution.reason }),
      ...(responder === undefined ? {} : { resolvedBy: responder }),
      resolvedAt: now,
    };
    nextItemState = { status: "denied", outcome, ...(idempotencyKey === undefined ? {} : { key: idempotencyKey }) };
  } else {
    outcome = {
      status: "submitted",
      ...(responder === undefined ? {} : { resolvedBy: responder }),
      resolvedAt: now,
    };
    nextItemState = {
      status: "submitted",
      outcome,
      input: resolution.input,
      ...(idempotencyKey === undefined ? {} : { key: idempotencyKey }),
    };
  }

  const nextItems = activeMsg.items.with(itemIndex, { ...targetItem, state: nextItemState });
  const allResolved = nextItems.every((i) => i.state.status !== "pending");
  const nextMsg: StoredInterruptMessage = {
    ...activeMsg,
    phase: allResolved ? "resuming" : "parked",
    status: allResolved ? "running" : parkedStatusOf(nextItems),
    items: nextItems,
    updatedAt: now,
  };
  const resolvedRecord: StoredResolvedRecord = {
    ...(idempotencyKey !== undefined && { retryHash: responseHash(idempotencyKey, resolution, responder) }),
    messageId: activeMsg.id,
    outcome,
  };
  const nextState: SessionInterruptState = {
    ...liveState,
    messages: { ...liveState.messages, [activeMsg.id]: nextMsg },
    resolvedKeys: { ...liveState.resolvedKeys, [interruptId]: resolvedRecord },
  };

  return {
    kind: "resolved",
    nextState,
    messageId: activeMsg.id,
    shouldExecuteRound: allResolved,
    outcome,
  };
}

/**
 * Supersede a parked or previously-approved approval interrupt whose normalized arguments, policy/summary, or
 * responder authority drifted before execution, replacing it in place with a fresh `awaiting_approval` interrupt
 * while recording the superseded outcome in `resolvedKeys` for first-write-wins idempotency and conflict diagnostics.
 */
export function transitionSupersedeInterrupt(params: {
  readonly state: SessionInterruptState;
  readonly activeMsg: StoredInterruptMessage;
  readonly itemIndex: number;
  readonly oldItem: StoredApprovalInterruptItem;
  readonly replacement: StagedApprovalInterruptItem;
  readonly reason: string;
  readonly idempotencyKey: IdempotencyKey | undefined;
  readonly responder?: string;
  readonly now: number;
}): {
  readonly nextState: SessionInterruptState;
  readonly nextMsg: StoredInterruptMessage;
  readonly newInterrupt: ApprovalPendingInterrupt;
  readonly outcome: Extract<InterruptOutcome, { readonly status: "superseded" }>;
} {
  const { state, activeMsg, itemIndex, oldItem, replacement, reason, idempotencyKey, responder, now } = params;
  const nextItem = toStoredItem(
    state.sessionId,
    activeMsg.id,
    { ...replacement, supersedes: oldItem.interrupt.id },
    oldItem.placeholderEntryId,
  ) as StoredApprovalInterruptItem;
  const newInterrupt = nextItem.interrupt;
  const nextItems = activeMsg.items.with(itemIndex, nextItem);
  const nextMsg: StoredInterruptMessage = {
    ...activeMsg,
    phase: "parked",
    status: parkedStatusOf(nextItems),
    items: nextItems,
    updatedAt: now,
  };
  const outcome: Extract<InterruptOutcome, { readonly status: "superseded" }> = {
    status: "superseded",
    reason,
    supersededBy: newInterrupt.id,
    ...(responder === undefined ? {} : { resolvedBy: responder }),
    resolvedAt: now,
  };
  const supersededRecord: StoredResolvedRecord = {
    ...(idempotencyKey !== undefined && { retryHash: responseHash(idempotencyKey, { action: "approve" }, responder) }),
    messageId: activeMsg.id,
    outcome,
  };
  const parkedInterruptIds = [...new Set([...(state.parkedInterruptIds ?? []), newInterrupt.id])];
  const nextState: SessionInterruptState = {
    ...state,
    messages: { ...state.messages, [activeMsg.id]: nextMsg },
    activeMessageId: activeMsg.id,
    resolvedKeys: { ...state.resolvedKeys, [oldItem.interrupt.id]: supersededRecord },
    parkedInterruptIds,
  };
  return { nextState, nextMsg, newInterrupt, outcome };
}

export function forkSessionInterruptState(
  createdId: SessionId,
  sourceState: SessionInterruptState,
): SessionInterruptState {
  return {
    ...emptySessionState(createdId),
    hiddenEntryIds: [...sourceState.hiddenEntryIds],
    rewrittenEntries: { ...sourceState.rewrittenEntries },
    continuationNonces: [...(sourceState.continuationNonces ?? [])],
    parkedInterruptIds: [...(sourceState.parkedInterruptIds ?? [])],
  };
}

export function interruptedRecoveryOutcomes(items: readonly StoredInterruptItem[]): readonly RewrittenToolResult[] {
  return items.map((item) => ({
    toolCallId: item.interrupt.toolCallId,
    toolName: item.interrupt.toolName,
    isError: true,
    content: [
      {
        type: "text",
        text: `Approved tool "${item.interrupt.toolName}" was interrupted by a process restart before completion.`,
      },
    ],
  }));
}
