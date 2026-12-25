/**
 * Live FastAgent runtime over DeepSeek Harness (`@deepseek-ai/dsh`).
 * Bootstraps the isolated Cordis `Context` with core DSH plugins, delegates session state,
 * event bridging, and crash recovery to sibling modules, and exposes the `DshAgent` API.
 */
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import { type Agent as DshLoopAgent, AgentRegistry } from "@deepseek-ai/dsh-agent";
import { AgentLoop } from "@deepseek-ai/dsh-agent-loop";
import { LlmRuntime, createUserMessage } from "@deepseek-ai/dsh-llm";

import {
  type SessionEvent as DshSessionEventRecord,
  SessionId,
  SessionLogOffset,
  SessionSeq,
  SessionStore,
  buildForkSeed,
} from "@deepseek-ai/dsh-session";
import { SessionProjectionRegistry } from "@deepseek-ai/dsh-session-projection";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";
import { NativeToolExecutor } from "@deepseek-ai/dsh-tool-executor-native";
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
  buildSandboxCodingTools,
  createEventChannel,
  defaultSandboxProvider,
  resolveEnabledCodingTools,
} from "@fastagent-sh/fastagent/harness";
import { applyScopedSettings, bindDshAgentEvents, ensureDshAgent } from "./event-bridge.ts";
import { PiAiModelsAdapter } from "./llm-pi-ai.ts";
import { admitMessage, waitForMessage } from "./message-admission.ts";
import { MemoryDshEventStore, createDshPersistencePlugin } from "./persistence.ts";
import {
  deriveContextUsage,
  emptyUsage,
  mergeUsages,
  paginateEntries,
  projectSessionLog,
  seqForEntryId,
  toPublicMessage,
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
  notifyMessageSettled,
  persistSessionMeta,
  withAdmission,
  pushStateSnapshot,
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
  const state: DshRuntimeState = {
    options,
    ctx,
    store,
    toolsByName: new Map<string, PortableTool>(),
    maxRetries: options.retry?.maxRetries ?? 1,
    baseDelayMs: options.retry?.baseDelayMs ?? 1,
    liveSessions: new Map<string, LiveSession>(),
    allMessages: new Map<string, Map<string, DshStoredMessage>>(),
    messagesByKey: new Map<string, Map<string, string>>(),
    nextSessionOrder: 1,
    closing: false,
  };

  let ownedSandboxSession: SandboxSession | undefined;
  let activeSandboxSession: SandboxSession | undefined = options.sandboxSession;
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
  for (const tool of toolsList) state.toolsByName.set(tool.name, tool);

  try {
    ctx.plugin(SessionStore);
    ctx.plugin(SessionProjectionRegistry);
    ctx.plugin(
      createDshPersistencePlugin(store, (sessionId, error) =>
        failSessionWatchersAndWaiters(state.liveSessions, sessionId, error),
      ),
    );
    ctx.plugin(LlmRuntime);
    ctx.plugin(ToolsService);
    ctx.plugin(SystemPrompt);
    ctx.plugin(AgentRegistry);
    ctx.plugin(AgentLoop);

    const requiredServices = [
      "sessions",
      "sessionPersistence",
      "llm",
      "tools",
      "systemPrompt",
      "agents",
      "agentLoop",
    ] as const;

    const ready = new Promise<void>((resolve) => {
      ctx.inject([...requiredServices], () => {
        ctx.tools.setExecutor(new NativeToolExecutor(ctx));
        resolve();
      });
    });
    await ready;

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
          resolveAttachment: async (sessionId, ref) => store.getAttachment?.(sessionId, ref),
          onCallCost: (sessionId, record) => {
            if (sessionId === undefined) return;
            const live = state.liveSessions.get(sessionId);
            if (live !== undefined) live.pendingCosts.push(record.cost);
          },
          ...(options.telemetry !== undefined ? { telemetry: options.telemetry } : {}),
        });
        ctx.llm.registerAdapter(providerIds, adapter);
      }
    }

    const toolRuntime = {
      toolsByName: state.toolsByName,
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

    for (const tool of toolsList) {
      ctx.tools.register(bridgeDshRuntimeTool(tool, toolRuntime));
    }

    await restoreAndRecoverSessions(state);
  } catch (error) {
    await Promise.resolve(ownedSandboxSession?.close()).catch(() => undefined);
    await ctx.fiber.dispose().catch(() => undefined);
    throw error;
  }

  const getSessionEntries = async (live: LiveSession): Promise<Entry[]> => {
    const rawEvents = await readSessionRawEvents(state, live);
    return projectSessionLog(rawEvents, live.costBySeq).map((item) => item.entry);
  };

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
        tools: toolsList.map((tool) => ({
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
      return mergeUsages([...state.liveSessions.values()].map((live) => live.meta.usage));
    },

    sessions: {
      async create(createOptions: CreateSessionOptions = {}): Promise<Session> {
        const decoded = decodeRequest(CreateSessionOptions, createOptions, "sessions.create");
        const { title, thinkingLevel } = decoded;
        if (decoded.tools !== undefined) {
          const invalid = decoded.tools.filter((name) => !state.toolsByName.has(name));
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
          usage: emptyUsage(),
        };

        const effectiveModel = meta.model ?? options.model;
        const effectiveThinking = meta.thinkingLevel ?? options.thinkingLevel;
        const handle = await ctx.agents.create({
          sessionId: SessionId(sessionId),
          meta: {
            cwd: options.workdir,
            ...(parentSession !== undefined ? { parentSession, isSeeded: true } : {}),
          },
          ...(seed !== undefined ? { seed } : {}),
          ...(inheritedEventCount !== undefined ? { inheritedEventCount } : {}),
          agentOptions: makeAgentOptions(effectiveModel, effectiveThinking),
        });
        await ctx.sessions.flush(handle.agent.session);

        const live = createLiveSession(meta, handle);
        state.liveSessions.set(sessionId, live);
        bindDshAgentEvents(state, live, handle.agent);
        applyScopedSettings(state, live);
        await persistSessionMeta(state, meta);
        return buildSessionSnapshot(state, live);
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
        let nextMeta = { ...live.meta };
        if (decoded.title !== undefined) {
          if (decoded.title === null) {
            const { title: _dropped, ...rest } = nextMeta;
            nextMeta = rest;
          } else {
            nextMeta = { ...nextMeta, title: decoded.title };
          }
        }
        if (decoded.model !== undefined) {
          if (decoded.model === null) {
            const { model: _dropped, ...rest } = nextMeta;
            nextMeta = rest;
          } else {
            nextMeta = { ...nextMeta, model: decoded.model };
          }
        }
        if (decoded.thinkingLevel !== undefined) {
          if (decoded.thinkingLevel === null) {
            const { thinkingLevel: _dropped, ...rest } = nextMeta;
            nextMeta = rest;
          } else {
            nextMeta = { ...nextMeta, thinkingLevel: decoded.thinkingLevel };
          }
        }
        if (decoded.instructions !== undefined) {
          if (decoded.instructions === null) {
            const { instructions: _dropped, ...rest } = nextMeta;
            nextMeta = rest;
          } else {
            nextMeta = { ...nextMeta, instructions: decoded.instructions };
          }
        }
        if (decoded.tools !== undefined) {
          if (decoded.tools === null) {
            const { tools: _dropped, ...rest } = nextMeta;
            nextMeta = rest;
          } else {
            const invalid = decoded.tools.filter((name) => !state.toolsByName.has(name));
            if (invalid.length > 0) {
              throw agentError("invalid_request", `unknown tools: ${invalid.join(", ")}`, { tools: invalid });
            }
            nextMeta = { ...nextMeta, tools: [...decoded.tools] };
          }
        }
        if (decoded.maxSteps !== undefined) {
          if (decoded.maxSteps === null) {
            const { maxSteps: _dropped, ...rest } = nextMeta;
            nextMeta = rest;
          } else {
            nextMeta = { ...nextMeta, maxSteps: decoded.maxSteps };
          }
        }

        nextMeta = { ...nextMeta, updatedAt: Date.now() };
        live.meta = nextMeta;
        applyScopedSettings(state, live);
        await persistSessionMeta(state, nextMeta);
        const snapshot = await buildSessionSnapshot(state, live);
        broadcast(live, { type: "state", session: snapshot });
        return snapshot;
      },

      async delete(sessionId: string): Promise<void> {
        const live = state.liveSessions.get(sessionId);
        if (live === undefined || live.meta.deleted || live.deleteLock !== undefined) {
          throw agentError("not_found", `session "${sessionId}" not found`);
        }
        live.meta = { ...live.meta, deleted: true, updatedAt: Date.now() };
        live.deleteLock = (async () => {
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
          live.instructionsDisposer?.();
          live.toolsDisposer?.();
          await persistSessionMeta(state, live.meta);
          state.liveSessions.delete(sessionId);
          await live.dshHandle?.dispose().catch(() => {});
        })();
        await live.deleteLock;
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
        return withAdmission(live, async () => {
          const running = live.activeTurnMessageIds.length;
          const stopped = [...live.activeTurnMessageIds, ...live.queuedMessages.map(({ id }) => id)];
          if (stopped.length === 0) {
            await live.pendingSettlement;
            if (live.storageErrored)
              throw agentError("unconfirmed", "Could not verify session settlement", { sessionId });
            return { stopped };
          }
          const native = live.dshAgent;
          const messages = state.allMessages.get(sessionId);
          if (!native || !messages) throw agentError("unavailable", "Cannot locate active DSH work");
          const batch = store.putMessages?.bind(store);
          const single = store.putMessage?.bind(store);
          if (!batch && (stopped.length > 1 || !single)) {
            throw agentError("unavailable", "DSH storage cannot commit the session stop atomically");
          }
          const updatedAt = Date.now();
          const canceled = stopped.map((id): DshStoredMessage => {
            const message = messages.get(id);
            if (!message || hasEnded(message)) throw agentError("conflict", "DSH stop target is no longer active");
            return { ...message, status: "canceled", updatedAt };
          });

          const recordStop = async () => {
            native.cancel({ kind: "user" });
            if (!(await state.ctx.sessions.flush(native.session))) throw new Error("No DSH persistence listener");
            if (batch) await batch(canceled);
            else if (single && canceled[0]) await single(canceled[0]);
            return canceled.slice(0, running);
          };
          try {
            live.stop = recordStop();
            await live.stop;
          } catch (error) {
            live.stop = undefined;
            failSessionWatchersAndWaiters(state.liveSessions, sessionId, error);
            throw agentError("unconfirmed", "Could not confirm the session stop", { sessionId });
          }

          // On this worker a running tool may still be unwinding. Its turn/end publishes done.
          live.queuedMessages = [];
          for (const message of canceled.slice(running)) {
            messages.set(message.id, message);
            const pub = toPublicMessage(message);
            broadcast(live, { type: "done", message: pub });
            notifyMessageSettled(live, pub);
          }
          return { stopped };
        });
      },

      async compact(sessionId: string, compactOptions?: { instructions?: string }): Promise<void> {
        const decoded = decodeRequest(CompactOptions, compactOptions ?? {}, "sessions.compact");
        const live = requireSession(state, sessionId);
        const dshAgent = await ensureDshAgent(state, live);
        live.compacting = true;
        broadcast(live, { type: "compaction_started", trigger: "manual" });
        await pushStateSnapshot(state, live);

        try {
          await dshAgent.runMaintenance(async () => {
            const replaceableSeqs = dshAgent.session.surface.nodes.filter((seq) => {
              const ev = dshAgent.session.eventAt(seq);
              return ev !== undefined && ev.type !== "system/message";
            });
            const summaryParts = [
              decoded.instructions ? `Instructions: ${decoded.instructions}` : undefined,
              `Compacted ${replaceableSeqs.length} prior conversation messages.`,
            ].filter(Boolean);
            const summary = summaryParts.join(" ");
            const compactionMsg = createUserMessage({
              content: [{ type: "text", text: summary }],
              source: { kind: "fastagent-compaction", summary },
            });
            if (replaceableSeqs.length > 0) {
              const first = replaceableSeqs[0];
              const last = replaceableSeqs.at(-1);
              if (first !== undefined && last !== undefined) {
                dshAgent.session.append("user/message", compactionMsg, {
                  surfaceOp: { op: "replace", startSeq: first, endSeq: last },
                  sourceEventSeqs: [...replaceableSeqs],
                });
              }
            } else {
              dshAgent.session.append("user/message", compactionMsg, { surfaceOp: "append" });
            }
            await ctx.sessions.flush(dshAgent.session);
          });
          const { inheritedContextUsage: _cleared, ...restMeta } = live.meta;
          live.meta = { ...restMeta, updatedAt: Date.now() };
          await persistSessionMeta(state, live.meta);
        } catch (error) {
          broadcast(live, {
            type: "compaction_failed",
            error: error instanceof Error ? error.message : String(error),
          });
          throw error;
        } finally {
          live.compacting = false;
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
            const all = projectSessionLog(rawEvents, live.costBySeq).map((item) => item.entry);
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

            for await (const item of iterable) {
              if (item.seq <= watermark) continue;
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
          live.dshAgent?.status === "running" ||
          live.activeTurnMessageIds.length > 0 ||
          live.queuedMessages.length > 0 ||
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
        for (const watcher of [...live.watchers]) watcher.end();
        live.watchers.clear();
        if (live.dshAgent !== undefined) {
          if (live.dshAgent.status === "running") {
            live.dshAgent.cancel({ kind: "disposed" }, { keepInbox: true });
          }
          await live.dshAgent.whenIdle().catch(() => {});
          await live.pendingSettlement?.catch(() => {});
          await ctx.sessions.flush(live.dshAgent.session).catch((err: unknown) => {
            console.warn(`[fastagent:dsh] flushing session ${live.meta.id} on close failed: ${String(err)}`);
          });
        }
        live.instructionsDisposer?.();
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
