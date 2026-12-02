/**
 * `fastagent info [--json]`: print what the directory builds into, WITHOUT opening or serving the agent: it
 * reads the directory and the environment, never the instance's storage, so it answers beside a running serve.
 */
import { type AgentInfo, parseModelRef } from "@fastagent-sh/client/agent-api";
import { definedValues } from "../../declared-secrets.ts";
import { resolve } from "node:path";
import { describeSecrets, missingSecrets } from "../../declared-secrets.ts";
import { enteredInstanceName, instanceName } from "../../instance-name.ts";
import { type RemoteTargetFlags, resolveRemoteTarget } from "../deployment.ts";
import { type InstanceFlags, enterInstance } from "../instance.ts";
import { modelEnvironment } from "../../harnesses/models/environment.ts";
import {
  CODEMODE_TOOL_NAME,
  agentPresentation,
  applyHarnessCapabilities,
  resolveCodemodeConfig,
  resolveCodingTools,
} from "../../harnesses/config.ts";
import { codeSecrets, groupDeclaredSecrets } from "../../definition/definition.ts";
import { buildDefinition, loadSourceDefinition, modelSpecFor } from "../../harnesses/assembly.ts";
import { resolveHarnessProvider } from "../../harnesses/harness-loader.ts";
import { describeInstanceStorage } from "../../harnesses/instance-lifecycle.ts";
import { readCommands, resolveEffectiveSkills, skillWarnings } from "../../harnesses/text.ts";
import { declareMcp, mcpSecrets, mergeMcpDeclarations } from "../../mcp/config.ts";
import * as Redacted from "effect/Redacted";
import { DATABASE_URL_ENV, resolveStateRoot, resolveWorkdir } from "../../paths.ts";
import { readDatabaseUrlEnv, readProcessEnv } from "../../process-env.ts";
import { agentDirOrExit, failStartup, failUsage, formatAgentRefusal } from "../fail.ts";
import { loadCliLayersOrExit, selectHarnessOrExit } from "../shared.ts";

export interface InfoOptions extends RemoteTargetFlags {
  json?: boolean;
  model?: string;
  harness?: string;
  sandbox?: string;
  layer?: readonly string[];
  instance?: InstanceFlags;
}

function printRemoteInfo(info: AgentInfo, where: string, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(info, null, 2));
    return;
  }
  const line = (label: string, value: string): void => console.log(`${`${label}:`.padEnd(13)} ${value}`);
  line("agent", `${info.name} — ${where}`);
  if (info.agent.name !== info.name || info.agent.description !== undefined) {
    line("program", `${info.agent.name}${info.agent.description === undefined ? "" : ` — ${info.agent.description}`}`);
  }
  if (info.starters !== undefined && info.starters.length > 0) {
    line("starters", info.starters.map((starter) => JSON.stringify(starter)).join(", "));
  }
  if (info.layers !== undefined && info.layers.length > 0) {
    line("layers", info.layers.map((layer) => layer.id).join(" -> "));
  }
  const defaultModel = info.defaultModel ?? info.models[0];
  if (defaultModel !== undefined) {
    line("model", `${defaultModel.provider}/${defaultModel.modelId}`);
  }
  line("tools", info.tools.map((tool) => tool.name).join(", ") || "(none)");
  line("commands", info.commands.map((cmd) => `/${cmd.name}`).join(", ") || "(none)");
}

export async function runInfo(dirArg: string, opts: InfoOptions): Promise<void> {
  if (opts.url !== undefined || opts.remote !== undefined || opts.key !== undefined) {
    const remoteTarget = await resolveRemoteTarget(dirArg, opts, opts.instance);
    if (remoteTarget !== undefined) {
      if (
        opts.model !== undefined ||
        opts.harness !== undefined ||
        opts.sandbox !== undefined ||
        (opts.layer !== undefined && opts.layer.length > 0)
      ) {
        const flagName = opts.remote !== undefined ? "--remote" : "--url";
        failUsage(
          `--model/--harness/--sandbox/--layer configures a local run, and ${flagName} calls a served instance`,
        );
      }
      const remoteInfo = await remoteTarget.agent
        .info()
        .catch((error: unknown) => failStartup(formatAgentRefusal(error)));
      printRemoteInfo(remoteInfo, remoteTarget.label, opts.json === true);
      return;
    }
  }
  const agentDir = agentDirOrExit(resolve(dirArg));
  const instance = enterInstance(agentDir, opts.instance); // code may read its secrets, and fetch, when it is built
  const configEnv = instance.configEnv;
  const hostEnv = readProcessEnv();
  const workdir = resolveWorkdir(agentDir, configEnv);
  const definition = await loadSourceDefinition(agentDir).catch(failStartup);
  const { config } = definition;
  const { resolved: resolvedLayers } = loadCliLayersOrExit(opts.layer, configEnv, process.cwd());
  const rawSelection = selectHarnessOrExit(config, opts, configEnv);
  const resolvedProvider =
    rawSelection.harness === "pi-durable"
      ? undefined
      : await resolveHarnessProvider(rawSelection.harness, agentDir).catch((error: unknown) =>
          opts.harness !== undefined
            ? failUsage(error instanceof Error ? error.message : String(error))
            : failStartup(error),
        );
  const harnessSelection = (() => {
    if (resolvedProvider === undefined) return rawSelection;
    try {
      return applyHarnessCapabilities(rawSelection, resolvedProvider);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return opts.sandbox !== undefined ? failUsage(message) : failStartup(error);
    }
  })();
  const entered = instance.name ?? enteredInstanceName(configEnv);
  const name = instanceName(definition.name, entered);
  const presentation = agentPresentation(definition);
  const program = presentation.agent;
  const effectiveThinkingLevel = resolvedLayers.defaults.thinkingLevel ?? config.thinkingLevel;
  const effectiveMaxSteps = resolvedLayers.defaults.maxSteps ?? config.maxSteps;
  const modelSpec = modelSpecFor(
    resolvedLayers.defaults.model === undefined ? config : { ...config, model: resolvedLayers.defaults.model },
    opts.model,
    configEnv,
  );
  const mergedMcp = (() => {
    try {
      return mergeMcpDeclarations(declareMcp(config.mcpServers, definition.dir), resolvedLayers.mcpDeclarations);
    } catch (error) {
      return failStartup(error);
    }
  })();
  const declared = (() => {
    try {
      return [...codeSecrets(definition), ...mcpSecrets(mergedMcp)];
    } catch (error) {
      return failStartup(error);
    }
  })();
  const unsetSecrets = missingSecrets(declared, hostEnv);
  // Built only when every required secret has a value: building is what reads them. A module that is not what its
  // directory holds is said as the refusal `dev` and `start` would stop on.
  const code =
    unsetSecrets.length === 0
      ? await Promise.resolve()
          .then(() => buildDefinition(definition, hostEnv))
          .catch(failStartup)
      : undefined;
  const models = await modelEnvironment(agentDir, {}, code?.providers ?? [], {
    environment: definedValues(hostEnv),
  });
  const parsedModel = modelSpec === undefined ? undefined : parseModelRef(modelSpec);
  const modelError =
    modelSpec === undefined ||
    (parsedModel !== undefined && models.models.getModel(parsedModel.provider, parsedModel.modelId) !== undefined)
      ? undefined
      : parsedModel === undefined
        ? `invalid model "${modelSpec}": expected "provider/modelId"`
        : `no provider "${parsedModel.provider}" offers "${parsedModel.modelId}"`;
  const stateRoot = resolveStateRoot(agentDir, configEnv);
  const databaseUrl = readDatabaseUrlEnv();
  const storageEnv: Readonly<Record<string, string | undefined>> =
    databaseUrl === undefined ? configEnv : { ...configEnv, [DATABASE_URL_ENV]: Redacted.value(databaseUrl) };
  const storagePlace = { stateRoot, env: storageEnv, ...(entered === undefined ? {} : { name: entered }) };
  const codingTools = [...resolveCodingTools(config.codingTools)];
  const codemodeEnabled = resolveCodemodeConfig(config.codemode) !== undefined;
  const reportedTools =
    code === undefined
      ? null
      : [...code.tools.map(({ name }) => name), ...(codemodeEnabled ? [CODEMODE_TOOL_NAME] : [])];
  const commands = readCommands(agentDir, { codingTools, layers: resolvedLayers }).map(({ name, description }) => ({
    name,
    description: description ?? null,
  }));
  const skills = resolveEffectiveSkills(agentDir, resolvedLayers.skills, resolvedLayers.hiddenSkills).map((skill) => ({
    name: skill.name,
    description: skill.description,
    license: skill.license ?? null,
    compatibility: skill.compatibility ?? null,
    metadata: skill.metadata ?? null,
    allowedTools: skill.allowedTools ?? null,
    disableModelInvocation: skill.disableModelInvocation,
  }));
  const invalidSkills = skillWarnings(agentDir);
  const auth = models.auth;
  const mcp = mergedMcp.map(({ name, server }) => ({
    name,
    transport: server.type ?? "stdio",
    ...(server.type === "http" ? { url: server.url } : {}),
  }));

  const sandboxProviderName = harnessSelection.sandboxProvider ?? harnessSelection.sandboxProviderInstance?.name;

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          agentDir,
          name: name,
          agent: { name: program.name, description: program.description ?? null },
          starters: presentation.starters ?? [],
          harness: harnessSelection.harness,
          sandbox: harnessSelection.sandbox ?? null,
          sandboxProvider: sandboxProviderName ?? null,
          layers: resolvedLayers.provenance,
          model: modelSpec ?? null,
          modelError: modelError ?? null,
          thinkingLevel: effectiveThinkingLevel ?? null,
          maxSteps: effectiveMaxSteps ?? null,
          codemode: codemodeEnabled,
          codingTools,
          tools: reportedTools,
          mcp,
          skills,
          skillWarnings: invalidSkills,
          commands,
          secrets: groupDeclaredSecrets(declared),
          unsetSecrets: unsetSecrets.map(({ name }) => name),
          workdir,
          stateRoot,
          storage: describeInstanceStorage(storagePlace),
          authPath: auth?.path ?? null,
          fallbackAuthPath: auth?.fallback ?? null,
        },
        null,
        2,
      ),
    );
    return;
  }
  const line = (label: string, value: string): void => console.log(`${`${label}:`.padEnd(13)} ${value}`);
  /** A continuation under the previous line, aligned to the same column (no label, so no bare colon). */
  const cont = (value: string): void => console.log(`${"".padEnd(13)} ${value}`);
  line("agent", `${name} — ${agentDir}`);
  if (program.name !== name || program.description !== undefined) {
    line("program", `${program.name}${program.description === undefined ? "" : ` — ${program.description}`}`);
  }
  if (presentation.starters !== undefined)
    line("starters", presentation.starters.map((starter) => JSON.stringify(starter)).join(", "));
  const sandboxSummary =
    harnessSelection.sandbox !== undefined
      ? sandboxProviderName !== undefined
        ? `${harnessSelection.harness} (sandbox: ${harnessSelection.sandbox} via ${sandboxProviderName})`
        : `${harnessSelection.harness} (sandbox: ${harnessSelection.sandbox})`
      : harnessSelection.harness;
  line("harness", sandboxSummary);
  if (resolvedLayers.provenance.length > 0) {
    line("layers", resolvedLayers.provenance.map((layer) => layer.id).join(" -> "));
  }
  line("model", modelSpec ?? "(not set — pass --model, set FASTAGENT_MODEL, or model in fastagent.config.ts)");
  if (modelError) cont(`⚠ does not resolve: ${modelError}`);
  if (effectiveThinkingLevel) line("thinking", effectiveThinkingLevel);
  if (effectiveMaxSteps !== undefined) line("max steps", String(effectiveMaxSteps));
  const unbuilt = "(not built: a required secret has no value)";
  line("coding tools", codingTools.join(", ") || "(none)");
  line("tools", reportedTools !== null ? reportedTools.join(", ") || "(none)" : unbuilt);
  line("mcp", mcp.map((server) => `${server.name} (${server.transport})`).join(", ") || "(none)");
  if (skills.length > 0 || invalidSkills.length > 0) {
    line("skills", skills.map(({ name: skillName }) => skillName).join(", ") || "(none)");
  }
  for (const issue of invalidSkills) cont(`⚠ ${issue}`);
  line("commands", commands.map(({ name }) => `/${name}`).join(", ") || "(none)");
  line("secrets", declared.length > 0 ? describeSecrets(declared) : "(none declared)");
  if (unsetSecrets.length > 0) {
    cont(`⚠ dev, start and deployments refuse to boot until set: ${unsetSecrets.map((s) => s.name).join(", ")}`);
  }
  line("workdir", workdir);
  line("state", stateRoot);
  line("storage", describeInstanceStorage(storagePlace));
  if (auth) line("auth", auth.fallback === undefined ? auth.path : `${auth.path} (then ${auth.fallback})`);
}
