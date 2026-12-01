/**
 * Pure immutable state transitions for the serving-layer interrupt coordinator.
 * All validation, queue ordering, outcome entry rewrites, cancellation, and interrupt resolution rules
 * live here as side-effect-free functions over `SessionInterruptState`.
 */
import {
  IdempotencyKey,
  type InterruptId,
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
  type RewrittenToolResult,
  type SessionInterruptState,
  type StagedInterruptItem,
  type StoredInterruptItem,
  type StoredInterruptMessage,
  type StoredQueuedSend,
  type StoredResolvedRecord,
  emptySessionState,
  parkedStatusOf,
  toPublicInterruptMessage,
  validateResolutionPayload,
} from "./store.ts";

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

  const items: StoredInterruptItem[] = staged.map((item) => {
    const placeholderEntryId = placeholdersByCall.get(item.toolCallId);
    return {
      interrupt: {
        id: item.id,
        sessionId,
        messageId: existingOuter.id,
        kind: item.kind,
        toolCallId: item.toolCallId,
        toolName: item.toolName,
        summary: item.summary,
        ...(item.args === undefined ? {} : { args: item.args }),
        ...(item.ruleId === undefined ? {} : { ruleId: item.ruleId }),
        ...(item.ruleVersion === undefined ? {} : { ruleVersion: item.ruleVersion }),
        ...(item.requiredRole === undefined ? {} : { requiredRole: item.requiredRole }),
        ...(item.supersedes === undefined ? {} : { supersedes: item.supersedes }),
        ...(item.inputSchema === undefined ? {} : { inputSchema: item.inputSchema }),
        createdAt: item.createdAt,
      },
      rawArgs: item.rawArgs,
      ...(item.normalizedArgs === undefined ? {} : { normalizedArgs: item.normalizedArgs }),
      ...(item.argsHash === undefined ? {} : { argsHash: item.argsHash }),
      ...(placeholderEntryId === undefined ? {} : { placeholderEntryId }),
      state: { status: "pending" },
    };
  });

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
  const nextItem: StoredInterruptItem = {
    interrupt: {
      id: parkedItem.id,
      sessionId,
      messageId,
      kind: parkedItem.kind,
      toolCallId: parkedItem.toolCallId,
      toolName: parkedItem.toolName,
      summary: parkedItem.summary,
      ...(parkedItem.args === undefined ? {} : { args: parkedItem.args }),
      ...(parkedItem.ruleId === undefined ? {} : { ruleId: parkedItem.ruleId }),
      ...(parkedItem.ruleVersion === undefined ? {} : { ruleVersion: parkedItem.ruleVersion }),
      ...(parkedItem.requiredRole === undefined ? {} : { requiredRole: parkedItem.requiredRole }),
      ...(parkedItem.supersedes === undefined ? {} : { supersedes: parkedItem.supersedes }),
      ...(parkedItem.inputSchema === undefined ? {} : { inputSchema: parkedItem.inputSchema }),
      createdAt: parkedItem.createdAt,
    },
    rawArgs: parkedItem.rawArgs,
    ...(parkedItem.normalizedArgs === undefined ? {} : { normalizedArgs: parkedItem.normalizedArgs }),
    ...(parkedItem.argsHash === undefined ? {} : { argsHash: parkedItem.argsHash }),
    state: { status: "pending" },
  };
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
      const canceledItems = active.items.map((item) =>
        item.state.status === "pending" ? { ...item, state: { status: "canceled" as const } } : item,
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
          resolution: "canceled",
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
      readonly eventResolution: "approved" | "denied" | "submitted";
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

function conflictDetailsOf(record: StoredResolvedRecord): Record<string, string | number> {
  return {
    messageId: record.messageId,
    ...(record.resolution === undefined ? {} : { resolution: record.resolution }),
    ...(record.resolvedBy === undefined ? {} : { resolvedBy: record.resolvedBy }),
    ...(record.resolvedAt === undefined ? {} : { resolvedAt: record.resolvedAt }),
    ...(record.reason === undefined ? {} : { reason: record.reason }),
    ...(record.supersededBy === undefined ? {} : { supersededBy: record.supersededBy }),
  };
}

function itemConflictDetails(messageId: MessageId, item: StoredInterruptItem): Record<string, string | number> {
  const s = item.state;
  return {
    messageId,
    resolution: s.status,
    ...("resolvedBy" in s && s.resolvedBy !== undefined ? { resolvedBy: s.resolvedBy } : {}),
    ...("resolvedAt" in s && s.resolvedAt !== undefined ? { resolvedAt: s.resolvedAt } : {}),
    ...("reason" in s && s.reason !== undefined ? { reason: s.reason } : {}),
    ...("supersededBy" in s && s.supersededBy !== undefined ? { supersededBy: s.supersededBy } : {}),
  };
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
}): PendingInterruptLookup {
  const { state, sessionId, interruptId, resolution, idempotencyKey } = params;
  if (state === undefined) {
    throw agentError("not_found", `Interrupt ${interruptId} not found in session ${sessionId}`);
  }

  const prevResolved = state.resolvedKeys[interruptId];
  if (prevResolved !== undefined) {
    if (idempotencyKey !== undefined && prevResolved.key !== undefined && prevResolved.key === idempotencyKey) {
      return { kind: "replay", messageId: prevResolved.messageId };
    }
    const byNote = prevResolved.resolvedBy === undefined ? "" : ` by ${prevResolved.resolvedBy}`;
    const outcomeNote = prevResolved.resolution === undefined ? "resolved" : prevResolved.resolution;
    throw agentError(
      "conflict",
      `Interrupt ${interruptId} has already been ${outcomeNote}${byNote}`,
      conflictDetailsOf(prevResolved),
    );
  }

  const activeId = state.activeMessageId;
  const activeMsg = activeId === undefined ? undefined : state.messages[activeId];
  const itemIndex = activeMsg?.items.findIndex((item) => item.interrupt.id === interruptId) ?? -1;

  if (activeMsg === undefined || itemIndex === -1) {
    const historical = Object.values(state.messages).find((m) => m.items.some((i) => i.interrupt.id === interruptId));
    if (historical !== undefined) {
      const foundItem = historical.items.find((i) => i.interrupt.id === interruptId);
      throw agentError(
        "conflict",
        `Interrupt ${interruptId} is no longer pending (${historical.status})`,
        foundItem === undefined ? { messageId: historical.id } : itemConflictDetails(historical.id, foundItem),
      );
    }
    throw agentError("not_found", `Interrupt ${interruptId} not found in session ${sessionId}`);
  }

  const targetItem = activeMsg.items[itemIndex] as StoredInterruptItem;
  if (targetItem.state.status !== "pending") {
    if (idempotencyKey !== undefined && "key" in targetItem.state && targetItem.state.key === idempotencyKey) {
      return { kind: "replay", messageId: activeMsg.id };
    }
    const byNote =
      "resolvedBy" in targetItem.state && targetItem.state.resolvedBy !== undefined
        ? ` by ${targetItem.state.resolvedBy}`
        : "";
    throw agentError(
      "conflict",
      `Interrupt ${interruptId} is already ${targetItem.state.status}${byNote}`,
      itemConflictDetails(activeMsg.id, targetItem),
    );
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
  const { state, sessionId, interruptId, resolution, idempotencyKey, responder, now } = params;
  const lookup = lookupInterruptForResolution({ state, sessionId, interruptId, resolution, idempotencyKey });
  if (lookup.kind === "replay") return lookup;

  const { state: liveState, activeMsg, itemIndex, targetItem } = lookup;
  const eventResolution: "approved" | "denied" | "submitted" =
    resolution.action === "approve" ? "approved" : resolution.action === "deny" ? "denied" : "submitted";

  const nextItemState: StoredInterruptItem["state"] =
    resolution.action === "approve"
      ? {
          status: "approved",
          ...(idempotencyKey === undefined ? {} : { key: idempotencyKey }),
          ...(responder === undefined ? {} : { resolvedBy: responder }),
          resolvedAt: now,
        }
      : resolution.action === "deny"
        ? {
            status: "denied",
            ...(resolution.reason === undefined ? {} : { reason: resolution.reason }),
            ...(idempotencyKey === undefined ? {} : { key: idempotencyKey }),
            ...(responder === undefined ? {} : { resolvedBy: responder }),
            resolvedAt: now,
          }
        : {
            status: "submitted",
            input: resolution.input,
            ...(idempotencyKey === undefined ? {} : { key: idempotencyKey }),
            ...(responder === undefined ? {} : { resolvedBy: responder }),
            resolvedAt: now,
          };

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
    ...(idempotencyKey === undefined ? {} : { key: idempotencyKey }),
    messageId: activeMsg.id,
    resolution: eventResolution,
    ...(responder === undefined ? {} : { resolvedBy: responder }),
    resolvedAt: now,
    ...(resolution.action === "deny" && resolution.reason !== undefined ? { reason: resolution.reason } : {}),
  };
  const nextResolvedKeys = { ...liveState.resolvedKeys, [interruptId]: resolvedRecord };
  const nextState: SessionInterruptState = {
    ...liveState,
    messages: { ...liveState.messages, [activeMsg.id]: nextMsg },
    resolvedKeys: nextResolvedKeys,
  };

  return {
    kind: "resolved",
    nextState,
    messageId: activeMsg.id,
    shouldExecuteRound: allResolved,
    eventResolution,
  };
}

/**
 * Supersede a parked approval interrupt whose normalized arguments, approval rule/version, or responder authority
 * drifted before execution, replacing it in place with a fresh `awaiting_approval` interrupt while recording the
 * superseded interrupt in `resolvedKeys` for first-write-wins idempotency and conflict diagnostics.
 */
export function transitionSupersedeInterrupt(params: {
  readonly state: SessionInterruptState;
  readonly activeMsg: StoredInterruptMessage;
  readonly itemIndex: number;
  readonly oldItem: StoredInterruptItem;
  readonly replacement: StagedInterruptItem;
  readonly reason: string;
  readonly idempotencyKey: IdempotencyKey | undefined;
  readonly responder?: string;
  readonly now: number;
}): {
  readonly nextState: SessionInterruptState;
  readonly nextMsg: StoredInterruptMessage;
  readonly newInterrupt: PendingInterrupt;
} {
  const { state, activeMsg, itemIndex, oldItem, replacement, reason, idempotencyKey, responder, now } = params;
  const newInterrupt: PendingInterrupt = {
    id: replacement.id,
    sessionId: state.sessionId,
    messageId: activeMsg.id,
    kind: "approval",
    toolCallId: oldItem.interrupt.toolCallId,
    toolName: oldItem.interrupt.toolName,
    summary: replacement.summary,
    ...(replacement.args === undefined ? {} : { args: replacement.args }),
    ...(replacement.ruleId === undefined ? {} : { ruleId: replacement.ruleId }),
    ...(replacement.ruleVersion === undefined ? {} : { ruleVersion: replacement.ruleVersion }),
    ...(replacement.requiredRole === undefined ? {} : { requiredRole: replacement.requiredRole }),
    supersedes: oldItem.interrupt.id,
    createdAt: replacement.createdAt,
  };
  const nextItem: StoredInterruptItem = {
    interrupt: newInterrupt,
    rawArgs: replacement.rawArgs,
    ...(replacement.normalizedArgs === undefined ? {} : { normalizedArgs: replacement.normalizedArgs }),
    ...(replacement.argsHash === undefined ? {} : { argsHash: replacement.argsHash }),
    ...(oldItem.placeholderEntryId === undefined ? {} : { placeholderEntryId: oldItem.placeholderEntryId }),
    state: { status: "pending" },
  };
  const nextItems = activeMsg.items.with(itemIndex, nextItem);
  const nextMsg: StoredInterruptMessage = {
    ...activeMsg,
    phase: "parked",
    status: parkedStatusOf(nextItems),
    items: nextItems,
    updatedAt: now,
  };
  const supersededRecord: StoredResolvedRecord = {
    ...(idempotencyKey === undefined ? {} : { key: idempotencyKey }),
    messageId: activeMsg.id,
    resolution: "superseded",
    ...(responder === undefined ? {} : { resolvedBy: responder }),
    resolvedAt: now,
    reason,
    supersededBy: newInterrupt.id,
  };
  const parkedInterruptIds = [...new Set([...(state.parkedInterruptIds ?? []), newInterrupt.id])];
  const nextState: SessionInterruptState = {
    ...state,
    messages: { ...state.messages, [activeMsg.id]: nextMsg },
    activeMessageId: activeMsg.id,
    resolvedKeys: { ...state.resolvedKeys, [oldItem.interrupt.id]: supersededRecord },
    parkedInterruptIds,
  };
  return { nextState, nextMsg, newInterrupt };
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
