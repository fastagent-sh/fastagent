/**
 * Cold-boot session/message restoration and SIGKILL crash recovery for `@fastagent-sh/harness-dsh`.
 */
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { MessageId } from "@fastagent-sh/client/agent-api";
import { ensureDshAgent, wakePendingInput } from "./event-bridge.ts";
import { userInput } from "./message-admission.ts";
import { recoveryEvidence } from "./projection.ts";
import {
  type DshRuntimeState,
  settleTurn,
  createLiveSession,
  indexMessage,
  readSessionRawEvents,
} from "./session-state.ts";
import type { DshStoredMessage } from "./types.ts";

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
    const unfinished = [...(allMessages.get(live.meta.id)?.values() ?? [])]
      .filter((m) => m.status === "running" || m.status === "queued")
      .toSorted((a, b) => a.order - b.order);
    if (!unfinished.length) continue;
    if (options.unfinished === "refuse") {
      throw new Error(
        `this instance has ${unfinished.length} unfinished message(s) from a stopped serve; start the serve (\`fastagent dev\` or \`fastagent start\`) to finish them`,
      );
    }
    const dshAgent = options.unfinished === "hold" ? undefined : await ensureDshAgent(state, live);
    const events = await readSessionRawEvents(state, live);
    const { confirmed, delivered, claimed } = recoveryEvidence(events, unfinished);
    for (const row of delivered.values()) indexMessage(state, row);
    if (!dshAgent) {
      for (const row of confirmed.values()) indexMessage(state, row);
      continue;
    }
    const remaining = unfinished.filter((row) => !confirmed.has(row.id));
    if (confirmed.size) await settleTurn(state, live, [...confirmed.values()]);
    if (!remaining.length) continue;
    const { inbox } = dshAgent;
    const pending = new Set(
      [...inbox.nextStep, ...inbox.nextTurn].flatMap(({ source }) =>
        source.kind === "fastagent-user" ? [source.messageId] : [],
      ),
    );
    // A running admission without a native user entry still needs its original first delivery.
    const first = delivered.size
      ? undefined
      : remaining.find((row) => row.status === "running" || (claimed.has(row.id) && row.whenBusy !== "steer"));
    const missingClaims = new Map<string, DshStoredMessage>();
    for (const row of remaining) {
      if (delivered.has(row.id) || row === first) continue;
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
    if (first) {
      // DSH claims next-step before next-turn. First delivery must precede later steering.
      live.activeTurnMessageIds.push(first.id);
      const steering = inbox.nextStep.filter(
        ({ source }) => source.kind === "fastagent-user" && !claimed.has(source.messageId),
      );
      for (const message of steering) inbox.remove(message.id);
      if (!pending.has(first.id)) inbox.prepend("next-turn", userInput(first));
      wakePendingInput(dshAgent);
      for (const message of steering) dshAgent.steer(message);
      continue;
    }
    if (delivered.size) {
      const messageIds = [...delivered.keys()];
      live.activeTurnMessageIds.push(...messageIds);
      inbox.prepend(
        "next-turn",
        createUserMessage({
          content: [{ type: "text", text: "" }],
          source: { kind: "fastagent-recovery", messageIds },
        }),
      );
    }
    wakePendingInput(dshAgent);
  }
}
