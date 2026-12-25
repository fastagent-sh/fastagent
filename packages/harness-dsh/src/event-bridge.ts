/**
 * Bridges DSH `AgentLoop` lifecycle events, retries, scoped settings, and durability-before-`done`
 * turn settlement onto FastAgent's `SessionEvent` and message ledger.
 */
import type { Agent as DshLoopAgent, AgentSetup, AssistantStreamFrame } from "@deepseek-ai/dsh-agent";
import type { ReasoningEffortId } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import { type Json, hasEnded } from "@fastagent-sh/client/agent-api";
import { addTokens, outcome, isRetryableLlmFailure, projectSessionEvent } from "./projection.ts";
import {
  type DshRuntimeState,
  type LiveSession,
  broadcast,
  commitResults,
  publishResult,
  failSessionWatchersAndWaiters,
  getStoredMessage,
  indexMessage,
} from "./session-state.ts";
import type { DshStoredMessage } from "./types.ts";
import { makeAgentOptions } from "./validation.ts";

export function applyScopedSettings(state: DshRuntimeState, live: LiveSession): void {
  const dshAgent = live.dshAgent;
  if (dshAgent === undefined) return;
  live.toolsDisposer?.();
  live.toolsDisposer = undefined;
  if (live.meta.tools !== undefined) {
    const allowed = live.meta.tools.filter((name) => state.toolsByName.has(name));
    if (allowed.length > 0) {
      live.toolsDisposer = dshAgent.ctx.tools.restrict({ allow: allowed });
    } else if (state.toolsByName.size > 0) {
      live.toolsDisposer = dshAgent.ctx.tools.restrict({ deny: [...state.toolsByName.keys()] });
    }
  }
  const effectiveModel = live.meta.model ?? state.options.model;
  const effectiveThinking = live.meta.thinkingLevel ?? state.options.thinkingLevel;
  if (effectiveModel !== undefined) {
    dshAgent.model.select({
      provider: effectiveModel.provider,
      model: effectiveModel.modelId,
      ...(effectiveThinking !== undefined && effectiveThinking !== "off"
        ? { reasoningEffort: effectiveThinking as ReasoningEffortId }
        : {}),
    });
  }
}

export function bindDshAgentEvents(state: DshRuntimeState, live: LiveSession, dshAgent: DshLoopAgent): void {
  const agentCtx = dshAgent.ctx;
  const fail = (error: unknown) => failSessionWatchersAndWaiters(state.liveSessions, live.meta.id, error);

  for (const event of dshAgent.session.snapshotEvents()) {
    if (event.type === "assistant/message") {
      for (const block of event.data.message.content) {
        if (block.type === "tool-call") live.toolNamesByCallId.set(block.id, block.name);
      }
    }
  }

  agentCtx.on("agent/inbox/claimed", ({ message }) => {
    if (message.source.kind === "fastagent-user") live.claimed.add(message.id);
  });
  agentCtx.on("agent/pre-step", async (payload, next) => {
    if (live.pendingSettlement) await live.pendingSettlement;
    if (live.admission) await live.admission.ready;
    if (live.writerLost || live.meta.deleted) throw new Error("Session is no longer writable");
    const effectiveMaxSteps = live.meta.maxSteps ?? state.options.maxSteps;
    if (effectiveMaxSteps !== undefined && live.consumedSteps + payload.step > effectiveMaxSteps) {
      // Rejecting a proposed step consumes its claim. v1 keeps these inputs for the next turn.
      const pending = payload.messages.filter((m) => m.source.kind !== "fastagent-recovery");
      if (pending.length) dshAgent.inbox.splice("next-turn", 0, 0, pending);
      return { kind: "reject" as const };
    }
    return next();
  });

  agentCtx.on("agent/request-finish", async (payload, next) => {
    if (payload.reason.kind !== "error" || !isRetryableLlmFailure(payload.reason.failure) || state.maxRetries <= 0)
      return next();
    const key = `${payload.turn}:${payload.step}`;
    const prev = live.retryCounts.get(key) ?? 0;
    if (prev >= state.maxRetries) return next();
    const attempt = prev + 1;
    live.retryCounts.set(key, attempt);
    const delayMs = state.baseDelayMs * attempt;
    broadcast(live, {
      type: "retrying",
      attempt,
      maxAttempts: state.maxRetries,
      delayMs,
      reason: payload.reason.failure.message,
    });
    await new Promise<void>((resolve) => {
      if (payload.signal.aborted) return resolve();
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        payload.signal.removeEventListener("abort", onAbort);
        resolve();
      }, delayMs);
      payload.signal.addEventListener("abort", onAbort, { once: true });
    });
    if (payload.signal.aborted) return next();
    return { kind: "retry" as const };
  });

  agentCtx.on("agent/status", ({ status }: { status: "idle" | "running" }) => {
    if (status !== "idle") return;
    void (live.pendingSettlement ?? Promise.resolve())
      .then(() => {
        if (
          !state.closing &&
          !live.writerLost &&
          !live.meta.deleted &&
          dshAgent.status === "idle" &&
          live.queuedMessages.length
        )
          dshAgent.wake();
      })
      .catch(fail);
  });

  agentCtx.on("agent/assistant-stream", ({ frame }: { frame: AssistantStreamFrame }) => {
    if (frame.type === "start") {
      live.liveReply = { active: true, text: "", thinking: "" };
      return;
    }
    if (frame.type === "chunk") {
      if (frame.chunk.type === "text-delta") {
        live.liveReply.active = true;
        live.liveReply.text += frame.chunk.text;
        broadcast(live, { type: "delta", channel: "text", text: frame.chunk.text });
      } else if (frame.chunk.type === "reasoning-delta") {
        live.liveReply.active = true;
        live.liveReply.thinking += frame.chunk.text;
        broadcast(live, { type: "delta", channel: "thinking", text: frame.chunk.text });
      }
      return;
    }
    if (frame.type === "end") {
      live.liveReply = { active: false, text: "", thinking: "" };
    }
  });

  agentCtx.on("tools/execute", (exec, next) => {
    const tool = live.activeTools.get(exec.callId);
    if (tool?.status === "pending" && !exec.parent && !exec.signal.aborted) {
      live.activeTools.set(exec.callId, { ...tool, status: "running" });
      // DSH materializes JSON arguments before entering this waterfall.
      broadcast(live, { type: "tool_started", toolCallId: exec.callId, name: exec.name, args: exec.arguments as Json });
    }
    return next();
  });

  agentCtx.on("session/event", (_session, event) => {
    if (event.type === "turn/start") {
      live.lastAnswerInTurn = undefined;
      return;
    }

    if (event.type === "tool/call") {
      const callId = String(event.data.callId);
      live.toolNamesByCallId.set(callId, event.data.name);
      live.activeTools.set(callId, { toolCallId: callId, name: event.data.name, status: "pending" });
      return;
    }

    if (event.type === "assistant/message") {
      const cost = live.pendingCosts.shift();
      if (cost !== undefined) live.costBySeq.set(event.seq, cost);
      live.liveReply = { active: false, text: "", thinking: "" };
    }

    if (event.type === "tool/result") {
      const callId = String(event.data.message.toolCallId);
      live.activeTools.delete(callId);
    }

    const projected = projectSessionEvent(event, live.toolNamesByCallId, live.costBySeq);
    if (projected !== undefined) {
      if (event.type === "user/message" && projected.messageId !== undefined) {
        const msgId = projected.messageId;
        live.queuedMessages = live.queuedMessages.filter((q) => q.id !== msgId);
        if (!live.activeTurnMessageIds.includes(msgId)) {
          live.activeTurnMessageIds.push(msgId);
        }
        const existing = getStoredMessage(state, live.meta.id, msgId);
        if (existing !== undefined && !hasEnded(existing)) {
          const updated: DshStoredMessage = {
            ...existing,
            status: "running",
            entryId: projected.entry.id,
            updatedAt: Date.now(),
          };
          indexMessage(state, updated);
        }
      }

      if (event.type === "assistant/message") {
        if (projected.modelKey !== undefined && projected.tokens !== undefined) {
          addTokens(live.meta.usage.models, projected.modelKey, projected.tokens);
          live.meta = { ...live.meta, updatedAt: Date.now() };
          const { updatedAt, usage } = live.meta;
          live.usageWrites = live.usageWrites
            .then(() =>
              state.store.updateSessionMeta(live.meta.id, (current) => ({
                ...current,
                usage,
                updatedAt: Math.max(current.updatedAt, updatedAt),
              })),
            )
            .catch(fail);
        }
        if (!projected.hasToolCalls) {
          live.lastAnswerInTurn = { entryId: projected.entry.id, text: projected.assistantText ?? "" };
        } else {
          live.lastAnswerInTurn = undefined;
        }
      }

      broadcast(live, { type: "entry", entry: projected.entry });
      return;
    }

    if (event.type === "turn/end") {
      const reason = event.data.reason;
      const stopping = live.stopping;
      const ids = live.activeTurnMessageIds.splice(0);
      const answer = live.lastAnswerInTurn;
      live.stopping = undefined;
      live.lastAnswerInTurn = undefined;
      live.activeTools.clear();
      live.liveReply = { active: false, text: "", thinking: "" };
      live.consumedSteps = 0;
      const claimed = live.claimed;
      live.claimed = new Set();
      if (reason.kind === "interrupted" || (reason.kind === "aborted" && reason.reason.kind === "disposed")) return;
      const settled: DshStoredMessage[] = [];
      if (!stopping) {
        for (const id of ids) {
          const row = getStoredMessage(state, live.meta.id, id);
          if (!row || hasEnded(row)) continue;
          const result = outcome(row, reason, answer, event.time);
          if (result) settled.push(result);
        }
        // DSH can return an unopened claim. A failed input must not wake again.
        live.queuedMessages = live.queuedMessages.filter(({ id }) => {
          const row = getStoredMessage(state, live.meta.id, id);
          if (!row) return true;
          if (!claimed.has(id) || reason.kind !== "error") return true;
          const result = outcome(row, reason, undefined, event.time);
          if (result) settled.push(result);
          return false;
        });
        const finished = new Set(settled.map((row) => row.id));
        for (const item of [...dshAgent.inbox.nextTurn, ...dshAgent.inbox.nextStep])
          if (finished.has(item.id)) dshAgent.inbox.remove(item.id);
      }
      if (!stopping && !settled.length) return;
      const prevSettlement = live.pendingSettlement ?? Promise.resolve();
      const settleTask = prevSettlement
        .catch(() => {})
        .then(async () => {
          if (stopping) {
            for (const row of await stopping) publishResult(state, live, row);
            return;
          }
          if (!settled.length || live.meta.deleted) return;
          await state.ctx.sessions.flush(dshAgent.session);
          await commitResults(state, live, settled);
          live.meta = { ...live.meta, updatedAt: Date.now() };
          await live.usageWrites;
          live.storageErrored = false;
          for (const row of settled) publishResult(state, live, row);
        })
        .catch(fail)
        .finally(() => {
          if (live.pendingSettlement === settleTask) {
            live.pendingSettlement = undefined;
            const buffered = live.bufferedEvents.splice(0);
            if (!live.storageErrored) {
              for (const ev of buffered) broadcast(live, ev);
            }
          }
        });
      live.pendingSettlement = settleTask;
    }
  });
}

export function reconcileInbox(state: DshRuntimeState): AgentSetup {
  return async (ctx, { inbox, session }) => {
    // DSH restores interrupted claims before setup. A fork also sees its inherited queue.
    const stale = [...inbox.nextTurn, ...inbox.nextStep].filter(({ id, source }) => {
      if (source.kind !== "fastagent-user") return source.kind === "fastagent-recovery";
      const row = getStoredMessage(state, session.id, id);
      return !row || hasEnded(row);
    });
    if (!stale.length) return;
    for (const item of stale) inbox.remove(item.id);
    await ctx.sessions.flush(session);
  };
}

export async function ensureDshAgent(state: DshRuntimeState, live: LiveSession): Promise<DshLoopAgent> {
  if (live.dshAgent !== undefined) return live.dshAgent;
  const effectiveModel = live.meta.model ?? state.options.model;
  const effectiveThinking = live.meta.thinkingLevel ?? state.options.thinkingLevel;
  const handle = await state.ctx.agents.resume({
    resumeSessionId: SessionId(live.meta.id),
    setup: reconcileInbox(state),
    agentOptions: makeAgentOptions(effectiveModel, effectiveThinking),
  });
  live.flushedCount = handle.agent.session.firstLiveSeq;
  live.dshHandle = handle;
  live.dshAgent = handle.agent;
  bindDshAgentEvents(state, live, handle.agent);
  applyScopedSettings(state, live);
  return handle.agent;
}
