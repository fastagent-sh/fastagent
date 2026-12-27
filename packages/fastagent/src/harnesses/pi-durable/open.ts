/**
 * `pi-durable` agent assembler: takes an already-built definition (`harnesses/assembly.ts`) and opens a
 * `DurableAgent` over `pi-durable` with its coding tools, authored tools, MCP tools, and execution env.
 */
import { resolve } from "node:path";
import * as Schema from "effect/Schema";
import type { AgentInfo, LayerInfo, ModelRef, ThinkingLevel } from "@fastagent-sh/client/agent-api";
import type { Models } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import {
  type Extension,
  type HarnessSettings,
  type Storage,
  type ToolRegistration,
  createRegistry,
  defineExtension,
  section,
} from "@earendil-works/pi-durable";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import type { TelemetryContext } from "@earendil-works/pi-telemetry";
import type { WorkTracker } from "../../busy.ts";
import type { AgentDefinition } from "../../definition/definition.ts";
import { instanceName } from "../../instance-name.ts";
import { log } from "../../log.ts";
import type { RunsAs } from "../../serving-command.ts";
import {
  type BuiltDefinition,
  type Unfinished,
  assertNoMcpToolConflicts,
  assertProgramName,
  assertNoSkillToolConflicts,
  resolveDefaultModel,
} from "../assembly.ts";

const DEFINITION_EXTENSION = "fastagent.definition";
import { agentPresentation, resolveCodingTools } from "../config.ts";
import { CODING_TOOL_NAMES, type CodingToolName } from "../define.ts";
import type { SandboxSession } from "../../harness.ts";
import { defaultSandboxProvider } from "../sandbox-local.ts";
import { type AgentCommand, type DefinitionSection, definitionSections, readCommands, skillToolsFor } from "../text.ts";
import type { PortableTool } from "../tool.ts";
import { type DurableAgent, openDurableAgent } from "./agent.ts";
import { type ProcessEnvSource, SandboxedExecutionEnv } from "./execution-env.ts";

export interface AssembleAgentOptions {
  storage: Storage;
  runsAs: RunsAs;
  name?: string;
  workdir?: string;
  sandboxSession?: SandboxSession;
  code: BuiltDefinition;
  skillTools?: readonly PortableTool[];
  mcpTools?: readonly PortableTool[];
  models: Models;
  model?: string;
  resolvedModel?: {
    readonly model?: ModelRef;
    readonly unusableDefault?: NonNullable<AgentInfo["unusableDefault"]>;
  };
  thinkingLevel?: ThinkingLevel;
  maxSteps?: number;
  layers?: readonly LayerInfo[];
  commands?: () => readonly AgentCommand[];
  promptSections?: () => readonly DefinitionSection[];
  settings?: HarnessSettings;
  unfinished?: Unfinished;
  processEnv: ProcessEnvSource;
  telemetry?: TelemetryContext;
  work?: WorkTracker;
}

let sharedPiImages: Promise<ImageProcessor> | undefined;

/**
 * Shared lazy `@earendil-works/pi-images` processor (worker thread, exits when idle): zero startup cost when no
 * images are read, and avoids spinning one worker per hosted agent instance.
 */
const nodeImageProcessor: ImageProcessor = {
  async prepare(bytes, mimeType, limits) {
    sharedPiImages ??= import("@earendil-works/pi-durable/images/pi-images/node")
      .then(({ createNodePiImages }) => createNodePiImages())
      .catch((error: unknown) => {
        sharedPiImages = undefined;
        throw error;
      });
    const processor = await sharedPiImages;
    return processor.prepare(bytes, mimeType, limits);
  },
};

const jsonArguments = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));

function programTool(tool: ToolRegistration): ToolRegistration {
  if (tool.replay !== "safe") return tool;
  // Pi re-enters a committed intent without repeating its initial schema check.
  return {
    ...tool,
    execute(args, api, context) {
      try {
        const checked: unknown = validateToolArguments(tool, {
          type: "toolCall",
          id: api.callId,
          name: tool.name,
          arguments: jsonArguments(args),
        });
        return tool.execute(checked, api, context);
      } catch (cause) {
        throw new Error(`Invalid arguments for the current tool "${tool.name}".`, { cause });
      }
    },
  };
}

async function installCodemode(registry: ReturnType<typeof createRegistry>) {
  const { createCodemodeExtension } = await import("@earendil-works/pi-durable/codemode");
  const { CodemodeSandbox } = await import("@earendil-works/pi-codemode");
  const sandbox = new CodemodeSandbox({ memoryLimitBytes: 64 * 1024 * 1024 });
  registry.install(createCodemodeExtension({ sandbox, models: false }));
  return sandbox;
}

async function codingToolsExtension(selected: readonly CodingToolName[]): Promise<Extension | undefined> {
  if (selected.length === 0) return undefined;
  const { CodingTools, createBashTool, createCodingTools, createEditTool, createReadTool, createWriteTool } =
    await import("@earendil-works/pi-durable/tools");
  const unique = new Set(selected);
  if (CODING_TOOL_NAMES.every((name) => unique.has(name))) return createCodingTools({ images: nodeImageProcessor });
  const factories: Record<CodingToolName, () => ToolRegistration> = {
    read: () => createReadTool({ images: nodeImageProcessor }),
    write: () => createWriteTool(),
    edit: () => createEditTool(),
    bash: () => createBashTool(),
  };
  return defineExtension({
    name: CodingTools.name,
    tools: [...unique].map((name) => factories[name]()),
  });
}

/** Open the definition as a `pi-durable` Agent over `models`: selected coding tools, then authored and MCP tools. */
export async function assembleAgent(definition: AgentDefinition, options: AssembleAgentOptions): Promise<DurableAgent> {
  const { dir, config } = definition;
  const { code, models } = options;
  const spec = options.model ?? config.model;
  const { model, unusableDefault } =
    options.resolvedModel ?? resolveDefaultModel(spec, options.model !== undefined, models);
  const selectedCodingTools = resolveCodingTools(config.codingTools);
  const resolvedSkillTools = options.skillTools ?? skillToolsFor(dir, selectedCodingTools);
  assertNoMcpToolConflicts(code, options.mcpTools ?? []);
  assertNoSkillToolConflicts(resolvedSkillTools, code.tools, options.mcpTools ?? []);
  const definitionTools = [...resolvedSkillTools, ...code.tools, ...(options.mcpTools ?? [])];
  assertProgramName({ ...config, harness: "pi-durable" }, definitionTools);
  const builtinCoding = await codingToolsExtension(selectedCodingTools);
  const registry = createRegistry();
  const bindings = config.piCodemode;
  const scopeTools = (tools: readonly ToolRegistration[]) =>
    bindings
      ? tools.map((tool) =>
          bindings.includes(tool.name) ? programTool(tool) : { ...tool, callers: ["model"] as const },
        )
      : tools;
  if (builtinCoding !== undefined) registry.install({ ...builtinCoding, tools: scopeTools(builtinCoding.tools ?? []) });
  const sandbox = bindings ? await installCodemode(registry) : undefined;
  const rawSections =
    options.promptSections !== undefined
      ? options.promptSections()
      : definitionSections(dir, {
          runsAs: options.runsAs,
          workdir: options.workdir ?? dir,
          source: definition.source === true,
          codingTools: selectedCodingTools,
          hasSkillTool: resolvedSkillTools.length > 0,
        });
  const sections = rawSections.map((entry) =>
    section(entry.key, () => entry.render(), entry.tag === undefined ? undefined : { tag: entry.tag }),
  );
  registry.install(
    defineExtension({
      name: DEFINITION_EXTENSION,
      sections,
      tools: scopeTools(definitionTools as ToolRegistration[]),
    }),
  );
  const effectiveName = options.name ?? instanceName(definition.name);
  const ownedSandboxSession =
    options.sandboxSession === undefined
      ? await defaultSandboxProvider().open({
          instanceName: effectiveName,
          workdir: resolve(options.workdir ?? dir),
          mode: "off",
          requiresShell: selectedCodingTools.includes("bash"),
        })
      : undefined;
  const activeSandbox = options.sandboxSession ?? ownedSandboxSession;
  if (activeSandbox === undefined) {
    throw new Error("assembleAgent requires a SandboxSession");
  }
  const thinkingLevel = options.thinkingLevel ?? config.thinkingLevel;
  const maxSteps = options.maxSteps ?? config.maxSteps;
  let agent: DurableAgent;
  try {
    agent = await openDurableAgent({
      storage: options.storage,
      models,
      registry,
      name: effectiveName,
      ...agentPresentation(definition),
      ...(model === undefined ? {} : { model }),
      ...(unusableDefault === undefined ? {} : { unusableDefault }),
      ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
      ...(maxSteps === undefined ? {} : { maxSteps }),
      ...(options.layers === undefined ? {} : { layers: options.layers }),
      ...(options.settings === undefined ? {} : { settings: options.settings }),
      ...(options.unfinished === undefined ? {} : { unfinished: options.unfinished }),
      ...(options.telemetry === undefined ? {} : { telemetry: options.telemetry }),
      ...(options.work === undefined ? {} : { work: options.work }),
      env: ({ cwd }) =>
        new SandboxedExecutionEnv({
          session: activeSandbox,
          cwd: cwd ?? options.workdir ?? activeSandbox.workdir,
          processEnv: options.processEnv,
        }),
      commands: options.commands ?? (() => readCommands(dir, { codingTools: selectedCodingTools })),
    });
  } catch (error) {
    try {
      await sandbox?.close();
      await ownedSandboxSession?.close();
    } catch (closeError) {
      log.warn(`[fastagent] closing fallback sandbox after assembleAgent failure failed: ${String(closeError)}`);
    }
    throw error;
  }
  if (ownedSandboxSession === undefined && !sandbox) return agent;
  return {
    ...agent,
    async close() {
      try {
        await agent.close();
      } finally {
        try {
          await sandbox?.close();
          await ownedSandboxSession?.close();
        } catch (closeError) {
          log.warn(`[fastagent] closing fallback sandbox failed: ${String(closeError)}`);
        }
      }
    },
  };
}
