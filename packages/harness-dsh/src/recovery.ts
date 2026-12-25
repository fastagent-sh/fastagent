/**
 * Cold-boot session/message restoration and SIGKILL crash recovery for `@fastagent-sh/harness-dsh`.
 */
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { MessageId } from "@fastagent-sh/client/agent-api";
import { ensureDshAgent, wakePendingInput } from "./event-bridge.ts";
import { recoveryEvidence } from "./projection.ts";
import { type DshRuntimeState, commitFlushedResults, createLiveSession, indexMessage } from "./session-state.ts";
import type { DshStoredMessage } from "./types.ts";
import { toDshBlocks } from "./validation.ts";

function userInput(row: DshStoredMessage) {
  return createUserMessage({
    content: toDshBlocks(row.modelContent),
    source: { kind: "fastagent-user", messageId: row.id, displayContent: row.displayContent },
  });
}

export async function restoreAndRecoverSessions(state: DshRuntimeState): Promise<void> {
  const { store, options, liveSessions, allMessages } = state;

  const storedMetas = (await store.listSessionMetas?.()) ?? [];
  for (const meta of storedMetas) {
    if (meta.order >= state.nextSessionOrder) state.nextSessionOrder = meta.order + 1;
    if (meta.deleted) continue;
    liveSessions.set(meta.id, createLiveSession(structuredClone(meta)));
  }

  for (const msg of (await store.listMessages?.()) ?? []) indexMessage(state, structuredClone(msg));

  for (const live of liveSessions.values()) {
    const sessionMsgs = [...(allMessages.get(live.meta.id)?.values() ?? [])].sort((a, b) => a.createdAt - b.createdAt);
    const unfinished = sessionMsgs.filter((m) => m.status === "running" || m.status === "queued");
    if (!unfinished.length) continue;
    if (options.unfinished === "refuse") {
      await state.ctx.fiber.dispose().catch(() => {});
      throw new Error(
        `this instance has ${unfinished.length} unfinished message(s) from a stopped serve; start the serve (\`fastagent dev\` or \`fastagent start\`) to finish them`,
      );
    }
    if (options.unfinished === "hold") continue;

    const dshAgent = await ensureDshAgent(state, live);
    const { session } = dshAgent;
    const { confirmed, inputs, claimed, canResume } = recoveryEvidence(
      session.snapshotEvents().slice(0, session.firstLiveSeq),
      unfinished,
    );
    if (confirmed.size) {
      live.pendingResults = new Map(confirmed);
      await commitFlushedResults(state, live);
    }
    const remaining = unfinished.filter((m) => !confirmed.has(m.id));
    if (!remaining.length) continue;
    if (!remaining.every(canResume)) {
      // A later submission must not wake an older copy of the refused work.
      const ids = new Set(remaining.map((m) => m.id));
      for (const item of [...dshAgent.inbox.nextStep, ...dshAgent.inbox.nextTurn]) {
        const { source } = item;
        if ((source.kind === "fastagent-user" || source.kind === "fastagent-recovery") && ids.has(source.messageId)) {
          dshAgent.inbox.remove(item.id);
        }
      }
      await state.ctx.sessions.flush(dshAgent.session);
      for (const row of remaining) {
        live.pendingResults.set(row.id, {
          ...row,
          status: "failed",
          updatedAt: Date.now(),
          error: {
            code: "unconfirmed",
            message:
              "Recovery stopped because earlier actions may have run. Check external state before submitting new work.",
            retryable: false,
          },
        });
      }
      await commitFlushedResults(state, live);
      continue;
    }
    const { inbox } = dshAgent;
    const pending = new Set(
      [...inbox.nextStep, ...inbox.nextTurn].flatMap(({ source }) =>
        source.kind === "fastagent-user" ? [source.messageId] : [],
      ),
    );
    const groups = Map.groupBy(remaining, (m) => m.status === "running" || inputs.has(m.id));
    const running = groups.get(true) ?? [];
    const missingClaims = new Map<string, DshStoredMessage>();
    for (const row of groups.get(false) ?? []) {
      const steer = row.whenBusy === "steer";
      live.queuedMessages.push({ id: MessageId.make(row.id), mode: steer ? "steer" : "queue" });
      if (pending.has(row.id)) continue;
      if (claimed.has(row.id)) missingClaims.set(row.id, row);
      else inbox.append(steer ? "next-step" : "next-turn", userInput(row));
    }
    // DSH removes claims before pre-step. Restore them ahead of the untouched suffix in native claim order.
    for (const id of [...claimed].toReversed()) {
      const row = missingClaims.get(id);
      if (row) inbox.prepend(row.whenBusy === "steer" ? "next-step" : "next-turn", userInput(row));
    }
    const target = running[0];
    if (target) {
      live.activeTurnMessageIds.push(...running.map((m) => m.id));
      if (!inputs.has(target.id)) {
        // DSH claims next-step before next-turn. First delivery must precede later steering.
        const steering = inbox.splice("next-step", 0, inbox.nextStep.length, []);
        inbox.prepend("next-turn", userInput(target));
        wakePendingInput(dshAgent);
        for (const message of steering) dshAgent.steer(message);
        continue;
      }
      inbox.prepend(
        "next-turn",
        createUserMessage({
          content: [{ type: "text", text: "" }],
          source: { kind: "fastagent-recovery", messageId: target.id },
        }),
      );
    }
    wakePendingInput(dshAgent);
  }
}
