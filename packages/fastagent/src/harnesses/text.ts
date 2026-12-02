/**
 * The definition's text, read for each request so an edit takes effect on the next answer: `SYSTEM.md` and
 * `AGENTS.md` as prompt sections, `prompts/` as prompt templates, and AAIF `skills/` (delegated to `./skills.ts`).
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { SendRequest } from "@fastagent-sh/client/agent-api";
import type { RunsAs } from "../serving-command.ts";
import { CODING_TOOL_NAMES, type CodingToolName } from "./define.ts";
import {
  frontmatter,
  inspectSkills,
  loadedSkill,
  readSkills,
  reportTextProblem,
  resolveEffectiveSkills,
  skillToolsFor,
  skillWarnings,
  skillsPrompt,
} from "./skills.ts";
import type { ResolvedContextLayers } from "./layers.ts";

export { inspectSkills, readSkills, resolveEffectiveSkills, skillToolsFor, skillWarnings };

/** What a Caller may offer as `/<name>`: a prompt template or a skill, expanded for the model. */
export interface AgentCommand {
  name: string;
  description?: string;
  expand(args: string): string;
}

/** One lazily evaluated prompt section contributed by an agent definition. */
export interface DefinitionSection {
  readonly key: string;
  readonly tag?: boolean;
  render(): string | undefined;
}

interface Template {
  name: string;
  description?: string;
  body: string;
}

/** Whether `path` is a directory to read; a file in its place is reported, not read as empty. */
function isDirectory(path: string): boolean {
  if (!existsSync(path)) return false;
  if (statSync(path).isDirectory()) return true;
  reportTextProblem(`${path} is not a directory`);
  return false;
}

/** The prompt templates in `<dir>/prompts`: `<name>.md`, a `description` in the frontmatter and the body as the text. */
function readTemplates(dir: string): Template[] {
  const root = join(dir, "prompts");
  if (!isDirectory(root)) return [];
  const templates: Template[] = [];
  for (const entry of readdirSync(root).toSorted()) {
    if (!entry.endsWith(".md")) continue;
    const file = join(root, entry);
    if (!statSync(file).isFile()) continue;
    try {
      const { fields, body } = frontmatter(readFileSync(file, "utf8"), file);
      const description = typeof fields.description === "string" ? fields.description.trim() : undefined;
      templates.push({ name: entry.slice(0, -3), ...(description ? { description } : {}), body: body.trim() });
    } catch (error) {
      reportTextProblem(`${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return templates;
}

/** Arguments as a shell splits them: by whitespace, with `"…"` or `'…'` keeping one argument together. */
function parseArguments(text: string): string[] {
  const args: string[] = [];
  let current = "";
  let started = false;
  let quote: string | undefined;
  for (const char of text) {
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      else current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) args.push(current);
      current = "";
      started = false;
    } else {
      current += char;
      started = true;
    }
  }
  if (started) args.push(current);
  return args;
}

/**
 * A template's text with its arguments, in pi's format: `$1`… positional, `$@` and `$ARGUMENTS` all of them,
 * `${N:-default}` a positional one or its default, `${@:N}` and `${@:N:L}` a slice from the Nth.
 */
function expandTemplate(body: string, args: readonly string[]): string {
  const all = args.join(" ");
  return body.replace(
    /\$\{(\d+|@|ARGUMENTS):-([^}]*)\}|\$\{@:(\d+)(?::(\d+))?\}|\$(ARGUMENTS|@|\d+)/g,
    (_match, target?: string, fallback?: string, from?: string, length?: string, simple?: string) => {
      if (target !== undefined) {
        const value = target === "@" || target === "ARGUMENTS" ? all : args[Number(target) - 1];
        return value ? value : (fallback ?? "");
      }
      if (from !== undefined) {
        const start = Math.max(0, Number(from) - 1);
        return (length === undefined ? args.slice(start) : args.slice(start, start + Number(length))).join(" ");
      }
      return simple === "@" || simple === "ARGUMENTS" ? all : (args[Number(simple) - 1] ?? "");
    },
  );
}

const SLASH_COMMAND = /^\/([^\s]+)(?:\s+([\s\S]*))?$/;

/** Expand a leading `/<command>` in user message content, returning model-facing parts and the raw command text. */
export function expandPromptCommand(
  content: SendRequest["content"],
  commands: readonly AgentCommand[],
): { content: (TextContent | ImageContent)[]; sent?: string } {
  const parts = (typeof content === "string" ? [{ type: "text" as const, text: content }] : content).map(
    (part): TextContent | ImageContent =>
      part.type === "text"
        ? { type: "text", text: part.text }
        : { type: "image", mimeType: part.mimeType, data: part.data },
  );
  const first = parts[0];
  const match = first?.type === "text" ? SLASH_COMMAND.exec(first.text) : null;
  const command = match === null ? undefined : commands.find(({ name }) => name === match[1]);
  if (first?.type !== "text" || match === null || command === undefined) return { content: parts };
  return { content: [{ type: "text", text: command.expand(match[2] ?? "") }, ...parts.slice(1)], sent: first.text };
}

/** What a Caller may offer as `/<name>`: the prompt templates, then `skill:<name>` for each effective skill. */
export function readCommands(
  dir: string,
  options: { readonly codingTools?: readonly CodingToolName[]; readonly layers?: ResolvedContextLayers } = {},
): AgentCommand[] {
  const exposeLocation = new Set<CodingToolName>(options.codingTools ?? CODING_TOOL_NAMES).size > 0;
  const effectiveSkills = resolveEffectiveSkills(dir, options.layers?.skills, options.layers?.hiddenSkills);
  return [
    ...readTemplates(dir).map(
      (template): AgentCommand => ({
        name: template.name,
        ...(template.description === undefined ? {} : { description: template.description }),
        expand: (args) => expandTemplate(template.body, parseArguments(args)),
      }),
    ),
    ...effectiveSkills.map(
      (skill): AgentCommand => ({
        name: `skill:${skill.name}`,
        description: skill.description,
        expand: (args) => loadedSkill(skill, args, exposeLocation),
      }),
    ),
  ];
}

const fileText = (path: string): string | undefined => {
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, "utf8").trim();
  return text === "" ? undefined : text;
};

const escapeXmlAttr = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function renderLayerInstructions(layers: ResolvedContextLayers | undefined): string | undefined {
  if (layers === undefined || layers.instructions.length === 0) return undefined;
  return layers.instructions
    .map((entry) => {
      const labelAttr = entry.label === undefined ? "" : ` label="${escapeXmlAttr(entry.label)}"`;
      return `<context_layer id="${escapeXmlAttr(entry.id)}"${labelAttr}>\n${entry.text}\n</context_layer>`;
    })
    .join("\n\n");
}

/**
 * The prompt the definition contributes: `SYSTEM.md` as written, `AGENTS.md` as project context, ordered runtime
 * context layers, the effective skills, where it works, and, deployed, what of a change it makes to itself lasts.
 * `runsAs` says whether it is deployed, and where.
 */
export function definitionSections(
  agentDir: string,
  options: {
    runsAs: RunsAs;
    workdir?: string;
    source?: boolean;
    codingTools?: readonly CodingToolName[];
    hasSkillTool?: boolean;
    layers?: ResolvedContextLayers;
    codemodeSection?: () => string | undefined;
  },
): DefinitionSection[] {
  const tools = new Set<CodingToolName>(options.codingTools ?? CODING_TOOL_NAMES);
  const hasCodingTools = tools.size > 0;
  const hasRead = tools.has("read");
  const layerOpts =
    options.layers === undefined
      ? undefined
      : { skills: options.layers.skills, hiddenSkills: options.layers.hiddenSkills };
  const hasSkillTool = options.hasSkillTool ?? (!hasRead && skillToolsFor(agentDir, [...tools], layerOpts).length > 0);
  const canWrite = tools.has("write") || tools.has("edit") || tools.has("bash");
  const canExec = tools.has("bash");
  return [
    { key: "system", tag: false, render: () => fileText(join(agentDir, "SYSTEM.md")) },
    { key: "project_context", render: () => fileText(join(agentDir, "AGENTS.md")) },
    { key: "context_layers", tag: false, render: () => renderLayerInstructions(options.layers) },
    {
      key: "skills",
      render: () => {
        const skills = resolveEffectiveSkills(agentDir, options.layers?.skills, options.layers?.hiddenSkills);
        return hasRead ? skillsPrompt(skills, "file") : hasSkillTool ? skillsPrompt(skills, "tool") : undefined;
      },
    },
    {
      key: "workspace",
      render: () =>
        hasCodingTools
          ? workspaceSection({
              agentDir,
              workdir: options.workdir ?? agentDir,
              source: options.source === true,
              canWrite,
            })
          : undefined,
    },
    {
      key: "self_change",
      render: () => (options.runsAs.deployed ? selfChangeSection({ canWrite, canExec }) : undefined),
    },
    ...(options.codemodeSection === undefined
      ? []
      : [
          {
            key: "codemode",
            tag: false,
            render: () => {
              const rendered = options.codemodeSection?.()?.trim();
              return rendered ? `<codemode>\n${rendered}\n</codemode>` : undefined;
            },
          },
        ]),
  ];
}

/** Render the definition's current prompt sections into a single prompt string (evaluated per turn). */
export function renderDefinitionPrompt(
  agentDir: string,
  options: {
    runsAs: RunsAs;
    workdir?: string;
    source?: boolean;
    codingTools?: readonly CodingToolName[];
    hasSkillTool?: boolean;
    layers?: ResolvedContextLayers;
    codemodeSection?: () => string | undefined;
  },
): string | undefined {
  const texts = definitionSections(agentDir, options)
    .map((entry) => entry.render()?.trim())
    .filter((content): content is string => Boolean(content));
  return texts.length > 0 ? texts.join("\n\n") : undefined;
}

function selfChangeSection(capabilities: { canWrite: boolean; canExec: boolean }): string | undefined {
  if (!capabilities.canWrite) return undefined;
  const install = capabilities.canExec
    ? "A tool you install yourself (apt-get, npm install -g) belongs to this machine and is gone when its container is replaced. "
    : "";
  return (
    "Your directory survives restarts, including uncommitted work; /tmp does not. Your directory is this host's " +
    "storage and survives deployments of a new version. " +
    `Your definition (SYSTEM.md, AGENTS.md, skills/, prompts/, src/ and the configuration) is the author's release, ` +
    `read as it was built from where it is installed: a copy of it you make in your directory is not read. ${install}A ` +
    `capability that should outlast a deployment belongs in the author's release: propose it to them.`
  );
}

/**
 * Where the agent is: its own directory, and whether its definition there is the author's working copy or a release
 * it only reads. A result written where it does not last is how knowledge gets lost, so the agent is told which is which.
 */
function workspaceSection({
  agentDir,
  workdir,
  source,
  canWrite,
}: {
  agentDir: string;
  workdir: string;
  source: boolean;
  canWrite: boolean;
}): string {
  // A source project is the author's working copy, which `dev` exists for the agent to improve; a built package is read-only.
  const definition = source
    ? `Your definition is in ${agentDir}, the author's working copy: SYSTEM.md, AGENTS.md, skills/ and prompts/ are ` +
      `re-read for every message, so an edit to them takes effect on the next one, while src/ and the configuration ` +
      `are read when you start and need a restart.`
    : `Your definition is in ${agentDir}, which you read and do not change.`;
  if (!canWrite) {
    return workdir === agentDir
      ? `Your working directory is ${agentDir}, which holds your definition.`
      : `Your working directory is ${workdir}. ${definition}`;
  }
  return workdir === agentDir
    ? `Your working directory, ${agentDir}, is your own directory: it holds your definition, and files you create ` +
        `land there unless you put them elsewhere.`
    : `Your working directory, ${workdir}, is your own directory: files you create land there unless you put them ` +
        `elsewhere. ${definition}`;
}
