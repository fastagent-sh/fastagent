import type { Agent as NativeAgent } from "@deepseek-ai/dsh-agent";
import { createUserMessage, type UserMessage } from "@deepseek-ai/dsh-llm";
import { SessionId, SessionSeq, type SessionEvent } from "@deepseek-ai/dsh-session";
import { MessageId, agentError, hasEnded } from "@fastagent-sh/client/agent-api";
import { ensureDshAgent } from "./event-bridge.ts";
import { entryIdForSeq, outcome, projectSessionEvent } from "./projection.ts";
import {
  type DshRuntimeState,
  type LiveSession,
  createLiveSession,
  indexMessage,
  commitResults,
} from "./session-state.ts";
import type { DshStoredMessage } from "./types.ts";

function progress(events: readonly SessionEvent[], open: readonly DshStoredMessage[], limit: number | undefined) {
  const candidates = new Map(open.map((row) => [row.id, row]));
  const delivered = new Map<string, DshStoredMessage>();
  const confirmed = new Map<string, DshStoredMessage>();
  let owners = new Set<string>();
  let answer: DshStoredMessage["answer"];
  let response: { time: number; truncated: boolean } | undefined;
  let steps = 0;
  let awaitingFirstResponse = false;
  for (const event of events) {
    switch (event.type) {
      case "turn/start":
        owners = new Set();
        answer = undefined;
        break;
      case "user/message": {
        answer = undefined;
        const { id, source } = event.data;
        if (source.kind === "fastagent-recovery") {
          for (const original of source.messageIds) if (delivered.has(original)) owners.add(original);
          break;
        }
        const row = candidates.get(id);
        if (source.kind !== "fastagent-user" || !row) break;
        owners.add(id);
        if (!row.steerTarget && !steps) awaitingFirstResponse = true;
        delivered.set(id, { ...row, status: "running", entryId: entryIdForSeq(event.seq), updatedAt: event.time });
        break;
      }
      case "assistant/message": {
        if (!owners.size || event.data.interrupted) break;
        // A retry without a committed response is still the same logical step.
        steps++;
        awaitingFirstResponse = false;
        const projected = projectSessionEvent(event, new Map());
        response = { time: event.time, truncated: projected?.stop === "max_tokens" };
        answer =
          projected && !projected.hasToolCalls
            ? { entryId: projected.entry.id, text: projected.assistantText ?? "" }
            : undefined;
        break;
      }
      case "turn/end": {
        for (const id of owners) {
          const row = delivered.get(id);
          if (!row) continue;
          const result = outcome(row, event.data.reason, answer, event.time);
          if (!result) continue;
          confirmed.set(id, result);
          candidates.delete(id);
          delivered.delete(id);
        }
        if (!delivered.size) steps = 0;
        break;
      }
    }
  }
  // DSH can lose the turn trailer after committing a final text response.
  const pendingSteer = open.some((row) => row.steerTarget && delivered.has(row.steerTarget) && !delivered.has(row.id));
  if (answer && response && (!pendingSteer || (limit !== undefined && steps >= limit))) {
    for (const [id, row] of delivered) {
      confirmed.set(id, {
        ...row,
        status: response.truncated ? "incomplete" : "completed",
        answer,
        updatedAt: response.time,
      });
    }
    delivered.clear();
    steps = 0;
  }
  return { confirmed, delivered, steps, awaitingFirstResponse };
}

// Preserve the untouched suffix, including follow-ups behind an interrupted claim.
function align(agent: NativeAgent, lane: "next-step" | "next-turn", wanted: readonly UserMessage[]) {
  const actual = lane === "next-step" ? agent.inbox.nextStep : agent.inbox.nextTurn;
  if (actual.some((m) => m.source.kind !== "fastagent-user" && m.source.kind !== "fastagent-recovery"))
    throw agentError("unavailable", "Cannot reconcile an input owned by another integration.");
  let end = 0;
  while (end < Math.min(actual.length, wanted.length) && actual.at(-1 - end)?.id === wanted.at(-1 - end)?.id) end++;
  if (end !== actual.length || end !== wanted.length)
    agent.inbox.splice(lane, 0, actual.length - end, wanted.slice(0, wanted.length - end));
}

async function recover(state: DshRuntimeState, live: LiveSession, open: readonly DshStoredMessage[]) {
  const view = await state.ctx.sessionData.open(SessionId(live.meta.id), { mode: "read" });
  const inbox = view.getState("inbox");
  if (!inbox?.meta.registered || inbox.meta.error || view.persistedEventCount === undefined)
    throw agentError("unavailable", "Cannot verify the native Inbox.");
  const { confirmed, delivered, steps, awaitingFirstResponse } = progress(
    await view.readEvents(view.inheritedEventCount, view.persistedEventCount),
    open,
    live.meta.maxSteps ?? state.options.maxSteps,
  );
  const hold = state.options.unfinished === "hold";
  if (!hold && confirmed.size) await commitResults(state, live, [...confirmed.values()]);
  for (const row of [...confirmed.values(), ...delivered.values()]) indexMessage(state, row);
  const remaining = open.filter((row) => !confirmed.has(row.id));
  if (hold || !remaining.length) return;
  const agent = await ensureDshAgent(state, live);
  const original = (row: DshStoredMessage) => {
    const event = agent.session.eventAt(SessionSeq(row.inputSeq));
    const input = event?.type === "agent/inbox/spliced" ? event.data.inserted[0] : undefined;
    if (input?.id !== row.id || input.source.kind !== "fastagent-user")
      throw agentError("unavailable", "Cannot verify the original DSH input.");
    return input;
  };
  const pending = remaining.filter((row) => !delivered.has(row.id));
  // A steer left at the v1 step cap belongs to the next turn.
  const eligible = new Set(remaining.map((row) => row.id));
  const isSteering = (row: DshStoredMessage) => row.steerTarget !== undefined && eligible.has(row.steerTarget);
  const followups = pending.filter((row) => !isSteering(row));
  const byId = new Map(followups.map((row) => [row.id, row]));
  const nativeOrder = agent.inbox.nextTurn.flatMap((input) => byId.get(input.id) ?? []);
  // Missing claims can precede an intact suffix. At the cap DSH prepends steers before follow-ups.
  const ordered =
    nativeOrder.length === followups.length
      ? nativeOrder
      : followups.toSorted((a, b) => Number(!!b.steerTarget) - Number(!!a.steerTarget));
  const turns = ordered.map(original);
  const steering = pending.filter(isSteering);
  const target = turns[0]?.id;
  if (steering.some((row) => (delivered.size ? !delivered.has(row.steerTarget ?? "") : row.steerTarget !== target)))
    throw agentError("unavailable", "Cannot verify the original steering destination.");
  live.consumedSteps = steps;
  live.activeTurnMessageIds = [...delivered.keys()];
  live.queuedMessages = [...ordered, ...steering].map((row) => ({
    id: MessageId.make(row.id),
    mode: isSteering(row) ? "steer" : "queue",
  }));
  const deferred = steering.map(original);
  if (delivered.size) {
    turns.unshift(
      createUserMessage({ content: [], source: { kind: "fastagent-recovery", messageIds: [...delivered.keys()] } }),
    );
  }
  const defer = !delivered.size || awaitingFirstResponse;
  const first = turns[0]?.id;
  if (defer && first && deferred.length) {
    // DSH claims next-step before next-turn. Restore later steering only after its target is claimed.
    const remove = agent.ctx.on("agent/pre-step", async (payload, next) => {
      if (!payload.signal.aborted && payload.messages.some((m) => m.id === first)) {
        remove();
        agent.inbox.splice("next-step", 0, 0, deferred);
      }
      return next();
    });
  }
  align(agent, "next-step", defer ? [] : deferred);
  align(agent, "next-turn", turns);
  await state.ctx.sessions.flush(agent.session);
  agent.wake();
}

export async function restoreAndRecoverSessions(state: DshRuntimeState): Promise<void> {
  for (const meta of await state.store.listSessionMetas()) {
    state.nextSessionOrder = Math.max(state.nextSessionOrder, meta.order + 1);
    if (!meta.deleted) state.liveSessions.set(meta.id, createLiveSession(meta));
    else state.retired.set(meta.id, undefined);
  }
  for (const row of await state.store.listMessages())
    if (state.liveSessions.has(row.sessionId)) indexMessage(state, row);
  for (const live of state.liveSessions.values()) {
    const open = [...(state.allMessages.get(live.meta.id)?.values() ?? [])]
      .filter((row) => !hasEnded(row))
      .toSorted((a, b) => a.inputSeq - b.inputSeq);
    if (!open.length) continue;
    if (state.options.unfinished === "refuse")
      throw new Error(
        `this instance has ${open.length} unfinished message(s) from a stopped serve; start the serve (\`fastagent dev\` or \`fastagent start\`) to finish them`,
      );
    await recover(state, live, open);
  }
}
