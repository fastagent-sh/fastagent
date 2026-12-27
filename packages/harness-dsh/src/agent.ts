/**
 * Live FastAgent runtime over DeepSeek Harness (`@deepseek-ai/dsh`).
 * Bootstraps the isolated Cordis `Context` with core DSH plugins, delegates session state,
 * event bridging, and crash recovery to sibling modules, and exposes the `DshAgent` API.
 */
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isAbsolute } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import { type Agent as DshLoopAgent, AgentRegistry } from "@deepseek-ai/dsh-agent";
import { AgentLoop } from "@deepseek-ai/dsh-agent-loop";
import * as LlmRetry from "@deepseek-ai/dsh-llm-retry";
import { LlmRuntime } from "@deepseek-ai/dsh-llm";
import { ManualCompactionError } from "@deepseek-ai/dsh-compaction";
import BasicCompactionEngine from "@deepseek-ai/dsh-compaction-basic";
import TokenMeter from "@deepseek-ai/dsh-token-meter";

import {
  type SessionEvent as DshSessionEventRecord,
  SessionId,
  SessionLogOffset,
  SessionSeq,
  buildForkSeed,
} from "@deepseek-ai/dsh-session";
import * as SessionCheckpointPolicy from "@deepseek-ai/dsh-session-checkpoint-policy";
import PersistedSessionDataService from "@deepseek-ai/dsh-session-data-persisted";
import SessionStore from "@deepseek-ai/dsh-session-store";
import { SessionProjectionRegistry } from "@deepseek-ai/dsh-session-projection";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";
import * as NativeToolRegistry from "@deepseek-ai/dsh-tool-registry-native";
import { ToolsService } from "@deepseek-ai/dsh-tools";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
  AgentError,
  type AgentErrorData,
  type AgentInfo,
  CompactOptions,
  CreateSessionOptions,
  type EntriesOptions,
  type Entry,
  LIMITS,
  ListOptions,
  type Message,
  MessageKey,
  type MessageStreamEvent,
  type Page,
  ResolveInterruptRequest,
  type SendRequest,
  type Session,
  SessionChanges,
  type SessionEvent,
  type Usage,
  Wait,
  agentError,
  decodeRequest,
  hasEnded,
} from "@fastagent-sh/client/agent-api";
import {
  type PortableTool,
  type SandboxSession,
  type HarnessSelection,
  buildSandboxCodingTools,
  createEventChannel,
  defaultSandboxProvider,
  resolveEnabledCodingTools,
} from "@fastagent-sh/fastagent/harness";
import { applyScopedSettings, bindDshAgentEvents, ensureDshAgent, reconcileInbox } from "./event-bridge.ts";
import { PiAiModelsAdapter } from "./llm-pi-ai.ts";
import { admitMessage, waitForMessage } from "./message-admission.ts";
import { MemoryDshEventStore, createDshPersistencePlugin } from "./persistence.ts";
import {
  accountForEvent,
  deriveContextUsage,
  emptyUsage,
  mergeUsages,
  paginateEntries,
  projectSessionLog,
  seqForEntryId,
} from "./projection.ts";
import { restoreAndRecoverSessions } from "./recovery.ts";
import {
  type DshRuntimeState,
  type LiveSession,
  type SequencedEvent,
  broadcast,
  buildSessionSnapshot,
  buildSessionSnapshotFromEvents,
  createLiveSession,
  failSessionWatchersAndWaiters,
  getStoredMessage,
  commitResults,
  publishResult,
  commitSettings,
  canDispatch,
  changeSession,
  pushStateSnapshot,
  storageFailure,
  failures,
  readSessionRawEvents,
  requireSession,
} from "./session-state.ts";
import { leavableIterator, messageStream } from "@fastagent-sh/client/stream";
import { bridgeDshRuntimeTool, validateFastAgentTool } from "./tools.ts";
import type { DshAgent, DshEventStoreBackend, DshHarnessOptions, DshStoredMessage, DshStoredSession } from "./types.ts";
import { makeAgentOptions } from "./validation.ts";

/**
 * Open a FastAgent instance on the DSH harness.
 * Validates `name`, `workdir`, `sandbox` policy, and bridged `tools` fail-fast before booting Cordis.
 * @public
 */
export async function openDshAgent(options: DshHarnessOptions): Promise<DshAgent> {
  return openBoundDshAgent(options);
}

export async function openBoundDshAgent(options: DshHarnessOptions, selection?: HarnessSelection): Promise<DshAgent> {
  if (!options.name || options.name.trim() === "") {
    throw new AgentError({ code: "invalid_request", message: "DSH agent name must be non-empty", retryable: false });
  }
  if (!isAbsolute(options.workdir)) {
    throw new AgentError({
      code: "invalid_request",
      message: `DSH workdir must be an absolute path, got ${JSON.stringify(options.workdir)}`,
      retryable: false,
    });
  }
  if (options.maxSteps !== undefined && (!Number.isInteger(options.maxSteps) || options.maxSteps < 1)) {
    throw agentError("invalid_request", `DSH maxSteps must be a positive integer, got ${String(options.maxSteps)}`);
  }
  if (options.ptc !== undefined) {
    if ("bun" in process.versions) throw agentError("invalid_request", "dshPtc requires Node.js.");
    if (
      options.sandboxProvider ||
      selection?.sandboxProvider ||
      selection?.sandboxProviderInstance ||
      (!selection && options.sandboxSession)
    )
      throw agentError("invalid_request", "DSH PTC requires a local workspace without a custom sandbox provider.");
    if (!Array.isArray(options.ptc)) throw agentError("invalid_request", "DSH PTC requires a tool list.");
  }
  const sandboxMode = options.sandbox ?? (options.sandboxProvider !== undefined ? "workspace" : "off");
  if (sandboxMode !== "off" && sandboxMode !== "workspace" && sandboxMode !== "read-only") {
    throw agentError("invalid_request", `invalid sandbox mode: ${String(sandboxMode)}`);
  }
  for (const extraPath of options.extraReadablePaths ?? []) {
    if (!isAbsolute(extraPath)) {
      throw agentError("invalid_request", `DSH extraReadablePaths must be absolute, got ${JSON.stringify(extraPath)}`);
    }
  }
  let enabledCodingTools: readonly ("read" | "write" | "edit" | "bash")[];
  try {
    enabledCodingTools = resolveEnabledCodingTools(options.codingTools);
  } catch (error) {
    throw agentError("invalid_request", error instanceof Error ? error.message : String(error));
  }
  const userTools = options.tools ?? [];
  for (const tool of userTools) validateFastAgentTool(tool);
  const codingToolNames = new Set<string>(enabledCodingTools);
  for (const tool of userTools) {
    if (codingToolNames.has(tool.name)) {
      throw agentError("invalid_request", `duplicate tool name "${tool.name}" conflicts with built-in coding tool`);
    }
  }

  const store: DshEventStoreBackend = options.storage ?? new MemoryDshEventStore();
  const commandsOf = () => options.commands?.() ?? [];
  const ctx = new Context();
  const registerUsage = () =>
    ctx.sessionData.register({ key: "fastagent.usage", init: emptyUsage, apply: accountForEvent });
  let usage: Awaited<ReturnType<typeof registerUsage>>;
  const state: DshRuntimeState = {
    retired: new Map(),
    usageOf: (agent) => usage.stateOf(agent.session),
    options,
    ctx,
    store,
    liveSessions: new Map<string, LiveSession>(),
    allMessages: new Map<string, Map<string, DshStoredMessage>>(),
    messagesByKey: new Map<string, Map<string, string>>(),
    nextSessionOrder: 1,
    closing: false,
  };

  let ownedSandboxSession: SandboxSession | undefined;
  let activeSandboxSession = options.sandboxSession;
  if (activeSandboxSession === undefined && enabledCodingTools.length > 0) {
    ownedSandboxSession = await (options.sandboxProvider ?? defaultSandboxProvider()).open({
      instanceName: options.name,
      workdir: options.workdir,
      mode: sandboxMode,
      ...(options.protectedPaths === undefined ? {} : { protectedPaths: options.protectedPaths }),
      ...(options.extraReadablePaths === undefined ? {} : { extraReadableRoots: options.extraReadablePaths }),
      requiresShell: codingToolNames.has("bash"),
    });
    activeSandboxSession = ownedSandboxSession;
  }

  const builtInCodingTools =
    activeSandboxSession === undefined
      ? []
      : buildSandboxCodingTools(enabledCodingTools, {
          session: activeSandboxSession,
          ...(options.env !== undefined ? { env: options.env } : {}),
        });
  const toolsList: PortableTool[] = [...builtInCodingTools, ...userTools];

  try {
    await ctx.plugin(SessionStore);
    await ctx.plugin(
      createDshPersistencePlugin(
        store,
        (id) => state.liveSessions.get(id)?.admission?.row,
        (id, count) => {
          const live = state.liveSessions.get(id);
          if (live) live.flushedCount = Math.max(count, live.flushedCount);
        },
        (sessionId, error, lost) => failSessionWatchersAndWaiters(state.liveSessions, sessionId, error, lost),
      ),
    );
    await ctx.plugin(PersistedSessionDataService);
    usage = await registerUsage();
    await ctx.plugin(SessionProjectionRegistry);
    await ctx.plugin(LlmRuntime);
    await ctx.plugin(TokenMeter);
    const compaction = await ctx.plugin(BasicCompactionEngine, { auto: false, maxSummaryOmissions: 0, quoteTokens: 0 });
    await ctx.plugin(ToolsService);
    await ctx.plugin(NativeToolRegistry);
    await ctx.plugin(SystemPrompt);
    await ctx.plugin(AgentRegistry);
    await ctx.plugin(AgentLoop, {});
    if (!ctx.get("sessionPersistence") || !ctx.get("agentLoop")) {
      throw agentError("unavailable", "DSH session persistence and agent loop must be active.");
    }

    const policy = await ctx.plugin(SessionCheckpointPolicy);
    // Cordis exposes FiberState as a type-only const enum; awaiting a pending plugin does not activate it.
    const active = 2;
    const retry = await ctx.plugin(LlmRetry);
    if (compaction.state !== active) throw agentError("unavailable", "The DSH compaction service is inactive.");
    if (retry.state !== active) throw agentError("unavailable", "The DSH retry policy is inactive.");
    if (policy.state !== active) throw agentError("unavailable", "The DSH checkpoint policy is inactive.");

    if (options.systemPrompt !== undefined) {
      const prompt = options.systemPrompt;
      if (typeof prompt === "function" || prompt.length > 0) {
        ctx.systemPrompt.section({
          name: "fastagent-system",
          order: 10,
          text: typeof prompt === "function" ? () => prompt() ?? "" : prompt,
          interpolate: false,
        });
      }
    }

    if (options.models !== undefined) {
      const providerIds = options.models.getProviders().map((provider) => provider.id);
      if (providerIds.length > 0) {
        const adapter = new PiAiModelsAdapter(options.models, {
          ...(options.retry && { retry: options.retry }),
          compactionInstructions: (id, provider, model) => {
            const live = state.liveSessions.get(id);
            const selected = live?.meta.model ?? options.model;
            if (
              !live?.compaction ||
              !canDispatch(live) ||
              selected?.provider !== provider ||
              selected.modelId !== model
            )
              throw agentError("conflict", "The summary route is not current.");
            return live.compaction.instructions;
          },
          canDispatch: (id) => canDispatch(state.liveSessions.get(id)),
          instructions: (id) => state.liveSessions.get(id)?.stepInstructions,
          resolveAttachment: async (sessionId, ref) => store.getAttachment?.(sessionId, ref),
          ...(options.telemetry !== undefined ? { telemetry: options.telemetry } : {}),
        });
        ctx.llm.registerAdapter(providerIds, adapter);
      }
    }

    const toolRuntime = {
      toolsByName: new Map(toolsList.map((tool) => [tool.name, tool])),
      canExecute: (sessionId: string, name: string) => {
        const session = state.liveSessions.get(sessionId);
        return canDispatch(session) && (session.meta.tools?.includes(name) ?? true);
      },
      ...(options.telemetry !== undefined ? { telemetry: options.telemetry } : {}),
      onProgress: (progress: { sessionId: string; toolCallId: string; text: string; output?: string }) => {
        const live = state.liveSessions.get(progress.sessionId);
        if (live === undefined) return;
        const active = live.activeTools.get(progress.toolCallId);
        if (active === undefined) return;
        live.activeTools.set(progress.toolCallId, { ...active, progress: progress.text });
        broadcast(live, {
          type: "tool_progress",
          toolCallId: progress.toolCallId,
          text: progress.text,
          ...(progress.output !== undefined ? { output: progress.output } : {}),
        });
      },
    };

    const definitions = toolsList.map((tool) => bridgeDshRuntimeTool(tool, toolRuntime));
    for (const definition of definitions) ctx.tools.register(definition);
    if (options.ptc) {
      const names = new Set(options.ptc);
      const bindings = definitions.filter((t) => names.has(t.name) && !codingToolNames.has(t.name));
      if (
        !names.size ||
        names.size !== options.ptc.length ||
        ctx.tools.get("batch") !== undefined ||
        names.size !== bindings.length ||
        userTools.some((t) => names.has(t.name) && t.requiresApproval !== undefined)
      )
        throw agentError("invalid_request", "DSH PTC requires registered non-interactive tools.");
      const { installPtc } = await import("./ptc.ts");
      await installPtc(ctx, options.workdir, bindings);
    }

    await restoreAndRecoverSessions(state);
  } catch (error) {
    await Promise.resolve(ownedSandboxSession?.close()).catch(() => undefined);
    await ctx.fiber.dispose().catch(() => undefined);
    throw error;
  }

  const getSessionEntries = async (live: LiveSession): Promise<Entry[]> => {
    const rawEvents = await readSessionRawEvents(state, live);
    return projectSessionLog(rawEvents).map((item) => item.entry);
  };

  const sessionUsage = async (live: LiveSession) =>
    usage.stateOf(live.dshAgent?.session ?? (await ctx.sessionData.open(SessionId(live.meta.id), { mode: "read" })));
  const agent: DshAgent = {
    async info(): Promise<AgentInfo> {
      const availableModels = options.models !== undefined ? await options.models.getAvailable() : [];
      const modelsList = availableModels.map((model) => ({
        provider: model.provider,
        modelId: model.id,
        ...(model.name ? { name: model.name } : {}),
        ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
        thinkingLevels: getSupportedThinkingLevels(model),
      }));
      return {
        name: options.name,
        agent: {
          name: options.agent?.name ?? options.name,
          ...(options.agent?.description !== undefined ? { description: options.agent.description } : {}),
        },
        ...(options.starters !== undefined ? { starters: [...options.starters] } : {}),
        commands: commandsOf().map((cmd) => ({
          name: cmd.name,
          ...(cmd.description !== undefined ? { description: cmd.description } : {}),
        })),
        tools: ctx.tools.getAll().map((tool) => ({
          name: tool.name,
          ...(tool.description ? { description: tool.description } : {}),
        })),
        models: modelsList,
        ...(options.model !== undefined ? { defaultModel: options.model } : {}),
        ...(options.unusableDefault !== undefined ? { unusableDefault: options.unusableDefault } : {}),
        ...(options.layers !== undefined && options.layers.length > 0 ? { layers: [...options.layers] } : {}),
      };
    },

    async usage(): Promise<Usage> {
      const sessions = [...state.liveSessions.values()].filter((live) => !live.meta.deleted);
      const totals: Usage[] = [];
      for (const [id, cached] of [...state.retired]) {
        const value = cached ?? usage.stateOf(await ctx.sessionData.open(SessionId(id), { mode: "read" }));
        state.retired.set(id, value);
        totals.push(value);
      }
      for (const live of sessions) totals.push(await sessionUsage(live));
      return mergeUsages(totals);
    },

    sessions: {
      async create(createOptions: CreateSessionOptions = {}): Promise<Session> {
        const decoded = decodeRequest(CreateSessionOptions, createOptions, "sessions.create");
        const { title, thinkingLevel } = decoded;
        if (decoded.tools !== undefined) {
          const invalid = decoded.tools.filter((name) => !ctx.tools.get(name));
          if (invalid.length > 0) {
            throw agentError("invalid_request", `unknown tools: ${invalid.join(", ")}`, { tools: invalid });
          }
        }

        const sessionId = randomUUID();
        const now = Date.now();
        let seed: readonly DshSessionEventRecord[] | undefined;
        let inheritedEventCount: SessionLogOffset | undefined;
        let inheritedEntryCount = 0;
        let inheritedContextUsage: { readonly tokens: number; readonly contextWindow?: number } | undefined;
        let inheritedMaxSteps: number | undefined;
        let parentSession: ReturnType<typeof SessionId> | undefined;

        if (decoded.forkFrom !== undefined) {
          const sourceLive = requireSession(state, decoded.forkFrom.sessionId);
          inheritedMaxSteps = sourceLive.meta.maxSteps;
          const sourceEvents = await readSessionRawEvents(state, sourceLive);
          let cutSeq: number;
          if (decoded.forkFrom.entryId !== undefined) {
            const targetSeq = seqForEntryId(decoded.forkFrom.entryId);
            if (targetSeq === undefined || targetSeq >= sourceEvents.length) {
              throw agentError("not_found", `entry "${decoded.forkFrom.entryId}" not found`);
            }
            cutSeq = targetSeq;
          } else {
            cutSeq = sourceEvents.length - 1;
          }
          if (cutSeq >= 0) {
            seed = buildForkSeed(sourceEvents, SessionSeq(cutSeq));
            inheritedEventCount = SessionLogOffset(cutSeq + 1);
            inheritedEntryCount = projectSessionLog(sourceEvents.slice(0, cutSeq + 1)).length;
            inheritedContextUsage = deriveContextUsage(
              sourceEvents.slice(0, cutSeq + 1),
              options.models,
              sourceLive.meta.inheritedContextUsage,
            );
            parentSession = SessionId(sourceLive.meta.id);
          }
        }

        const effectiveMaxSteps = decoded.maxSteps ?? inheritedMaxSteps;
        const meta: DshStoredSession = {
          id: sessionId,
          createdAt: now,
          updatedAt: now,
          order: state.nextSessionOrder++,
          deleted: false,
          ...(title !== undefined ? { title } : {}),
          ...(decoded.model !== undefined ? { model: decoded.model } : {}),
          ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
          ...(decoded.instructions !== undefined ? { instructions: decoded.instructions } : {}),
          ...(decoded.tools !== undefined ? { tools: [...decoded.tools] } : {}),
          ...(effectiveMaxSteps !== undefined ? { maxSteps: effectiveMaxSteps } : {}),
          inheritedEntryCount,
          ...(inheritedContextUsage !== undefined ? { inheritedContextUsage } : {}),
        };

        const effectiveModel = meta.model ?? options.model;
        const effectiveThinking = meta.thinkingLevel ?? options.thinkingLevel;
        try {
          const data = await ctx.sessionData.create(
            SessionId(sessionId),
            {
              cwd: options.workdir,
              ...(parentSession !== undefined ? { parentSession, isSeeded: true } : {}),
            },
            {
              ...(seed !== undefined ? { seed } : {}),
              ...(inheritedEventCount !== undefined ? { inheritedEventCount } : {}),
            },
          );
          const handle = await ctx.agents.createFromData(data, {
            setup: reconcileInbox(state),
            agentOptions: makeAgentOptions(effectiveModel, effectiveThinking),
          });
          try {
            const live = createLiveSession(meta, handle);
            bindDshAgentEvents(state, live, handle.agent);
            applyScopedSettings(state, live);
            if (!(await ctx.sessions.flush(handle.agent.session))) throw new Error("No DSH checkpoint participant");
            try {
              await store.putSessionMeta(meta);
            } catch (error) {
              failures.publish({ sessionId, error });
              if (!isDeepStrictEqual(await store.getSessionMeta(sessionId), meta)) throw error;
            }
            state.liveSessions.set(sessionId, live);
            return buildSessionSnapshot(state, live);
          } catch (error) {
            await handle.dispose().catch((cause: unknown) => failures.publish({ sessionId, error: cause }));
            throw error;
          }
        } catch (error) {
          failures.publish({ sessionId, error });
          if (error instanceof AgentError) throw error;
          throw agentError("unconfirmed", storageFailure.message, { sessionId });
        }
      },

      async get(sessionId: string): Promise<Session> {
        return buildSessionSnapshot(state, requireSession(state, sessionId));
      },

      async list(listOptions: ListOptions = {}): Promise<Page<Session>> {
        const decoded = decodeRequest(ListOptions, listOptions, "sessions.list");
        const limit = decoded.limit ?? LIMITS.pageDefault;
        const ordered = [...state.liveSessions.values()]
          .filter((live) => !live.meta.deleted)
          .sort((a, b) => b.meta.order - a.meta.order);
        let start = 0;
        if (decoded.after !== undefined) {
          const idx = ordered.findIndex((live) => live.meta.id === decoded.after);
          if (idx === -1) throw agentError("not_found", `unknown session cursor "${decoded.after}"`);
          start = idx + 1;
        }
        const slice = ordered.slice(start, start + limit);
        const data = await Promise.all(slice.map((live) => buildSessionSnapshot(state, live)));
        const hasNext = start + slice.length < ordered.length;
        return {
          data,
          ...(hasNext && data.at(-1) !== undefined ? { next: (data.at(-1) as Session).id } : {}),
        };
      },

      async update(sessionId: string, changes: SessionChanges): Promise<Session> {
        const decoded = decodeRequest(SessionChanges, changes, "sessions.update");
        const live = requireSession(state, sessionId);
        const keys = Object.keys(decoded).filter((k) => decoded[k as keyof SessionChanges] !== undefined);
        if (keys.length === 0) {
          throw agentError("invalid_request", "update requires at least one field");
        }
        const invalid = decoded.tools?.filter((name) => !ctx.tools.get(name)) ?? [];
        if (invalid.length)
          throw agentError("invalid_request", `unknown tools: ${invalid.join(", ")}`, { tools: invalid });
        return changeSession(state, live, async () => {
          const updatedAt = Date.now();
          await commitSettings(state, live, (current) => {
            const next = { ...current, updatedAt };
            if (decoded.title === null) delete next.title;
            else if (decoded.title !== undefined) next.title = decoded.title;
            if (decoded.model === null) delete next.model;
            else if (decoded.model !== undefined) next.model = decoded.model;
            if (decoded.thinkingLevel === null) delete next.thinkingLevel;
            else if (decoded.thinkingLevel !== undefined) next.thinkingLevel = decoded.thinkingLevel;
            if (decoded.instructions === null) delete next.instructions;
            else if (decoded.instructions !== undefined) next.instructions = decoded.instructions;
            if (decoded.tools === null) delete next.tools;
            else if (decoded.tools !== undefined) next.tools = decoded.tools;
            if (decoded.maxSteps === null) delete next.maxSteps;
            else if (decoded.maxSteps !== undefined) next.maxSteps = decoded.maxSteps;
            return next;
          });
          applyScopedSettings(state, live);
          const snapshot = await buildSessionSnapshot(state, live);
          broadcast(live, { type: "state", session: snapshot });
          return snapshot;
        });
      },

      async delete(sessionId: string): Promise<void> {
        const live = requireSession(state, sessionId);
        return changeSession(state, live, async () => {
          const updatedAt = Date.now();
          live.retiring = true;
          try {
            await commitSettings(state, live, (current) => ({ ...current, deleted: true, updatedAt }));
          } finally {
            live.retiring = false;
          }
          state.retired.set(sessionId, undefined);
          live.dshAgent?.cancel({ kind: "user" });
          const deletedError: AgentErrorData = {
            code: "not_found",
            message: `session "${sessionId}" deleted`,
            retryable: false,
          };
          const seq = ++live.eventSeq;
          for (const watcher of [...live.watchers]) {
            watcher.push({ seq, event: { type: "stream_error", error: deletedError } });
            watcher.end();
          }
          live.watchers.clear();
          const deleteRejection = agentError("not_found", `session "${sessionId}" deleted`);
          for (const waiterSet of live.waiters.values()) {
            for (const waiter of [...waiterSet]) waiter.reject(deleteRejection);
            waiterSet.clear();
          }
          live.waiters.clear();
          live.toolsDisposer?.();
          await live.dshHandle?.dispose();
          await live.pendingSettlement;
          state.liveSessions.delete(sessionId);
        });
      },

      async entries(sessionId: string, entriesOptions?: EntriesOptions): Promise<Page<Entry>> {
        const live = requireSession(state, sessionId);
        const all = await getSessionEntries(live);
        return paginateEntries(all, entriesOptions);
      },

      async attachment(sessionId: string, ref: string): Promise<{ mimeType: string; data: Uint8Array }> {
        requireSession(state, sessionId);
        const found = await store.getAttachment?.(sessionId, ref);
        if (found === undefined || found.sessionId !== sessionId) {
          throw agentError("not_found", `attachment "${ref}" not found`);
        }
        return { mimeType: found.mimeType, data: found.data };
      },

      async cancel(sessionId: string): Promise<{ stopped: string[] }> {
        const live = requireSession(state, sessionId);
        return changeSession(state, live, async () => {
          if (live.writerLost) throw agentError("unconfirmed", storageFailure.message, { sessionId });
          const active = [...live.activeTurnMessageIds];
          const queued = live.queuedMessages.map((q) => q.id);
          const stopped = [...active, ...queued];
          const targets = live.stopping ? queued : stopped;
          if (!targets.length) {
            if (live.compaction) live.dshAgent?.cancel({ kind: "user" });
            return { stopped };
          }
          const updatedAt = Date.now();
          const rows = targets.map((id): DshStoredMessage => {
            const row = getStoredMessage(state, sessionId, id);
            if (!row || hasEnded(row))
              throw agentError("conflict", "Message already settled.", { sessionId, messageId: id });
            const { entryId, ...message } = row;
            const seq = entryId === undefined ? undefined : seqForEntryId(entryId);
            return {
              ...message,
              status: "canceled",
              updatedAt,
              ...(seq !== undefined && seq < live.flushedCount && { entryId }),
            };
          });
          if (!live.dshAgent) throw agentError("unavailable", "The session is not active.", { sessionId });
          const boundary = rows.length - queued.length;
          const agent = live.dshAgent;
          // A native user abort is irreversible evidence. Only emit it after the whole stop commits.
          const commit = commitResults(state, live, rows).then(
            () => {
              agent.cancel({ kind: "user" });
              live.queuedMessages = [];
              return rows.slice(0, boundary);
            },
            (error) => {
              agent.cancel({ kind: "disposed" }, { keepInbox: true });
              throw error;
            },
          );
          if (boundary) live.stopping = commit;
          await commit;
          for (const row of rows.slice(boundary)) publishResult(state, live, row);
          return { stopped };
        });
      },

      async compact(sessionId: string, compactOptions?: { instructions?: string }): Promise<void> {
        const decoded = decodeRequest(CompactOptions, compactOptions ?? {}, "sessions.compact");
        const live = requireSession(state, sessionId);
        const { task } = await changeSession(state, live, async () => {
          if (live.writerLost) throw agentError("unavailable", storageFailure.message, { sessionId });
          if (live.compaction) throw agentError("busy", "The session is already compacting.");
          const dshAgent = await ensureDshAgent(state, live);
          if (dshAgent.status === "running" || live.pendingSettlement)
            throw agentError("busy", "The session is running. Compact it when idle.");
          live.compaction = decoded;
          broadcast(live, { type: "compaction_started", trigger: "manual" });
          return { task: ctx.compaction.compactNow(dshAgent, new AbortController().signal) };
        });
        try {
          const result = await task;
          if (!result) throw agentError("conflict", "There is no answered history to compact.", { sessionId });
        } catch (error) {
          failures.publish({ sessionId, error });
          const failure = compactionFailure(error, sessionId);
          broadcast(live, { type: "compaction_failed", error: failure.message });
          throw failure;
        } finally {
          live.compaction = undefined;
          await pushStateSnapshot(state, live);
        }
      },

      events(sessionId: string, eventOptions?: { after?: string; signal?: AbortSignal }): AsyncIterable<SessionEvent> {
        let cleanup = () => {};
        async function* stream(): AsyncGenerator<SessionEvent> {
          const live = requireSession(state, sessionId);
          const { watcher, iterable } = createEventChannel<SequencedEvent>(() => {
            live.watchers.delete(watcher);
          });
          live.watchers.add(watcher);
          cleanup = () => {
            live.watchers.delete(watcher);
            watcher.end();
          };

          try {
            if (live.pendingSettlement !== undefined) {
              await live.pendingSettlement.catch(() => {});
            }
            let rawEvents: readonly DshSessionEventRecord[];
            if (live.dshAgent !== undefined) {
              rawEvents = live.dshAgent.session.snapshotEvents();
            } else {
              rawEvents = await readSessionRawEvents(state, live);
              const resumed = live.dshAgent as DshLoopAgent | undefined;
              if (resumed !== undefined) {
                rawEvents = resumed.session.snapshotEvents();
              }
            }
            const watermark = live.eventSeq;
            const all = projectSessionLog(rawEvents).map((item) => item.entry);
            let replay: Entry[] = [];
            if (eventOptions?.after === "start") {
              replay = all;
            } else if (eventOptions?.after !== undefined) {
              const idx = all.findIndex((entry) => entry.id === eventOptions.after);
              if (idx === -1) {
                throw agentError("not_found", `unknown entry cursor "${eventOptions.after}"`);
              }
              replay = all.slice(idx + 1);
            }
            const replayedIds = new Set(replay.map((entry) => entry.id));
            const snapshot = buildSessionSnapshotFromEvents(state, live, rawEvents);

            for (const entry of replay) {
              yield { type: "entry", entry };
            }
            yield { type: "state", session: snapshot };
            if (live.writerLost) {
              yield { type: "stream_error", error: storageFailure };
              return;
            }

            for await (const item of iterable) {
              if (item.event.type !== "stream_error" && item.seq <= watermark) continue;
              if (item.event.type === "entry" && replayedIds.has(item.event.entry.id)) continue;
              yield item.event;
            }
          } finally {
            cleanup();
          }
        }

        return {
          [Symbol.asyncIterator]: () => leavableIterator(stream(), () => cleanup(), eventOptions?.signal),
        };
      },
    },

    messages: {
      async send(request: SendRequest, sendOptions?: { wait?: number; signal?: AbortSignal }): Promise<Message> {
        const wait = sendOptions?.wait === undefined ? undefined : decodeRequest(Wait, sendOptions.wait, "wait");
        if (sendOptions?.signal?.aborted) throw sendOptions.signal.reason;
        const { message } = await admitMessage(state, request, commandsOf());
        const live = state.liveSessions.get(message.sessionId);
        if (live === undefined) return message;
        return waitForMessage(state, live, message.id, wait, sendOptions?.signal);
      },

      stream(request: SendRequest, streamOptions?: { signal?: AbortSignal }): AsyncIterable<MessageStreamEvent> {
        return messageStream(
          {
            events: (sessionId, after) => agent.sessions.events(sessionId, after === undefined ? undefined : { after }),
            admit: (req) => admitMessage(state, req, commandsOf()),
            get: (sessionId, messageId) => agent.messages.get({ sessionId, messageId }),
            entry: async (sessionId, entryId) => {
              const live = requireSession(state, sessionId);
              const all = await getSessionEntries(live);
              const found = all.find((entry) => entry.id === entryId);
              if (found === undefined) throw agentError("not_found", `entry "${entryId}" not found`);
              return found;
            },
            entries: (sessionId, opts) => agent.sessions.entries(sessionId, opts),
          },
          request,
          streamOptions?.signal,
        );
      },

      async get(key: MessageKey, getOptions?: { wait?: number; signal?: AbortSignal }): Promise<Message> {
        const decodedKey = decodeRequest(MessageKey, key, "messages.get");
        const wait = getOptions?.wait === undefined ? undefined : decodeRequest(Wait, getOptions.wait, "wait");
        if (getOptions?.signal?.aborted) throw getOptions.signal.reason;
        const live = requireSession(state, decodedKey.sessionId);
        const messageId =
          "messageId" in decodedKey
            ? decodedKey.messageId
            : state.messagesByKey.get(live.meta.id)?.get(decodedKey.idempotencyKey);
        if (messageId === undefined || getStoredMessage(state, live.meta.id, messageId) === undefined) {
          const pending = live.uncertain;
          if (
            pending &&
            ("messageId" in decodedKey
              ? pending.id === messageId
              : pending.idempotencyKey === decodedKey.idempotencyKey)
          )
            throw agentError("unconfirmed", storageFailure.message, {
              sessionId: pending.sessionId,
              messageId: pending.id,
            });
          throw agentError("not_found", "message not found");
        }
        return waitForMessage(state, live, messageId, wait, getOptions?.signal);
      },

      async resolve(rawRequest): Promise<Message> {
        const decoded = decodeRequest(ResolveInterruptRequest, rawRequest, "messages.resolve");
        requireSession(state, decoded.sessionId);
        throw agentError("not_found", `interrupt "${decoded.interruptId}" not found`);
      },
    },

    busy(): boolean {
      for (const live of state.liveSessions.values()) {
        if (
          live.compaction ||
          live.dshAgent?.status === "running" ||
          (!live.writerLost && (live.activeTurnMessageIds.length > 0 || live.queuedMessages.length > 0)) ||
          live.pendingSettlement !== undefined
        ) {
          return true;
        }
      }
      return false;
    },

    async close(): Promise<void> {
      if (state.closing) return;
      state.closing = true;
      for (const live of state.liveSessions.values()) {
        await live.admitChain;
        if (live.meta.deleted) continue;
        for (const watcher of [...live.watchers]) watcher.end();
        live.watchers.clear();
        if (live.dshAgent !== undefined) {
          if (live.compaction || live.dshAgent.status === "running") {
            live.dshAgent.cancel({ kind: "disposed" }, { keepInbox: true });
          }
          await live.dshAgent.whenIdle().catch(() => {});
          await live.pendingSettlement;
          await ctx.sessions.flush(live.dshAgent.session).catch((err: unknown) => {
            console.warn(`[fastagent:dsh] flushing session ${live.meta.id} on close failed: ${String(err)}`);
          });
        }
        live.toolsDisposer?.();
        await live.dshHandle?.dispose().catch((err: unknown) => {
          console.warn(`[fastagent:dsh] disposing session ${live.meta.id} handle failed: ${String(err)}`);
        });
      }
      await store.flush().catch((err: unknown) => {
        console.warn(`[fastagent:dsh] flushing event store on close failed: ${String(err)}`);
      });
      if (ownedSandboxSession !== undefined) {
        await Promise.resolve(ownedSandboxSession.close()).catch((err: unknown) => {
          console.warn(`[fastagent:dsh] closing owned sandbox failed: ${String(err)}`);
        });
      }
      await ctx.fiber.dispose();
    },
  };

  return agent;
}

function compactionFailure(error: unknown, sessionId: string): AgentError {
  if (error instanceof AgentError) return error;
  switch (error instanceof ManualCompactionError ? error.code : undefined) {
    case "busy":
      return agentError("busy", "The session is running. Compact it when idle.");
    case "summary":
      return agentError("model_error", "Could not produce a smaller summary. The original context is unchanged.");
    case "cancelled":
    case "changed":
      return agentError("conflict", "Compaction was interrupted. Check the session before retrying.");
    default:
      return agentError("unconfirmed", storageFailure.message, { sessionId });
  }
}
