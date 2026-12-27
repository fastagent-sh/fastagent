/**
 * Harness-neutral definition assembly: reads a source project (`fastagent.config.ts`, `.mcp.json`, `AGENTS.md`, `skills/`,
 * and `src/tools/`) as an `AgentDefinition`, resolves `needs()` secrets, compiles portable tools, validates providers,
 * and resolves model specs.
 */
import { basename, resolve } from "node:path";
import type { Models, Provider } from "@earendil-works/pi-ai";
import type { AgentInfo, ModelRef } from "@fastagent-sh/client/agent-api";
import { describeSecrets, missingSecrets } from "../declared-secrets.ts";
import { type AgentDefinition, DEFINITION_FORMAT, codeSecrets, defineDefinition } from "../definition/definition.ts";
import { importRegistry } from "../definition/registry.ts";
import { log } from "../log.ts";
import { modelRefOf } from "../model-ref.ts";
import { type Needs, isNeeds } from "../needs.ts";
import { AGENT_CONFIG_FILE as CONFIG_FILE } from "../paths.ts";
import { decodeRuntimeCliEnv } from "../process-env.ts";
import { loadRawProgramConfig } from "../program-config.ts";
import { readPackageJson } from "../runtime.ts";
import { fastagentVersion } from "../version.ts";
import { checkProgramConfig, nativeProgram } from "./config.ts";
import { type AgentConfig, isOpenAICompatibleProvider } from "./define.ts";
import { materializeOpenAICompatibleProvider } from "./models/models.ts";
import { type PortableTool, normalizePortableTool } from "./tool.ts";

/** What a process does with messages an earlier process accepted and did not finish. */
export type Unfinished = "resume" | "refuse" | "hold";

async function loadConfig(dir: string): Promise<AgentConfig> {
  const { value, file } = await loadRawProgramConfig(dir);
  return checkProgramConfig(value, file);
}

/** The default model a process runs with: `--model` > `FASTAGENT_MODEL` > the configuration's `model`. */
export function modelSpecFor(
  config: Pick<AgentConfig, "model">,
  flag: string | undefined,
  env?: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const fromEnv = env === undefined ? decodeRuntimeCliEnv().model : env.FASTAGENT_MODEL;
  return flag ?? (fromEnv || config.model);
}

/** The source project in `dir` as a definition: `fastagent.config.ts` (optional), `.mcp.json` (optional), and `src/tools/`. */
export async function loadSourceDefinition(directory: string): Promise<AgentDefinition> {
  const dir = resolve(directory);
  const config = await loadConfig(dir);
  const registry = await importRegistry(dir);
  const pkg = (await readPackageJson(dir)) as { name?: unknown; version?: unknown; description?: unknown };
  return defineDefinition({
    format: DEFINITION_FORMAT,
    builtWith: await fastagentVersion(),
    name: typeof pkg.name === "string" ? pkg.name : basename(dir),
    version: typeof pkg.version === "string" ? pkg.version : "0.0.0",
    ...(typeof pkg.description === "string" && pkg.description.trim() !== "" ? { description: pkg.description } : {}),
    source: true,
    dir,
    config,
    registry,
  });
}

function builtProvider(source: string, value: unknown, values: Record<string, string | undefined>): Provider {
  const resolved = isNeeds(value) ? (value as Needs<unknown>).build(values) : value;
  if (isOpenAICompatibleProvider(resolved)) {
    return materializeOpenAICompatibleProvider(resolved);
  }
  if (typeof (resolved as Partial<Provider> | null)?.id !== "string") {
    throw new Error(`${source}: must be a provider (defineOpenAICompatibleProvider or pi-ai createProvider)`);
  }
  return resolved as Provider;
}

function builtTool(source: string, value: unknown, values: Record<string, string | undefined>): PortableTool {
  const resolved = isNeeds(value) ? (value as Needs<unknown>).build(values) : value;
  return normalizePortableTool(source, resolved);
}

function refuseTwins(kind: string, entries: readonly { source: string; name: string }[]): void {
  const first = new Map<string, string>();
  for (const { source, name } of entries) {
    const earlier = first.get(name);
    if (earlier !== undefined) throw new Error(`${earlier} and ${source} both define the ${kind} "${name}"`);
    first.set(name, source);
  }
}

/** The definition's code, built with the values of the secrets it declares. */
export interface BuiltDefinition {
  tools: PortableTool[];
  providers: Provider[];
}

/**
 * Validate statically knowable module exports without invoking `needs(...)` factories or requiring credentials.
 * Reuses the same shape and duplicate-name rules as {@link buildDefinition}.
 */
export function validateDefinitionStatic(definition: AgentDefinition): void {
  const { registry, config } = definition;
  const tools: { source: string; name: string }[] = [];
  for (const { file, value } of registry.tools) {
    if (isNeeds(value)) {
      if (typeof value.build !== "function") {
        throw new Error(`${file}: needs(...) factory must be a function`);
      }
      continue;
    }
    const compiled = normalizePortableTool(file, value);
    tools.push({ source: file, name: compiled.name });
  }
  refuseTwins("tool", tools);
  assertProgramName(config, tools);
  for (const [i, value] of (config.providers ?? []).entries()) {
    const source = `${CONFIG_FILE} providers[${i}]`;
    if (isNeeds(value)) {
      if (typeof value.build !== "function") {
        throw new Error(`${source}: needs(...) factory must be a function`);
      }
      continue;
    }
    if (!isOpenAICompatibleProvider(value) && typeof (value as Partial<Provider> | null)?.id !== "string") {
      throw new Error(`${source}: must be a provider (defineOpenAICompatibleProvider or pi-ai createProvider)`);
    }
  }
}

/**
 * Refuse to run while a required secret has no value, naming where it is declared; otherwise build every module with
 * the values it declared, and refuse one that is not what its directory holds.
 */
export function buildDefinition(definition: AgentDefinition, env: NodeJS.ProcessEnv): BuiltDefinition {
  const missing = missingSecrets(codeSecrets(definition), env);
  if (missing.length > 0) {
    throw new Error(`missing required secrets: ${describeSecrets(missing)} (set them in the environment)`);
  }
  const values = (value: unknown): Record<string, string | undefined> =>
    isNeeds(value) ? Object.fromEntries(value.secrets.map(({ name }) => [name, env[name] || undefined])) : {};
  const { registry, config } = definition;
  const tools = registry.tools.map(({ file, value }) => {
    const tool = builtTool(file, value, values(value));
    return { source: file, name: tool.name, value: tool };
  });
  refuseTwins("tool", tools);
  assertProgramName(config, tools);
  const program = nativeProgram(config);
  if (program)
    for (const name of program.tools) {
      const tool = tools.find((t) => t.name === name)?.value;
      if (!tool) throw new Error(`${program.setting}: missing authored tool "${name}"`);
      if (tool.requiresApproval !== undefined) throw new Error(`Cannot bind approval tool "${name}" to a program`);
    }
  return {
    tools: tools.map(({ value }) => value),
    providers: (config.providers ?? []).map((value, i) =>
      builtProvider(`${CONFIG_FILE} providers[${i}]`, value, values(value)),
    ),
  };
}

/** Build the definition with stand-ins for unset secrets to inspect its shape without requiring runtime credentials. */
export function buildDefinitionShape(definition: AgentDefinition, env: NodeJS.ProcessEnv): BuiltDefinition {
  const values: NodeJS.ProcessEnv = Object.fromEntries(
    definition.inputs.secrets.map(({ name }) => [name, "(no value here)"]),
  );
  for (const [name, value] of Object.entries(env)) if (value) values[name] = value;
  return buildDefinition(definition, values);
}

/** Providers declared by the definition in `agentDir`, built with stand-ins for unset secrets. */
export async function definitionProviders(agentDir: string, env: NodeJS.ProcessEnv): Promise<Provider[]> {
  return buildDefinitionShape(await loadSourceDefinition(agentDir), env).providers;
}

/**
 * Resolve the configured or overridden default model against `models`. Explicit overrides (`chosen`) fail fast when
 * unknown; a missing configured default degrades to `unusableDefault` so `info()` reports why.
 */
export function resolveDefaultModel(
  spec: string | undefined,
  chosen: boolean,
  models: Models,
): { model?: ModelRef; unusableDefault?: NonNullable<AgentInfo["unusableDefault"]> } {
  if (spec === undefined) return {};
  const model = modelRefOf(spec, "the default model");
  if (models.getModel(model.provider, model.modelId) !== undefined) return { model };
  const reason = `no provider "${model.provider}" offers "${model.modelId}"`;
  if (chosen) throw new Error(`unknown model "${spec}": ${reason}`);
  log.warn(`[fastagent] the default model "${spec}" is unusable: ${reason}`);
  return { unusableDefault: { spec, reason } };
}

/** Refuse MCP tools whose exposed names collide with authored tools. */
export function assertNoMcpToolConflicts(code: BuiltDefinition, mcpTools: readonly { name: string }[]): void {
  const authoredNames = new Set(code.tools.map((tool) => tool.name));
  for (const tool of mcpTools) {
    if (authoredNames.has(tool.name)) throw new Error(`MCP tool ${tool.name} conflicts with an authored tool`);
  }
}

/** Refuse authored or MCP tools whose names collide with built-in skill tools (such as `read_skill`). */
export function assertNoSkillToolConflicts(
  skillTools: readonly { name: string }[],
  authoredTools: readonly { name: string }[],
  mcpTools: readonly { name: string }[] = [],
): void {
  if (skillTools.length === 0) return;
  const reserved = new Set(skillTools.map((tool) => tool.name));
  for (const tool of authoredTools) {
    if (reserved.has(tool.name)) {
      throw new Error(`authored tool "${tool.name}" conflicts with built-in skill tool "${tool.name}"`);
    }
  }
  for (const tool of mcpTools) {
    if (reserved.has(tool.name)) {
      throw new Error(`MCP tool ${tool.name} conflicts with built-in skill tool "${tool.name}"`);
    }
  }
}

export function assertProgramName(config: AgentConfig, tools: readonly { name: string }[]): void {
  const program = nativeProgram(config);
  if ((config.harness ?? "pi-durable") === "pi-durable" && tools.some((t) => t.name === "codemode"))
    throw new Error('Tool "codemode" conflicts with the reserved Pi Code Mode entry');
  if (program && tools.some((t) => t.name === program.name))
    throw new Error(`Tool "${program.name}" conflicts with ${program.setting}`);
}
