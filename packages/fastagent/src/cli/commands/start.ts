/** Production serving. */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as Redacted from "effect/Redacted";
import { prepareDeployment, storageOwnerFromEnv } from "../../deploy/workspace.ts";
import { isDeployedWorkspace, isUnderDir, INSTANCE_ROOT_ENV } from "../../paths.ts";
import { decodeRuntimeCliEnv, readDatabaseUrlEnv } from "../../process-env.ts";
import { log, setLogLevel } from "../../log.ts";
import { loadProjectBuild } from "../../definition/built.ts";
import type { AgentDefinition } from "../../definition/definition.ts";
import { isRemoteSandboxSetting, resolveCodingTools } from "../../harnesses/config.ts";
import { openServing } from "../../harnesses/instance-lifecycle.ts";
import { type InstanceFlags, instanceInputs } from "../instance.ts";
import { DEFAULT_HTTP_PORT, serveAgent, type ServedAgent } from "../../service.ts";
import { failStartup, failUsage } from "../fail.ts";
import { unmarkDevServe } from "../../serving-command.ts";
import { cliMountOptions, parseBind, parsePort, parseProtocols, serveService } from "../serve.ts";
import { enterAgentCommand, reportAssembly, selectHarnessOrExit } from "../shared.ts";

export interface StartOptions {
  port?: string;
  bind?: string;
  model?: string;
  harness?: string;
  sandbox?: string;
  layer?: readonly string[];
  protocols?: string;
  input?: boolean;
  instance?: InstanceFlags;
}

export async function runStart(dirArg: string, opts: StartOptions): Promise<void> {
  const portFlag = parsePort(opts.port, "--port", "flag");
  const bindFlag = parseBind(opts.bind);
  parseProtocols(opts.protocols, "--protocols", "flag");
  setLogLevel("info");
  unmarkDevServe();
  // Deployed storage refusals (no mount, a held lease, a missing `flock`, another agent's storage) are the operator's only
  // clue in a crash-looping container.
  const service = await openStartService(dirArg, opts).catch(failStartup);
  // An unset bind stays the wildcard: this is the container posture, and a published port needs it.
  serveService(service, {
    port: portFlag ?? parsePort(decodeRuntimeCliEnv().port, "PORT env", "env") ?? DEFAULT_HTTP_PORT,
    ...(bindFlag === undefined ? {} : { host: bindFlag }),
  });
}

/**
 * On a deployed box (the generated image marks it), TAKE the storage: it is mounted, held by this process, and this
 * agent's; it becomes the instance's root. Stateless PostgreSQL containers (`FASTAGENT_DATABASE_URL` with
 * `codingTools: false` or a remote `SandboxProvider`) store no durable state or local workspace on disk, so they skip
 * the `/data` volume mount requirement while still enforcing `FASTAGENT_NAME`.
 */
async function prepareStartWorkspace(
  owner: string,
  definition: AgentDefinition,
  sandboxFlag: string | undefined,
): Promise<string> {
  const dbUrl = readDatabaseUrlEnv();
  const hasPostgres = dbUrl !== undefined && Redacted.value(dbUrl).trim() !== "";
  const codingTools = resolveCodingTools(definition.config.codingTools);
  const sandbox = sandboxFlag ?? decodeRuntimeCliEnv().sandbox ?? definition.config.sandbox;
  let remoteSandbox = false;
  if (hasPostgres && codingTools.length > 0 && sandbox !== undefined) {
    try {
      remoteSandbox = isRemoteSandboxSetting(sandbox);
    } catch (error) {
      if (sandboxFlag !== undefined) failUsage(error instanceof Error ? error.message : String(error));
      throw error;
    }
  }
  const statelessPostgres = hasPostgres && (codingTools.length === 0 || remoteSandbox);
  if (statelessPostgres) {
    return join(tmpdir(), "fastagent-stateless", `${owner}-${randomUUID()}`);
  }
  const storage = decodeRuntimeCliEnv().instanceRoot;
  if (!storage) throw new Error(`${INSTANCE_ROOT_ENV} is required for a deployment`);
  const root = resolve(storage);
  await prepareDeployment(root, owner);
  return root;
}

/** Take the storage on a deployed box, then open the built definition in `dirArg` and serve it. */
async function openStartService(dirArg: string, opts: StartOptions): Promise<ServedAgent> {
  const deployed = isDeployedWorkspace();
  const deployedOwner = deployed ? storageOwnerFromEnv() : undefined;
  // The build, never the source: refused when there is none or the project has moved on.
  let built: Promise<AgentDefinition> | undefined;
  const loadBuilt = (dir: string) => (built ??= loadProjectBuild(dir, { checkSources: !deployed }));
  const deployedRoot =
    deployedOwner !== undefined
      ? await prepareStartWorkspace(deployedOwner, await loadBuilt(resolve(dirArg)), opts.sandbox)
      : undefined;
  const instanceFlags =
    deployedRoot === undefined ? opts.instance : { ...opts.instance, root: opts.instance?.root ?? deployedRoot };
  const { agentDir, modelSpec, instance, layers } = await enterAgentCommand(
    dirArg,
    { ...opts, ...(instanceFlags === undefined ? {} : { instance: instanceFlags }) },
    undefined,
    loadBuilt,
  );
  const definition = await loadBuilt(agentDir);
  const selection = selectHarnessOrExit(definition.config, opts, instance.configEnv);
  const opened = await openServing(definition, {
    model: modelSpec,
    harness: selection.harness,
    ...(opts.sandbox === undefined ? {} : { sandbox: opts.sandbox }),
    ...(layers.length > 0 ? { layers } : {}),
    ...instanceInputs(agentDir, { mode: "start", instance }),
  });
  await reportAssembly(opened, modelSpec);
  if (isUnderDir(opened.stateRoot, agentDir)) {
    log.info(
      "[fastagent] note: state lives under the definition; use FASTAGENT_ROOT on persistent storage for deployment.",
    );
  }
  return serveAgent(opened, cliMountOptions(opts.protocols));
}
