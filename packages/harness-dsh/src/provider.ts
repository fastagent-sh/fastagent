/**
 * `HarnessProvider` implementation for `@fastagent-sh/harness-dsh` (`@fastagent-sh/harness-dsh/provider`).
 * Loaded lazily by `@fastagent-sh/fastagent` when `harness: "dsh"` is selected; owns DSH SQLite/PostgreSQL/memory
 * event store creation and `openDshAgent` assembly while `@fastagent-sh/fastagent` manages MCP, auth, and teardown.
 */
import { join, resolve } from "node:path";
import {
  DEFAULT_LEASE_WAIT_MS,
  INSTANCE_NAME_ENV,
  describeDatabase,
  isTransientPgError,
  openSharedPgHarnessStorage,
  sharedHandleOf,
  type HarnessAgentOpenContext,
  type HarnessProvider,
  type HarnessRuntimeAgent,
  type HarnessStorageHandle,
  type HarnessStorageOpenContext,
} from "@fastagent-sh/fastagent/harness";
import { openBoundDshAgent } from "./agent.ts";
import { MemoryDshEventStore } from "./persistence.ts";
import { migratePostgresDshSchema, openPostgresDshStore } from "./postgres-store.ts";
import { openSqliteDshStore } from "./sqlite-store.ts";
import type { DshEventStoreBackend } from "./types.ts";

const INSTANCE_HOLDERS = "another fastagent dev or start command";
const NAMED_INSTANCE_HOLDERS =
  "another `fastagent dev` or `start` command of an instance of this name, on this machine or another";

interface DshStorageHandle extends HarnessStorageHandle {
  readonly store: DshEventStoreBackend;
}

function openSqliteHandle(filePath: string, holders: string | undefined = INSTANCE_HOLDERS): DshStorageHandle {
  const store = openSqliteDshStore(filePath, { ...(holders === undefined ? {} : { holders }) });
  return { store, close: () => store.close() };
}

export const harnessProvider: HarnessProvider<DshStorageHandle> = {
  name: "dsh",
  supportsSandbox: true,

  async openStorage(ctx: HarnessStorageOpenContext): Promise<DshStorageHandle> {
    if (ctx.chosen === "memory") {
      return { store: new MemoryDshEventStore(), close: () => {} };
    }
    if (ctx.chosen !== "instance") {
      return openSqliteHandle(ctx.chosen.file, ctx.chosen.holders ?? INSTANCE_HOLDERS);
    }
    if (ctx.database !== undefined) {
      if (ctx.place.name === undefined) {
        throw new Error(
          `an instance in a database is opened by its name, and none was given: set ${INSTANCE_NAME_ENV} (an app: openAgent's name)`,
        );
      }
      const shared = sharedHandleOf(ctx.database);
      if (shared === undefined) {
        throw new Error("DSH PostgreSQL storage requires a SharedPostgresDatabase handle");
      }
      const instanceName = ctx.place.name;
      const store = await openSharedPgHarnessStorage({
        shared,
        urlDescription: describeDatabase(ctx.database.url),
        namespace: "dsh",
        migrate: (db) => migratePostgresDshSchema(db),
        open: (db, pool) =>
          openPostgresDshStore(db, instanceName, {
            pool,
            waitMs: DEFAULT_LEASE_WAIT_MS,
            holders: NAMED_INSTANCE_HOLDERS,
            handoff: ctx.handoff,
            onLost: ctx.onLost,
          }),
        closeOnRace: (opened) => opened.close(),
        isTransientError: isTransientPgError,
      });
      return { store, workWriter: store.workWriter, close: () => store.close() };
    }
    return openSqliteHandle(join(ctx.place.stateRoot, "agent.sqlite"));
  },

  async openAgent(ctx: HarnessAgentOpenContext<DshStorageHandle>): Promise<HarnessRuntimeAgent> {
    const { config } = ctx.definition;
    const effectiveThinkingLevel = ctx.thinkingLevel ?? config.thinkingLevel;
    const effectiveMaxSteps = ctx.maxSteps ?? config.maxSteps;
    const extraReadablePaths =
      ctx.extraReadablePaths !== undefined
        ? ctx.extraReadablePaths
        : resolve(ctx.workdir) !== resolve(ctx.definition.dir)
          ? [join(ctx.definition.dir, "skills")]
          : [];
    const dshAgent = await openBoundDshAgent(
      {
        name: ctx.name,
        agent: ctx.presentation.agent,
        ...(ctx.presentation.starters === undefined ? {} : { starters: ctx.presentation.starters }),
        workdir: ctx.workdir,
        systemPrompt: ctx.renderSystemPrompt,
        models: ctx.models,
        ...(ctx.model === undefined ? {} : { model: ctx.model }),
        ...(ctx.unusableDefault === undefined ? {} : { unusableDefault: ctx.unusableDefault }),
        ...(effectiveThinkingLevel === undefined ? {} : { thinkingLevel: effectiveThinkingLevel }),
        ...(effectiveMaxSteps === undefined ? {} : { maxSteps: effectiveMaxSteps }),
        ...(ctx.layers === undefined ? {} : { layers: ctx.layers }),
        tools: [...(ctx.skillTools ?? []), ...ctx.code.tools, ...ctx.mcpTools],
        ...(config.dshPtc && { ptc: config.dshPtc }),
        codingTools: ctx.codingTools,
        protectedPaths: [ctx.stateRoot, join(ctx.workdir, ".fastagent"), join(ctx.workdir, ".env")],
        ...(extraReadablePaths.length > 0 ? { extraReadablePaths } : {}),
        ...(ctx.sandboxSession === undefined ? {} : { sandboxSession: ctx.sandboxSession }),
        env: ctx.processEnv,
        commands: ctx.commands,
        sandbox: ctx.selection.sandbox ?? "off",
        ...(ctx.unfinished === undefined ? {} : { unfinished: ctx.unfinished }),
        ...(ctx.telemetry === undefined ? {} : { telemetry: ctx.telemetry }),
        storage: ctx.storage.store,
      },
      ctx.selection,
    );

    return {
      info: dshAgent.info,
      usage: dshAgent.usage,
      sessions: dshAgent.sessions,
      messages: dshAgent.messages,
      busy: () => dshAgent.busy(),
      close: () => dshAgent.close(),
    };
  },
};
