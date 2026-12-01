/**
 * `fastagent dev`: a SUPERVISOR that spawns a worker (this command with FASTAGENT_DEV_WORKER set) to assemble + serve,
 * restarting it on agent edits.
 */
import { listenForRestart, resolveDevEnvSecrets, runDevSupervisor } from "../dev-supervisor.ts";
import { log, setLogLevel } from "../../log.ts";
import { markDevServe } from "../../serving-command.ts";
import { loadSourceDefinition } from "../../harnesses/assembly.ts";
import { HARNESS_ENV, SANDBOX_ENV, SANDBOX_PROVIDER_ENV, resolveHarnessSelection } from "../../harnesses/config.ts";
import { openServing } from "../../harnesses/instance-lifecycle.ts";
import { INSTANCE_NAME_ENV } from "../../instance-name.ts";
import { INSTANCE_ROOT_ENV } from "../../paths.ts";
import { decodeRuntimeCliEnv, readProcessEnv } from "../../process-env.ts";
import { DEFAULT_HTTP_PORT, serveAgent } from "../../service.ts";
import { valueFileOf } from "../../value-file.ts";
import { failStartup, failUsage } from "../fail.ts";
import { ownerKey } from "../owner.ts";
import { PROTOCOLS_ENV, cliMountOptions, parseBind, parsePort, parseProtocols, serveService } from "../serve.ts";
import { type EnteredInstance, type InstanceFlags, instanceInputs } from "../instance.ts";
import { enterAgentCommand, reportAssembly } from "../shared.ts";

/**
 * `dev` binds loopback unless `--bind` says otherwise: a dev serve carries the agent's full tool authority and lands on
 * networks its author does not own. `--bind 0.0.0.0` gives back the reach a container or a phone needs.
 */
const DEV_BIND = "127.0.0.1";

export interface DevOptions {
  port?: string;
  bind?: string;
  model?: string;
  harness?: string;
  sandbox?: string;
  sandboxProvider?: string;
  protocols?: string;
  /** false ⇔ `--no-watch`. */
  watch?: boolean;
  /** false ⇔ `--no-input`. */
  input?: boolean;
  instance?: InstanceFlags;
}

export async function runDev(dirArg: string, opts: DevOptions): Promise<void> {
  parsePort(opts.port, "--port", "flag");
  parseBind(opts.bind);
  parseProtocols(opts.protocols, "--protocols", "flag");
  setLogLevel("debug"); // dev posture: verbose, includes the debug turn trace (content) — supervisor and worker both
  markDevServe(); // the worker inherits this mark
  // Snapshot ambient shell env before enterAgentCommand merges initial .secrets/.env into process.env.
  const ambientShellEnv = { ...readProcessEnv() };
  const isWorker = decodeRuntimeCliEnv().devWorker;
  let instanceBusy: (() => boolean) | undefined;
  let reloadWorkerEnv: (() => Promise<void>) | undefined;
  let queuedEnvReload = false;
  // First, so a restart or env reload asked for while the worker is still assembling is heard.
  if (isWorker) {
    const onRestart = listenForRestart(() => process.kill(process.pid, "SIGTERM"), {
      busy: () => (instanceBusy?.() ? 1 : 0),
    });
    process.on("message", (msg: unknown) => {
      if ((msg as { type?: unknown } | null)?.type === "reload-env") {
        if (reloadWorkerEnv !== undefined) {
          void reloadWorkerEnv();
        } else {
          queuedEnvReload = true;
        }
        return;
      }
      onRestart(msg);
    });
  }
  // The model is picked ONCE, in the parent process (a TTY; watch and --no-watch both).
  const { agentDir, modelSpec, pickedModel, instance } = await enterAgentCommand(dirArg, {
    ...opts,
    ...(isWorker ? { input: false } : {}),
  });
  if (isWorker || opts.watch === false) {
    await serveOnce(agentDir, modelSpec, instance, opts, ambientShellEnv, {
      onBusy: (busy) => {
        instanceBusy = busy;
      },
      onReloadEnv: (handler) => {
        reloadWorkerEnv = handler;
        if (queuedEnvReload) {
          queuedEnvReload = false;
          void handler();
        }
      },
    });
    return;
  }
  if (opts.harness !== undefined || opts.sandbox !== undefined || opts.sandboxProvider !== undefined) {
    const def = await loadSourceDefinition(agentDir).catch(failStartup);
    try {
      resolveHarnessSelection(
        def.config,
        {
          ...(opts.harness === undefined ? {} : { harness: opts.harness }),
          ...(opts.sandbox === undefined ? {} : { sandbox: opts.sandbox }),
          ...(opts.sandboxProvider === undefined ? {} : { sandboxProvider: opts.sandboxProvider }),
        },
        instance.configEnv,
      );
    } catch (error) {
      failUsage(error instanceof Error ? error.message : String(error));
    }
  }
  await runDevSupervisor(
    agentDir,
    {
      ...(pickedModel === undefined ? {} : { FASTAGENT_MODEL: pickedModel }),
      ...(opts.instance?.root === undefined || instance.root === undefined
        ? {}
        : { [INSTANCE_ROOT_ENV]: instance.root }),
      ...(opts.instance?.name === undefined || instance.name === undefined
        ? {}
        : { [INSTANCE_NAME_ENV]: instance.name }),
      ...(opts.harness === undefined ? {} : { [HARNESS_ENV]: opts.harness }),
      ...(opts.sandbox === undefined ? {} : { [SANDBOX_ENV]: opts.sandbox }),
      ...(opts.sandboxProvider === undefined ? {} : { [SANDBOX_PROVIDER_ENV]: opts.sandboxProvider }),
      ...(opts.protocols === undefined ? {} : { [PROTOCOLS_ENV]: opts.protocols }),
    },
    ambientShellEnv,
  );
}

/** Assemble the agent and serve it once (the dev worker; also the --no-watch path). */
async function serveOnce(
  agentDir: string,
  modelSpec: string,
  instance: EnteredInstance,
  opts: DevOptions,
  ambientShellEnv: Readonly<Record<string, string | undefined>>,
  hooks?: {
    readonly onBusy?: (busy: () => boolean) => void;
    readonly onReloadEnv?: (handler: () => Promise<void>) => void;
  },
): Promise<void> {
  const portFlag = parsePort(opts.port, "--port", "flag");
  const host = parseBind(opts.bind) ?? DEV_BIND;
  const opened = await loadSourceDefinition(agentDir)
    .then((definition) => {
      const selection = resolveHarnessSelection(
        definition.config,
        {
          ...(opts.harness === undefined ? {} : { harness: opts.harness }),
          ...(opts.sandbox === undefined ? {} : { sandbox: opts.sandbox }),
          ...(opts.sandboxProvider === undefined ? {} : { sandboxProvider: opts.sandboxProvider }),
        },
        instance.configEnv,
      );
      return openServing(definition, {
        model: modelSpec,
        harness: selection.harness,
        ...(selection.sandbox === undefined ? {} : { sandbox: selection.sandbox }),
        ...(selection.sandboxProvider === undefined ? {} : { sandboxProvider: selection.sandboxProvider }),
        ...instanceInputs(agentDir, { instance }),
      });
    })
    .catch(failStartup);
  hooks?.onBusy?.(() => opened.busy());
  hooks?.onReloadEnv?.(async () => {
    try {
      const nextSecrets = resolveDevEnvSecrets(ambientShellEnv, valueFileOf(agentDir));
      await opened.updateSecrets(nextSecrets);
      log.info("[fastagent] reloaded secrets in place");
    } catch (error) {
      log.warn(`[fastagent] secret reload refused: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  await reportAssembly(opened, modelSpec);
  // This machine's other commands reach the instance through the serve that owns it (owner.ts).
  const key = ownerKey();
  const mount = cliMountOptions(opts.protocols);
  const service = await serveAgent(opened, { ...mount, apiKeys: [...(mount.apiKeys ?? []), key] }).catch(failStartup);
  serveService(service, { port: portFlag ?? DEFAULT_HTTP_PORT, host }, { stateRoot: opened.stateRoot, key });
}
