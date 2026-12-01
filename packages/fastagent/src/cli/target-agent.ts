/**
 * Shared target-agent opener for CLI inspection/control commands (`session`, `interrupt`) that operate against
 * a remote deployment (`--url` / `--remote`), a running local serve (`owner.ts`), or local storage directly.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import * as Redacted from "effect/Redacted";
import type { Agent } from "@fastagent-sh/client/agent-api";
import { connectAgent } from "@fastagent-sh/client";
import type { AgentDefinition } from "../definition/definition.ts";
import { loadSourceDefinition, modelSpecFor } from "../harnesses/assembly.ts";
import { openServing } from "../harnesses/instance-lifecycle.ts";
import { log } from "../log.ts";
import { resolveStateRoot } from "../paths.ts";
import { readDatabaseUrlEnv } from "../process-env.ts";
import { type RemoteTargetFlags, resolveRemoteTarget } from "./deployment.ts";
import { agentDirOrExit, failStartup, failUsage } from "./fail.ts";
import { type InstanceFlags, enterInstance, instanceInputs } from "./instance.ts";
import { reachOwner } from "./owner.ts";
import { selectHarnessOrExit, loadCliLayersOrExit } from "./shared.ts";

export interface CliTargetAgentOptions extends RemoteTargetFlags {
  harness?: string;
  sandbox?: string;
  layer?: readonly string[];
  instance?: InstanceFlags;
}

export interface TargetAgentContext {
  readonly agent: Agent;
  /** Loaded local definition when operating in a local agent directory (undefined for `--url` / `--remote`). */
  readonly definition?: AgentDefinition;
}

export async function withCliTargetAgent<T>(
  dirArg: string,
  opts: CliTargetAgentOptions,
  mode: {
    readonly readOnly: boolean;
    readonly loadDefinitionForOwner?: boolean;
    readonly onEmptyLocalStorage: () => T;
  },
  work: (ctx: TargetAgentContext) => Promise<T>,
): Promise<T> {
  const remoteTarget = await resolveRemoteTarget(dirArg, opts, opts.instance);
  if (remoteTarget !== undefined) {
    if (
      opts.harness !== undefined ||
      opts.sandbox !== undefined ||
      (opts.layer !== undefined && opts.layer.length > 0)
    ) {
      const flagName = opts.remote !== undefined ? "--remote" : "--url";
      failUsage(`--harness/--sandbox/--layer configures a local run, and ${flagName} calls a served instance`);
    }
    return work({ agent: remoteTarget.agent });
  }

  const agentDir = agentDirOrExit(resolve(dirArg));
  const instance = enterInstance(agentDir, opts.instance);
  let definition: AgentDefinition | undefined;
  if (mode.loadDefinitionForOwner === true) {
    definition = await loadSourceDefinition(agentDir).catch(failStartup);
  }

  const stateRoot = resolveStateRoot(agentDir, instance.configEnv);
  const owner = await reachOwner(stateRoot);
  if (
    owner !== undefined &&
    opts.harness === undefined &&
    opts.sandbox === undefined &&
    (opts.layer === undefined || opts.layer.length === 0)
  ) {
    const client = connectAgent(owner.url, { apiKey: owner.key });
    return work(definition === undefined ? { agent: client } : { agent: client, definition });
  }

  definition ??= await loadSourceDefinition(agentDir).catch(failStartup);
  const loadedLayers = loadCliLayersOrExit(opts.layer, instance.configEnv, process.cwd());
  const selection = selectHarnessOrExit(definition.config, opts, instance.configEnv);

  const dbUrl = readDatabaseUrlEnv();
  const hasPg = dbUrl !== undefined && Redacted.value(dbUrl).trim() !== "";
  if (!hasPg && !existsSync(join(stateRoot, "agent.sqlite"))) {
    return mode.onEmptyLocalStorage();
  }

  const effectiveConfig =
    loadedLayers.resolved.defaults.model === undefined
      ? definition.config
      : { ...definition.config, model: loadedLayers.resolved.defaults.model };
  const modelSpec = modelSpecFor(effectiveConfig, undefined, instance.configEnv);
  const opened = await openServing(definition, {
    ...(modelSpec === undefined ? {} : { model: modelSpec }),
    harness: selection.harness,
    ...(opts.sandbox === undefined ? {} : { sandbox: opts.sandbox }),
    ...(loadedLayers.layers.length > 0 ? { layers: loadedLayers.layers } : {}),
    ...(mode.readOnly ? { inspectOnly: true } : {}),
    ...instanceInputs(agentDir, { instance }),
  }).catch(failStartup);

  try {
    return await work({ agent: opened.agent, definition });
  } finally {
    await opened.agent.close().catch((error: unknown) => {
      log.warn(`[fastagent] closing local instance failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
}
