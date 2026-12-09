/**
 * Scoped runtime instance lifecycle for FastAgent: resolves secrets, process environment, storage target,
 * harness-neutral conversation & credential stores, MCP clients, remote auth manager, and single-writer
 * close-to-reopen serialization across all harnesses (`pi-durable` and `dsh`).
 */
import { join, resolve } from "node:path";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import type { Agent, InvokeApi, LayerInfo, ThinkingLevel } from "@fastagent-sh/client/agent-api";
import { createWorkTracker } from "../busy.ts";
import { createCloseSignal } from "../close-signal.ts";
import {
  createInvoker,
  memoryConversationStore,
  postgresConversationStore,
  sqliteConversationStore,
} from "../conversations.ts";
import {
  type VerifyApprovalHook,
  createInterruptCoordinator,
  memoryInterruptStore,
  postgresInterruptStore,
  sqliteInterruptStore,
} from "../interrupts/index.ts";
import type { RedactedSecrets, SecretValuesInput } from "../declared-secrets.ts";
import type { AgentDefinition } from "../definition/definition.ts";
import type {
  HarnessProvider,
  HarnessRuntimeAgent,
  HarnessStorageHandle,
  HarnessTelemetryContext,
  SandboxProvider,
  SandboxSession,
} from "../harness.ts";
import { defaultSandboxProvider } from "./sandbox-local.ts";
import { INSTANCE_NAME_ENV, instanceName } from "../instance-name.ts";
import { log } from "../log.ts";
import { declareMcp, mergeMcpDeclarations, resolveMcpServers } from "../mcp/config.ts";
import { resolveStateRoot } from "../paths.ts";
import { readCredentialsKeyEnv } from "../process-env.ts";
import {
  type PostgresDatabase,
  type SharedPostgresDatabase,
  isSharedPostgresDatabase,
  openPostgresDatabase,
} from "../postgres.ts";
import { PromiseFailure, fromPromise, originalError } from "../promise-bridge.ts";
import type { RunsAs } from "../serving-command.ts";
import { fastagentVersion } from "../version.ts";
import {
  type BuiltDefinition,
  type Unfinished,
  assertNoCodemodeToolConflicts,
  assertNoMcpToolConflicts,
  assertNoSkillToolConflicts,
  resolveDefaultModel,
} from "./assembly.ts";
import { createLiveSecretsController } from "./live-secrets.ts";
import {
  type InstancePlace,
  type ServingStorage,
  awaitInFlightCloses,
  databaseOf,
  describeInstanceStorage,
  storageKeyOf,
  trackInFlightClose,
} from "./storage-lock-queue.ts";
import {
  agentPresentation,
  applyHarnessCapabilities,
  resolveCodemodeConfig,
  resolveCodingTools,
  resolveHarnessSelection,
} from "./config.ts";
import type { AgentConfig, CodemodeSetting, HarnessName, SandboxMode, SandboxSetting } from "./define.ts";
import { resolveHarnessProvider } from "./harness-loader.ts";
import { resolveSandboxProvider } from "./sandbox-loader.ts";
import { mcpTools } from "./mcp.ts";
import { overlayCredentialStore } from "./models/credentials.ts";
import {
  type ManagedDurableCredentialStore,
  postgresDurableCredentialStore,
  sqliteDurableCredentialStore,
} from "./models/durable-credentials.ts";
import { type ModelEnvironment, modelEnvironment } from "./models/environment.ts";
import type { AuthManager } from "./models/remote-auth.ts";
import { type ContextLayersInput, normalizeContextLayers } from "./layers.ts";
import { definitionSections, readCommands, renderDefinitionPrompt, skillToolsFor } from "./text.ts";

export interface WorkspaceContext {
  readonly name: string;
  readonly workdir: string;
  readonly stateRoot: string;
}

export interface WorkspaceHooks {
  /**
   * Invoked once after acquiring the single-writer storage lock/lease and before starting MCP servers or
   * resuming unfinished turns. Rejecting aborts startup and releases the storage lock/lease cleanly.
   */
  hydrate?(ctx: WorkspaceContext): Promise<void> | void;
  /**
   * Invoked after active turns settle to idle and once more during clean `close()` while the single-writer
   * storage lock/lease is still held. Never called once the single-writer lease has been lost or handed off.
   */
  flush?(ctx: WorkspaceContext): Promise<void> | void;
}

export interface OpenServingOptions {
  /**
   * Where the instance keeps its fallback file credentials when no durable store owns the provider:
   * - `"secrets"` (default): `<projectDir>/.fastagent/auth.json` layered over global credentials (the CLI's).
   * - `"state"`: `<stateRoot>/auth.json` only (an embedded app's).
   * - `"none"`: no credentials file at all (environment variables only).
   * - `{ file }`: an explicit credentials file path.
   */
  auth?: "secrets" | "state" | "none" | { readonly file: string };
  /** The instance's name. Default: the definition's, as one segment. */
  name?: string;
  /**
   * The values the instance's code, its MCP servers and its model's authentication read by name (`needs`, `${VAR}`,
   * a provider's variable): the one source of them, never this process's environment. A caller that wants its own
   * passes it (`process.env`).
   */
  secrets: SecretValuesInput;
  /**
   * The base environment of the processes the agent starts (`baseEnv(process.env)` is the CLI's), plus the declared
   * secrets. Nothing else of this process's reaches them.
   */
  env: Readonly<Record<string, string>>;
  /**
   * The environment FastAgent's own work for the instance runs in (such as instance root, harness/sandbox overrides,
   * and OTLP variables). The CLI gives this process's; an app, its `env`. The instance's secrets are added to it.
   */
  ownEnv: Readonly<Record<string, string | undefined>>;
  /** Who runs the instance: whether its prompt describes a deployment. */
  runsAs: RunsAs;
  /** What a deployment sets over the definition's model (a flag, `FASTAGENT_MODEL`). */
  model?: string;
  /** Runtime harness override (`--harness` / `FASTAGENT_HARNESS` / `fastagent.config.ts` / custom `HarnessProvider`). */
  harness?: HarnessName | HarnessProvider;
  /** Unified sandbox override (`--sandbox` / `FASTAGENT_SANDBOX` / `fastagent.config.ts` / `SandboxProvider`). */
  sandbox?: SandboxSetting;
  /** Opt-in QuickJS-WASM `codemode` override (`true`, `false`, or `CodemodeOptions`). */
  codemode?: CodemodeSetting;
  /**
   * Where the Agent keeps its sessions. Default `"instance"`: the instance's `agent.sqlite`, or the PostgreSQL database
   * `FASTAGENT_DATABASE_URL` names, which one process holds at a time. `{ file }` opens a caller-owned SQLite file;
   * `"memory"` keeps nothing on disk.
   */
  storage?: ServingStorage;
  /** What becomes of the messages an earlier process left unfinished in the storage. Default `"resume"`. */
  unfinished?: Unfinished;
  /** Open storage for read-only session/entry inspection without requiring `needs()` secrets, MCP servers, or turn recovery. */
  inspectOnly?: boolean;
  /**
   * The instance's directory: its working directory, where its secrets and, by default, its state are. Default: the
   * definition's own, which is how a source project runs. A built package is read-only and is opened with a directory
   * of its own.
   */
  workdir?: string;
  /**
   * The directory whose `.env` / `.fastagent/auth.json` (values, model credentials) and default state
   * root the instance reads. Default: the working directory.
   */
  projectDir?: string;
  /** The instance's state root. Default: the project directory's own (`resolveStateRoot`). */
  stateRoot?: string;
  /** The PostgreSQL database the instance's storage is in, over the one `FASTAGENT_DATABASE_URL` names. */
  database?: PostgresDatabase;
  /** Optional cloud workspace hydrate/flush lifecycle hooks executed inside the single-writer lease boundary. */
  workspace?: WorkspaceHooks;
  /** Optional pre-flattened read-only runtime context layers applied over the agent artifact. */
  layers?: ContextLayersInput;
  /** Optional host responder authority verifier executed before waking a parked `awaiting_approval` tool call. */
  verifyApproval?: VerifyApprovalHook;
}

export { describeInstanceStorage, trackInFlightClose };

/** An opened agent from any harness: the Agent API plus runtime lifecycle signals. */
export interface ServingAgent extends Agent {
  /** Resolves once the runtime has stopped (explicit close or single-writer lease loss). */
  readonly closed?: Promise<void>;
  /** Synchronously reports whether the runtime has not started closing. */
  ready?(): boolean;
  /** Subscribe to shutdown start (synchronously, before async cleanup settles). */
  subscribeClose?(listener: () => void): () => void;
  busy?(): boolean;
  close(): Promise<void>;
}

export interface OpenedServing {
  agent: ServingAgent;
  /** Single-call invoker backed by this instance's conversation store. */
  invoker: InvokeApi;
  /** Whether this instance has any unsettled turn or active remote auth flow. */
  busy(): boolean;
  /** Wait up to `timeoutMs` for unsettled work to finish (resolves immediately when idle). */
  waitForIdle(timeoutMs: number): Promise<boolean>;
  /** Atomically replace runtime secrets without releasing storage leases or dropping SSE streams. */
  updateSecrets(secrets: SecretValuesInput): Promise<void>;
  /** The active runtime harness (`"pi-durable"` or `"dsh"`). */
  harness: HarnessName;
  /** The active sandbox mode (`"off"`, `"workspace"`, or `"read-only"`). */
  sandbox?: SandboxMode;
  /** The active sandbox provider name (`"local"`, `"e2b"`, `"vercel-sandbox"`, etc.) when sandboxing is active. */
  sandboxProvider?: string;
  /** The instance's remote authentication manager, backed by durable storage. */
  auth?: AuthManager;
  definition: AgentDefinition;
  /** The instance's name: what `info().name` reports. */
  name: string;
  code: BuiltDefinition;
  /** The definition's configuration (`fastagent.config.ts`). */
  config: AgentConfig;
  /** The secrets it was given that hold a value, kept redacted in runtime state. */
  secrets: RedactedSecrets;
  models: ModelEnvironment;
  /** The project directory: whose `.env` and `.fastagent/auth.json` the instance reads. */
  agentDir: string;
  /** The agent's working directory. */
  workdir: string;
  /** Where the instance's state is stored. */
  stateRoot: string;
  /** Active sanitized runtime context layers (present when `layers` were supplied). */
  readonly layers?: readonly LayerInfo[];
  /** Effective default thinking level (after applying runtime context layers over `config.thinkingLevel`). */
  readonly thinkingLevel?: ThinkingLevel;
  /** Effective default max steps (after applying runtime context layers over `config.maxSteps`). */
  readonly maxSteps?: number;
  /** Canonical in-process storage lock/lease key used to serialize close -> reopen handoffs. */
  readonly storageKey?: string;
}

/** What decides where an instance's storage is: its state root, or a database several instances share. */

export async function runServingPromise<A>(effect: Effect.Effect<A, PromiseFailure>): Promise<A> {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  throw originalError(exit.cause);
}

const openServingEffect = Effect.fn("serving.openServing")(function* (
  definition: AgentDefinition,
  options: OpenServingOptions,
) {
  const { dir, config } = definition;
  const workdir = options.workdir ?? dir;
  const projectDir = options.projectDir ?? workdir;
  const directProvider =
    options.harness !== undefined && typeof options.harness !== "string" ? options.harness : undefined;
  const validatedDirectProvider =
    directProvider !== undefined
      ? yield* fromPromise(() => resolveHarnessProvider(directProvider, projectDir))
      : undefined;
  const rawSelection = yield* Effect.try({
    try: () =>
      resolveHarnessSelection(
        config,
        {
          ...(validatedDirectProvider !== undefined
            ? { harness: validatedDirectProvider.name }
            : typeof options.harness === "string"
              ? { harness: options.harness }
              : {}),
          ...(options.sandbox === undefined ? {} : { sandbox: options.sandbox }),
        },
        options.ownEnv,
        validatedDirectProvider === undefined
          ? undefined
          : { supportsSandbox: validatedDirectProvider.supportsSandbox === true },
      ),
    catch: (cause) => new PromiseFailure(cause),
  });
  const provider =
    validatedDirectProvider ?? (yield* fromPromise(() => resolveHarnessProvider(rawSelection.harness, projectDir)));
  const selection = yield* Effect.try({
    try: () => applyHarnessCapabilities(rawSelection, provider),
    catch: (cause) => new PromiseFailure(cause),
  });
  const requestedSandboxProvider: SandboxProvider | string | undefined =
    selection.sandboxProviderInstance ?? selection.sandboxProvider;
  const resolvedSandboxProvider: SandboxProvider | undefined =
    requestedSandboxProvider === undefined
      ? undefined
      : yield* fromPromise(() =>
          resolveSandboxProvider(requestedSandboxProvider, projectDir, selection.sandboxProviderOptions),
        );
  const name = yield* Effect.try({
    try: () => instanceName(definition.name, options.name),
    catch: (cause) => new PromiseFailure(cause),
  });
  const resolvedLayers = yield* Effect.try({
    try: () => normalizeContextLayers(options.layers, { baseDir: workdir }),
    catch: (cause) => new PromiseFailure(cause),
  });
  const resolvedCodemode = yield* Effect.try({
    try: () => resolveCodemodeConfig(config.codemode, options.codemode),
    catch: (cause) => new PromiseFailure(cause),
  });
  const mcpServers = yield* Effect.try({
    try: () => mergeMcpDeclarations(declareMcp(config.mcpServers, dir), resolvedLayers.mcpDeclarations),
    catch: (cause) => new PromiseFailure(cause),
  });
  const effectiveUnfinished: Unfinished | undefined = options.inspectOnly ? "hold" : options.unfinished;
  const liveSecrets = yield* Effect.try({
    try: () =>
      createLiveSecretsController({
        definition,
        mcpServers,
        initialSecrets: options.secrets,
        baseEnv: options.env,
        workdir,
        inspectOnly: options.inspectOnly === true,
      }),
    catch: (cause) => new PromiseFailure(cause),
  });
  const env = { ...options.ownEnv, ...liveSecrets.initialRevealedSecrets };
  const stateRoot = options.stateRoot ?? resolveStateRoot(projectDir, env);
  const authPath: string | null | undefined =
    options.auth === undefined || options.auth === "secrets"
      ? undefined
      : options.auth === "state"
        ? join(stateRoot, "auth.json")
        : options.auth === "none"
          ? null
          : options.auth.file;
  const chosen = options.storage ?? "instance";
  const place: InstancePlace = {
    stateRoot,
    env,
    agent: definition.name,
    ...(options.name === undefined ? {} : { name }),
    ...(options.database === undefined ? {} : { database: options.database }),
  };
  const rawDatabase = chosen === "instance" ? databaseOf(place) : undefined;
  const storageKey = storageKeyOf(chosen, place, rawDatabase);
  const storageDescription = describeInstanceStorage(place);
  const serviceVersion = yield* fromPromise(() => fastagentVersion());

  const lifetime = yield* Scope.make();
  const recordFailures = yield* Ref.make(false);
  const cleanupFailures = yield* Ref.make<unknown[]>([]);
  // Finalizers never fail (Effect 4 turns finalizer defects into masked body errors): during normal close they
  // record failures into `cleanupFailures` so every step still runs and all failures surface together.
  const release = (step: () => void | Promise<void>): Effect.Effect<void> =>
    fromPromise(async () => step()).pipe(
      Effect.catchCause((cause) =>
        Ref.get(recordFailures).pipe(
          Effect.flatMap((recording) =>
            recording ? Ref.update(cleanupFailures, (list) => [...list, originalError(cause)]) : Effect.void,
          ),
        ),
      ),
    );

  return yield* Effect.gen(function* () {
    const sharedDatabase: SharedPostgresDatabase | undefined =
      rawDatabase === undefined
        ? undefined
        : isSharedPostgresDatabase(rawDatabase)
          ? rawDatabase
          : yield* Effect.acquireRelease(
              Effect.try({
                try: () => openPostgresDatabase(rawDatabase),
                catch: (cause) => new PromiseFailure(cause),
              }),
              (pg) => release(() => pg.close()),
            );
    const database = sharedDatabase;
    // Fail fast on invalid OTLP settings before opening credentials or harness storage; load OTLP lazily only when configured.
    const wantsOtlp =
      env.OTEL_SDK_DISABLED?.trim().toLowerCase() !== "true" &&
      Boolean(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim() || env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim());
    const traces = yield* Effect.acquireRelease(
      wantsOtlp
        ? fromPromise(async () => {
            const { otlpTraces } = await import("./telemetry/otlp.ts");
            return otlpTraces(env, { serviceName: name, serviceVersion });
          })
        : Effect.succeed(undefined),
      (created) => (created === undefined ? Effect.void : release(() => created.close())),
    );
    if (chosen === "instance" && database !== undefined && place.name === undefined) {
      return yield* Effect.fail(
        new PromiseFailure(
          new Error(
            "an instance in a database is opened by its name, and none was given: " +
              `set ${INSTANCE_NAME_ENV} (an app: openAgent's name)`,
          ),
        ),
      );
    }
    yield* fromPromise(() => awaitInFlightCloses(storageKey));

    const openSidecarStore = <T>(
      nameSuffix: string,
      factories: {
        readonly memory: () => T;
        readonly sqlite: (filePath: string) => T;
        readonly postgres: (db: SharedPostgresDatabase, instance: string) => T;
      },
    ): T => {
      if (chosen === "memory") return factories.memory();
      if (chosen !== "instance") return factories.sqlite(`${chosen.file}.${nameSuffix}.sqlite`);
      if (database !== undefined) return factories.postgres(database, place.name as string);
      return factories.sqlite(join(stateRoot, `${nameSuffix}.sqlite`));
    };

    // Both conversations and credentials are lazy-open (never creating files or running DDL until first write),
    // so acquiring them ahead of harness storage preserves clean LIFO teardown without touching disk on lock refusal.
    const conversations = yield* Effect.acquireRelease(
      Effect.try({
        try: () =>
          openSidecarStore("conversations", {
            memory: memoryConversationStore,
            sqlite: sqliteConversationStore,
            postgres: postgresConversationStore,
          }),
        catch: (cause) => new PromiseFailure(cause),
      }),
      (store) => release(() => store.close()),
    );
    const interrupts = yield* Effect.acquireRelease(
      Effect.try({
        try: () =>
          openSidecarStore("interrupts", {
            memory: memoryInterruptStore,
            sqlite: sqliteInterruptStore,
            postgres: postgresInterruptStore,
          }),
        catch: (cause) => new PromiseFailure(cause),
      }),
      (store) => release(() => store.close()),
    );
    const credentialsKey = readCredentialsKeyEnv(env);
    const durableCreds: ManagedDurableCredentialStore | undefined =
      chosen === "instance"
        ? yield* Effect.acquireRelease(
            Effect.try({
              try: () =>
                database !== undefined
                  ? postgresDurableCredentialStore(database, place.name as string, { encryptionKey: credentialsKey })
                  : sqliteDurableCredentialStore(join(stateRoot, "credentials.sqlite"), {
                      encryptionKey: credentialsKey,
                    }),
              catch: (cause) => new PromiseFailure(cause),
            }),
            (store) => release(() => store.close()),
          )
        : undefined;
    const models = yield* fromPromise(() =>
      modelEnvironment(projectDir, authPath === undefined ? {} : { authPath }, liveSecrets.getCode().providers, {
        environment: () => liveSecrets.getRevealedSecrets(),
        ...(durableCreds !== undefined
          ? { credentialStore: (fallback) => overlayCredentialStore(() => durableCreds, fallback) }
          : {}),
      }),
    );
    const work = createWorkTracker();
    const codingTools = resolveCodingTools(config.codingTools);
    const presentation = agentPresentation(definition);
    const effectiveThinkingLevel = resolvedLayers.defaults.thinkingLevel ?? config.thinkingLevel;
    const effectiveMaxSteps = resolvedLayers.defaults.maxSteps ?? config.maxSteps;
    const modelSpec = options.model ?? resolvedLayers.defaults.model ?? config.model;
    const { model: modelRef, unusableDefault } = yield* Effect.try({
      try: () => resolveDefaultModel(modelSpec, options.model !== undefined, models.models),
      catch: (cause) => new PromiseFailure(cause),
    });
    const closeSignal = createCloseSignal();
    let currentRuntime: HarnessRuntimeAgent | undefined;
    let currentClose: (() => Promise<void>) | undefined;
    let earlyLost: Error | undefined;
    let leaseFenceBroken = false;
    let openedReady = false;
    const isWriteFenced = (): boolean => leaseFenceBroken || closeSignal.isClosing();

    const isRuntimeBusy = (): boolean => work.active() > 0 || (currentRuntime?.busy?.() ?? false);
    const waitUntilRuntimeIdle = async (timeoutMs: number): Promise<boolean> => {
      if (!isRuntimeBusy() || timeoutMs <= 0) return !isRuntimeBusy();
      const deadline = Date.now() + timeoutMs;
      while (isRuntimeBusy()) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return false;
        if (work.active() > 0) {
          await work.waitForIdle(remaining);
        } else {
          await new Promise((resolve) => setTimeout(resolve, Math.min(20, remaining)));
        }
      }
      return true;
    };

    const handoffInstance = (): void => {
      leaseFenceBroken = true;
      log.info(`[fastagent] handing off idle instance "${name}" to another process`);
      currentClose?.().catch((cause: unknown) =>
        log.warn(`[fastagent] handing off instance "${name}" failed: ${String(cause)}`),
      );
    };
    const stopOnLeaseLoss = (error: Error): void => {
      leaseFenceBroken = true;
      log.error(`[fastagent] ${error.message}: stopping its runs`);
      if (currentClose === undefined) {
        earlyLost = error;
        return;
      }
      currentClose().catch((cause: unknown) => log.warn(`[fastagent] stopping the runs failed: ${String(cause)}`));
    };

    const storage: HarnessStorageHandle = yield* Effect.acquireRelease(
      fromPromise(async () =>
        provider.openStorage({
          place,
          chosen,
          database,
          onLost: stopOnLeaseLoss,
          handoff: {
            canYield: () => currentClose !== undefined && !closeSignal.isClosing() && !isRuntimeBusy(),
            onHandoff: handoffInstance,
          },
        }),
      ),
      (handle) => release(() => handle.close()),
    );
    if (chosen === "instance" && database !== undefined) {
      log.info(`[fastagent] storage: ${storageDescription}`);
    }

    const workspaceCtx: WorkspaceContext = { name, workdir, stateRoot };
    const workspaceHooks = options.workspace;
    let flushChain: Promise<void> = Promise.resolve();
    const enqueueWorkspaceFlush = (strict: boolean): Promise<void> => {
      if (workspaceHooks?.flush === undefined || leaseFenceBroken) return flushChain;
      const run = async () => {
        if (leaseFenceBroken) return;
        await workspaceHooks.flush?.(workspaceCtx);
      };
      const next = flushChain.then(run, run);
      flushChain = next.catch((err: unknown) => {
        if (!strict) log.warn(`[fastagent] workspace flush for "${name}" failed: ${String(err)}`);
      });
      return strict ? next : flushChain;
    };

    yield* Effect.acquireRelease(
      fromPromise(async () => {
        if (workspaceHooks?.hydrate !== undefined) {
          await workspaceHooks.hydrate(workspaceCtx);
        }
        return work.onIdle(() => {
          if (!openedReady || closeSignal.isClosing() || leaseFenceBroken || isRuntimeBusy()) return;
          void enqueueWorkspaceFlush(false);
        });
      }),
      (unsubIdle) =>
        release(async () => {
          unsubIdle();
          if (!openedReady || leaseFenceBroken) return;
          await enqueueWorkspaceFlush(true);
        }),
    );

    const activeSandboxProvider = resolvedSandboxProvider ?? defaultSandboxProvider();
    const pickSandboxSecrets = (
      secretNames: readonly string[] | undefined,
    ): Readonly<Record<string, string>> | undefined => {
      if (secretNames === undefined || secretNames.length === 0) return undefined;
      const picked: Record<string, string> = {};
      for (const secretName of secretNames) {
        const value = liveSecrets.initialRevealedSecrets[secretName];
        if (typeof value === "string" && value.trim().length > 0) picked[secretName] = value;
      }
      // Always pass a defined object (even `{}`) so providers declaring `secretNames` fail closed under `openAgent`
      // instead of falling back to ambient host `process.env`.
      return picked;
    };
    const sandboxSecrets = pickSandboxSecrets(activeSandboxProvider.secretNames);
    const extraReadableRoots = [
      ...(resolvedSandboxProvider !== undefined || resolve(workdir) !== resolve(dir) ? [join(dir, "skills")] : []),
      ...resolvedLayers.extraReadableRoots,
    ];
    const sandboxSession: SandboxSession | undefined =
      options.inspectOnly || codingTools.length === 0 || provider.supportsSandbox !== true
        ? undefined
        : yield* Effect.acquireRelease(
            fromPromise(() =>
              activeSandboxProvider.open({
                instanceName: name,
                workdir,
                mode: selection.sandbox ?? "off",
                protectedPaths: [stateRoot, join(workdir, ".fastagent"), join(workdir, ".env")],
                ...(extraReadableRoots.length > 0 ? { extraReadableRoots } : {}),
                requiresShell: codingTools.includes("bash"),
                ...(sandboxSecrets === undefined ? {} : { secrets: sandboxSecrets }),
              }),
            ),
            (session) => release(() => session.close()),
          );

    const effectiveWorkdir = sandboxSession?.workdir ?? workdir;

    const mcp =
      options.inspectOnly || mcpServers.length === 0
        ? {
            tools: [],
            updateServers: async (_servers: unknown, opts?: { readonly onCommit?: () => void }) => {
              opts?.onCommit?.();
            },
            close: async () => {},
          }
        : yield* Effect.acquireRelease(
            fromPromise(async () => {
              const { openMcpClients } = await import("../mcp/client.ts");
              return openMcpClients(
                resolveMcpServers(
                  mcpServers,
                  liveSecrets.initialRevealedSecrets,
                  undefined,
                  workdir,
                  liveSecrets.mcpBaseEnv,
                ),
              );
            }),
            (clients) => release(() => clients.close()),
          );
    const skillTools = yield* Effect.try({
      try: () =>
        options.inspectOnly
          ? []
          : skillToolsFor(dir, codingTools, {
              skills: resolvedLayers.skills,
              hiddenSkills: resolvedLayers.hiddenSkills,
            }),
      catch: (cause) => new PromiseFailure(cause),
    });
    const bridgedMcpTools = yield* Effect.try({
      try: () => {
        const built = mcpTools(mcp.tools);
        assertNoMcpToolConflicts(liveSecrets.getCode(), built);
        assertNoSkillToolConflicts(skillTools, liveSecrets.getCode().tools, built);
        if (resolvedCodemode !== undefined) {
          assertNoCodemodeToolConflicts(liveSecrets.getCode().tools, built);
        }
        return built;
      },
      catch: (cause) => new PromiseFailure(cause),
    });

    const codemodeRuntime =
      options.inspectOnly || resolvedCodemode === undefined
        ? undefined
        : yield* Effect.acquireRelease(
            fromPromise(async () => {
              const { createCodemodeRuntime, memoryCodemodeStore, postgresCodemodeStore, sqliteCodemodeStore } =
                await import("./codemode.ts");
              const codemodeStore = openSidecarStore("codemode", {
                memory: memoryCodemodeStore,
                sqlite: sqliteCodemodeStore,
                postgres: postgresCodemodeStore,
              });
              const runtime = createCodemodeRuntime({
                config: resolvedCodemode,
                store: codemodeStore,
                isFenced: isWriteFenced,
                codingTools,
                ...(sandboxSession === undefined ? {} : { sandboxSession }),
                getProcessEnv: () => liveSecrets.getProcessEnv(),
                skillTools,
                getAuthoredTools: () => liveSecrets.getCode().tools,
                mcpTools: bridgedMcpTools,
                getSessionAllowedTools: async (sessionId) => {
                  if (currentRuntime === undefined) return undefined;
                  const session = await currentRuntime.sessions.get(sessionId);
                  return session.tools;
                },
                ...(traces?.context === undefined ? {} : { telemetry: traces.context as HarnessTelemetryContext }),
              });
              return { runtime, codemodeStore };
            }),
            ({ runtime, codemodeStore }) =>
              release(async () => {
                await runtime.close();
                await codemodeStore.close();
              }),
          );

    const interruptCoordinator = yield* fromPromise(() =>
      createInterruptCoordinator({
        store: interrupts,
        work,
        isFenced: isWriteFenced,
        ...(effectiveUnfinished === undefined ? {} : { unfinished: effectiveUnfinished }),
        ...(options.verifyApproval === undefined ? {} : { verifyApproval: options.verifyApproval }),
      }),
    );

    const runtimeAgent = yield* Effect.acquireRelease(
      fromPromise(async () => {
        const authoredToolsWithCodemode =
          codemodeRuntime === undefined
            ? liveSecrets.proxiedAuthoredTools
            : [...liveSecrets.proxiedAuthoredTools, codemodeRuntime.runtime.tool];
        const inner = await provider.openAgent({
          storage,
          definition,
          code: {
            ...liveSecrets.getCode(),
            tools: interruptCoordinator.wrapTools(authoredToolsWithCodemode),
          },
          skillTools,
          mcpTools: interruptCoordinator.wrapTools(bridgedMcpTools),
          codingTools,
          presentation,
          name,
          workdir: effectiveWorkdir,
          stateRoot,
          selection,
          ...(sandboxSession === undefined ? {} : { sandboxSession }),
          processEnv: () => liveSecrets.getProcessEnv(),
          models: interruptCoordinator.wrapModels(models.models),
          ...(modelRef === undefined ? {} : { model: modelRef }),
          ...(unusableDefault === undefined ? {} : { unusableDefault }),
          ...(effectiveThinkingLevel === undefined ? {} : { thinkingLevel: effectiveThinkingLevel }),
          ...(effectiveMaxSteps === undefined ? {} : { maxSteps: effectiveMaxSteps }),
          ...(resolvedLayers.provenance.length > 0 ? { layers: resolvedLayers.provenance } : {}),
          ...(extraReadableRoots.length > 0 ? { extraReadablePaths: extraReadableRoots } : {}),
          runsAs: options.runsAs,
          ...(effectiveUnfinished === undefined ? {} : { unfinished: effectiveUnfinished }),
          ...(traces?.context === undefined ? {} : { telemetry: traces.context as HarnessTelemetryContext }),
          work,
          commands: () => readCommands(dir, { codingTools, layers: resolvedLayers }),
          promptSections: () =>
            definitionSections(dir, {
              workdir: effectiveWorkdir,
              source: definition.source === true,
              runsAs: options.runsAs,
              codingTools,
              hasSkillTool: skillTools.length > 0,
              layers: resolvedLayers,
              ...(codemodeRuntime === undefined
                ? {}
                : { codemodeSection: () => codemodeRuntime.runtime.renderPromptSection() }),
            }),
          renderSystemPrompt: () =>
            renderDefinitionPrompt(dir, {
              workdir: effectiveWorkdir,
              source: definition.source === true,
              runsAs: options.runsAs,
              codingTools,
              hasSkillTool: skillTools.length > 0,
              layers: resolvedLayers,
              ...(codemodeRuntime === undefined
                ? {}
                : { codemodeSection: () => codemodeRuntime.runtime.renderPromptSection() }),
            }),
        });
        const withCodemode = codemodeRuntime === undefined ? inner : codemodeRuntime.runtime.wrapAgent(inner);
        return interruptCoordinator.wrapAgent(withCodemode);
      }),
      (agent) => release(() => agent.close()),
    );
    const createLazyAuthManager = (): AuthManager => {
      let closed = false;
      let inner: Promise<AuthManager> | undefined;
      const load = (): Promise<AuthManager> => {
        inner ??= import("./models/remote-auth.ts")
          .then(({ createAuthManager }) => {
            const manager = createAuthManager({
              models,
              durableStore: durableCreds as ManagedDurableCredentialStore,
              providers: () => liveSecrets.getCode().providers,
              environment: () => liveSecrets.getRevealedSecrets(),
              work,
            });
            if (closed) manager.close();
            return manager;
          })
          .catch((error: unknown) => {
            inner = undefined;
            throw error;
          });
        return inner;
      };
      return {
        providers: () => load().then((m) => m.providers()),
        startLogin: (request) => load().then((m) => m.startLogin(request)),
        getLogin: (flowId, waitOptions) => load().then((m) => m.getLogin(flowId, waitOptions)),
        submitInput: (flowId, input, submitOptions) => load().then((m) => m.submitInput(flowId, input, submitOptions)),
        cancelLogin: (flowId) => load().then((m) => m.cancelLogin(flowId)),
        logout: (providerId) => load().then((m) => m.logout(providerId)),
        close() {
          closed = true;
          void inner?.then(
            (m) => m.close(),
            () => undefined,
          );
        },
      };
    };
    const auth: AuthManager | undefined =
      durableCreds !== undefined
        ? yield* Effect.acquireRelease(Effect.sync(createLazyAuthManager), (manager) => release(() => manager.close()))
        : undefined;

    const closedGate = Promise.withResolvers<void>();
    runtimeAgent.subscribeClose?.(closeSignal.mark);
    closeSignal.subscribe(() => trackInFlightClose(storageKey, closedGate.promise));
    if (auth !== undefined) {
      closeSignal.subscribe(() => auth.close());
    }
    const closeOutcome = Ref.makeUnsafe<Deferred.Deferred<void, PromiseFailure> | undefined>(undefined);
    const closeAgentEffect = Effect.fn("serving.closeAgent")(function* () {
      const decision = yield* Ref.modify(
        closeOutcome,
        (
          current,
        ): readonly [
          {
            readonly isLeader: boolean;
            readonly deferred: Deferred.Deferred<void, PromiseFailure>;
          },
          Deferred.Deferred<void, PromiseFailure>,
        ] => {
          if (current !== undefined) return [{ isLeader: false, deferred: current }, current];
          const next = Deferred.makeUnsafe<void, PromiseFailure>();
          return [{ isLeader: true, deferred: next }, next];
        },
      );
      if (!decision.isLeader) return yield* Deferred.await(decision.deferred);
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          yield* Ref.set(recordFailures, true);
          yield* Scope.close(lifetime, Exit.void).pipe(Effect.ensuring(Effect.sync(() => closedGate.resolve())));
          const failures = yield* Ref.get(cleanupFailures);
          const finalExit =
            failures.length === 0
              ? Exit.void
              : Exit.fail(
                  new PromiseFailure(
                    failures.length === 1 ? failures[0] : new AggregateError(failures, "Agent close failed"),
                  ),
                );
          yield* Deferred.done(decision.deferred, finalExit);
        }),
      );
      return yield* Deferred.await(decision.deferred);
    });

    let wrappedClose: Promise<void> | undefined;
    const wrappedAgent: ServingAgent = {
      ...runtimeAgent,
      closed: closedGate.promise,
      ready: () => !closeSignal.isClosing(),
      subscribeClose: closeSignal.subscribe,
      close: () => {
        closeSignal.mark();
        if (wrappedClose === undefined) {
          wrappedClose = runServingPromise(closeAgentEffect());
          trackInFlightClose(storageKey, wrappedClose);
        }
        return wrappedClose;
      },
    };
    currentRuntime = runtimeAgent;
    currentClose = () => wrappedAgent.close();
    if (earlyLost !== undefined) {
      currentClose().catch((cause: unknown) => log.warn(`[fastagent] stopping the runs failed: ${String(cause)}`));
    }
    void runtimeAgent.closed?.then(
      () =>
        wrappedAgent.close().catch((error: unknown) => {
          log.warn(`[fastagent] closing after runtime shutdown failed: ${String(error)}`);
        }),
      () =>
        wrappedAgent.close().catch((error: unknown) => {
          log.warn(`[fastagent] closing after runtime shutdown failed: ${String(error)}`);
        }),
    );
    const invoker = createInvoker(wrappedAgent, conversations, {
      keyPrefix: `${selection.harness}:`,
      isFenced: isWriteFenced,
    });
    openedReady = true;

    const servingResult: OpenedServing = {
      agent: wrappedAgent,
      invoker,
      busy: isRuntimeBusy,
      waitForIdle: waitUntilRuntimeIdle,
      updateSecrets: (nextInput) =>
        runServingPromise(
          liveSecrets.updateSecretsEffect(nextInput, {
            isClosing: () => closeSignal.isClosing(),
            mcp,
            models,
          }),
        ),
      harness: selection.harness,
      ...(selection.sandbox === undefined ? {} : { sandbox: selection.sandbox }),
      ...(resolvedSandboxProvider !== undefined
        ? { sandboxProvider: resolvedSandboxProvider.name }
        : selection.sandbox !== undefined && selection.sandbox !== "off"
          ? { sandboxProvider: "local" }
          : {}),
      ...(auth === undefined ? {} : { auth }),
      definition,
      name,
      get code() {
        return liveSecrets.getCode();
      },
      config,
      get secrets() {
        return liveSecrets.getRedactedSecrets();
      },
      models,
      agentDir: projectDir,
      workdir,
      stateRoot,
      ...(resolvedLayers.provenance.length > 0 ? { layers: resolvedLayers.provenance } : {}),
      ...(effectiveThinkingLevel === undefined ? {} : { thinkingLevel: effectiveThinkingLevel }),
      ...(effectiveMaxSteps === undefined ? {} : { maxSteps: effectiveMaxSteps }),
      ...(storageKey === undefined ? {} : { storageKey }),
    };
    return servingResult;
  }).pipe(
    Scope.provide(lifetime),
    Effect.onError(() => {
      const rollbackGate = Promise.withResolvers<void>();
      trackInFlightClose(storageKey, rollbackGate.promise);
      return Scope.close(lifetime, Exit.void).pipe(Effect.ensuring(Effect.sync(() => rollbackGate.resolve())));
    }),
  );
});

export function openServing(definition: AgentDefinition, options: OpenServingOptions): Promise<OpenedServing> {
  return runServingPromise(openServingEffect(definition, options));
}
