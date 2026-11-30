/**
 * The definition's text, read for each request so an edit takes effect on the next answer: `SYSTEM.md` and
 * `AGENTS.md` as prompt sections, `skills/` as Agent Skills (agentskills.io) and `prompts/` as prompt templates. A
 * skill is loaded as pi does it: the prompt lists each one's name, description and location, the model reads its
 * `SKILL.md` when a task matches, and `/skill:<name>` loads it into the message.
 */
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { SendRequest } from "@fastagent-sh/client/agent-api";
import { parse as parseYaml } from "yaml";
import { log } from "../log.ts";
import type { RunsAs } from "../serving-command.ts";
import { CODING_TOOL_NAMES, type CodingToolName } from "./define.ts";
import { resolveConfinedPath } from "./sandbox.ts";
import { defineTool, type PortableTool } from "./tool.ts";

/** Built-in read-only skill loader registered when `skills/` exist and workspace `read` is disabled. */
const READ_SKILL_TOOL_NAME = "read_skill";
const MAX_SKILL_READ_BYTES = 1024 * 1024;
const MAX_SKILL_RESOURCES_LISTED = 50;
const MAX_SKILL_RESOURCE_DEPTH = 4;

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

/** Discovered AAIF Agent Skill (`skills/<name>/SKILL.md`). */
export interface Skill {
  readonly name: string;
  readonly description: string;
  /** Absolute: what the model's `read` opens when workspace file reading is enabled. */
  readonly filePath: string;
  readonly baseDir: string;
  readonly license?: string;
  readonly compatibility?: string;
  readonly metadata?: Readonly<Record<string, string>>;
  readonly allowedTools?: readonly string[];
  /** Extension flag: offered only through `/skill:<name>`, omitted from model-driven discovery. */
  readonly disableModelInvocation: boolean;
}

export interface SkillInspection {
  readonly skills: readonly Skill[];
  readonly issues: readonly string[];
}

interface Template {
  name: string;
  description?: string;
  body: string;
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** A file's YAML frontmatter and its body. `hasFrontmatter` distinguishes an explicit block from plain Markdown. */
function frontmatter(
  text: string,
  file: string,
): { readonly hasFrontmatter: boolean; readonly fields: Record<string, unknown>; readonly body: string } {
  const match = FRONTMATTER.exec(text);
  if (match === null) return { hasFrontmatter: false, fields: {}, body: text };
  const fields = parseYaml(match[1] as string) as unknown;
  if (fields !== null && (typeof fields !== "object" || Array.isArray(fields))) {
    throw new Error(`${file}: its frontmatter is not a set of fields`);
  }
  return { hasFrontmatter: true, fields: (fields ?? {}) as Record<string, unknown>, body: text.slice(match[0].length) };
}

/** Each problem once per process: the text is read for every request, and a broken file should not flood the log. */
const reported = new Set<string>();
function report(problem: string): void {
  if (reported.has(problem)) return;
  reported.add(problem);
  log.warn(`[fastagent] ${problem}; it is skipped`);
}

function parseSkillMetadata(
  raw: unknown,
  label: string,
):
  | { readonly ok: true; readonly value?: Readonly<Record<string, string>> }
  | { readonly ok: false; readonly issue: string } {
  if (raw === undefined) return { ok: true };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, issue: `${label}: "metadata" must be a map of string keys to string values` };
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  for (const [key, value] of entries) {
    if (typeof value !== "string") {
      return { ok: false, issue: `${label}: "metadata.${key}" must be a string value` };
    }
  }
  return { ok: true, value: Object.freeze(Object.fromEntries(entries as [string, string][])) };
}

/**
 * Pure AAIF Agent Skills (`agentskills.io`) inspection of `<dir>/skills/<name>/SKILL.md`.
 * Returns valid skills and deterministic diagnostic issues without mutating module state.
 */
export function inspectSkills(dir: string): SkillInspection {
  const rootDir = resolve(dir);
  const rawRoot = join(rootDir, "skills");
  try {
    lstatSync(rawRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { skills: [], issues: [] };
    return { skills: [], issues: [`${rawRoot}: ${error instanceof Error ? error.message : String(error)}`] };
  }
  let confinedRoot: string;
  try {
    confinedRoot = resolveConfinedPath(rootDir, "skills");
  } catch (error) {
    return { skills: [], issues: [`${rawRoot}: ${error instanceof Error ? error.message : String(error)}`] };
  }
  let rootStat: ReturnType<typeof statSync>;
  try {
    rootStat = statSync(confinedRoot);
  } catch (error) {
    return { skills: [], issues: [`${rawRoot}: ${error instanceof Error ? error.message : String(error)}`] };
  }
  if (!rootStat.isDirectory()) {
    return { skills: [], issues: [`${rawRoot} is not a directory`] };
  }

  const skills: Skill[] = [];
  const issues: string[] = [];
  for (const entry of readdirSync(confinedRoot).toSorted()) {
    if (entry.startsWith(".")) continue;
    const baseDir = join(rawRoot, entry);
    try {
      if (!statSync(baseDir).isDirectory()) continue;
    } catch (error) {
      issues.push(`${join("skills", entry)}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const rawFilePath = join(baseDir, "SKILL.md");
    try {
      lstatSync(rawFilePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      issues.push(`${rawFilePath}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const label = rawFilePath;
    let confinedBaseDir: string;
    let confinedFilePath: string;
    try {
      confinedBaseDir = resolveConfinedPath(confinedRoot, entry);
      confinedFilePath = resolveConfinedPath(confinedBaseDir, "SKILL.md");
    } catch (error) {
      issues.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }

    let hasFrontmatter: boolean;
    let fields: Record<string, unknown>;
    try {
      ({ hasFrontmatter, fields } = frontmatter(readFileSync(confinedFilePath, "utf8"), label));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      issues.push(detail.startsWith(`${label}:`) ? detail : `${label}: ${detail}`);
      continue;
    }
    if (!hasFrontmatter) {
      issues.push(`${label}: missing YAML frontmatter`);
      continue;
    }

    const { name, description, license, compatibility } = fields;
    if (typeof name !== "string" || name.length > 64 || !SKILL_NAME.test(name)) {
      issues.push(`${label}: "name" must be lowercase letters, digits and single hyphens, at most 64 characters`);
      continue;
    }
    if (name !== entry) {
      issues.push(`${label}: "name" (${JSON.stringify(name)}) must match skill directory ${JSON.stringify(entry)}`);
      continue;
    }
    if (typeof description !== "string" || description.trim() === "" || description.length > 1024) {
      issues.push(`${label}: "description" must be a text of at most 1024 characters`);
      continue;
    }
    if (license !== undefined && (typeof license !== "string" || license.trim() === "")) {
      issues.push(`${label}: "license" must be a non-empty string`);
      continue;
    }
    if (
      compatibility !== undefined &&
      (typeof compatibility !== "string" || compatibility.trim() === "" || compatibility.length > 500)
    ) {
      issues.push(`${label}: "compatibility" must be a non-empty text of at most 500 characters`);
      continue;
    }
    const metadataResult = parseSkillMetadata(fields.metadata, label);
    if (!metadataResult.ok) {
      issues.push(metadataResult.issue);
      continue;
    }
    const rawAllowedTools = fields["allowed-tools"];
    if (rawAllowedTools !== undefined && typeof rawAllowedTools !== "string") {
      issues.push(`${label}: "allowed-tools" must be a space-separated string of tool names`);
      continue;
    }
    const rawDisableModel = fields["disable-model-invocation"];
    if (rawDisableModel !== undefined && typeof rawDisableModel !== "boolean") {
      issues.push(`${label}: "disable-model-invocation" must be a boolean`);
      continue;
    }
    const taken = skills.find((skill) => skill.name === name);
    if (taken !== undefined) {
      issues.push(`skill "${name}" is declared by ${taken.filePath} and ${label}`);
      continue;
    }
    const allowedTools =
      typeof rawAllowedTools === "string"
        ? Object.freeze(rawAllowedTools.trim().split(/\s+/).filter(Boolean))
        : undefined;
    skills.push({
      name,
      description: description.trim(),
      filePath: confinedFilePath,
      baseDir: confinedBaseDir,
      ...(typeof license === "string" ? { license: license.trim() } : {}),
      ...(typeof compatibility === "string" ? { compatibility: compatibility.trim() } : {}),
      ...(metadataResult.value === undefined ? {} : { metadata: metadataResult.value }),
      ...(allowedTools === undefined ? {} : { allowedTools }),
      disableModelInvocation: rawDisableModel === true,
    });
  }
  return { skills, issues };
}

/** Format skill validation issues relative to `dir` for `info`, `build`, and `deploy check` diagnostics. */
export function skillWarnings(dir: string): string[] {
  const prefix = `${resolve(dir)}${sep}`;
  return inspectSkills(dir).issues.map((issue) => {
    return issue.startsWith(prefix) ? issue.slice(prefix.length) : issue;
  });
}

/** Whether `path` is a directory to read; a file in its place is reported, not read as empty. */
function isDirectory(path: string): boolean {
  if (!existsSync(path)) return false;
  if (statSync(path).isDirectory()) return true;
  report(`${path} is not a directory`);
  return false;
}

/** The skills in `<dir>/skills`: `<name>/SKILL.md`. One that breaks the specification or repeats a name is reported and skipped. */
export function readSkills(dir: string): Skill[] {
  const { skills, issues } = inspectSkills(dir);
  for (const issue of issues) report(issue);
  return [...skills];
}

/** The prompt templates in `<dir>/prompts`: `<name>.md`, a `description` in the frontmatter and the body as the text. */
function readTemplates(dir: string): Template[] {
  const root = join(dir, "prompts");
  const templates: Template[] = [];
  if (!isDirectory(root)) return templates;
  for (const entry of readdirSync(root).sort()) {
    if (!entry.endsWith(".md")) continue;
    const file = join(root, entry);
    try {
      const { fields, body } = frontmatter(readFileSync(file, "utf8"), file);
      const description = typeof fields.description === "string" ? fields.description : undefined;
      templates.push({ name: entry.slice(0, -3), ...(description === undefined ? {} : { description }), body });
    } catch (error) {
      report(`${file}: ${error instanceof Error ? error.message : String(error)}`);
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

/** A skill's instructions as a message carries them when `/skill:<name>` loads it. */
function loadedSkill(skill: Skill, args: string, exposeLocation: boolean): string {
  const { body } = frontmatter(readFileSync(skill.filePath, "utf8"), skill.filePath);
  const block = exposeLocation
    ? `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body.trim()}\n</skill>`
    : `<skill name="${skill.name}">\n${body.trim()}\n</skill>`;
  return args.trim() === "" ? block : `${block}\n\n${args.trim()}`;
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

/** What a Caller may offer as `/<name>`: the prompt templates, then `skill:<name>` for each skill. */
export function readCommands(
  dir: string,
  options: { readonly codingTools?: readonly CodingToolName[] } = {},
): AgentCommand[] {
  const exposeLocation = new Set<CodingToolName>(options.codingTools ?? CODING_TOOL_NAMES).size > 0;
  return [
    ...readTemplates(dir).map(
      (template): AgentCommand => ({
        name: template.name,
        ...(template.description === undefined ? {} : { description: template.description }),
        expand: (args) => expandTemplate(template.body, parseArguments(args)),
      }),
    ),
    ...readSkills(dir).map(
      (skill): AgentCommand => ({
        name: `skill:${skill.name}`,
        description: skill.description,
        expand: (args) => loadedSkill(skill, args, exposeLocation),
      }),
    ),
  ];
}

const escapeXml = (text: string): string =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

function listSkillResources(baseDir: string): readonly string[] {
  const found: string[] = [];
  const walk = (currentDir: string, depth: number): void => {
    if (depth > MAX_SKILL_RESOURCE_DEPTH || found.length >= MAX_SKILL_RESOURCES_LISTED) return;
    let entries: string[];
    try {
      entries = readdirSync(currentDir).toSorted();
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= MAX_SKILL_RESOURCES_LISTED) return;
      if (entry.startsWith(".") || (depth === 0 && entry === "SKILL.md")) continue;
      const rel = relative(baseDir, join(currentDir, entry));
      let confined: string;
      try {
        confined = resolveConfinedPath(baseDir, rel);
      } catch {
        continue;
      }
      let stat: ReturnType<typeof statSync>;
      try {
        stat = statSync(confined);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        walk(confined, depth + 1);
      } else if (stat.isFile()) {
        found.push(rel.split(sep).join("/"));
      }
    }
  };
  walk(baseDir, 0);
  return found;
}

/**
 * Built-in read-only skill loader for agents whose `codingTools` do not include workspace `read`.
 * Confines every resource lookup to the selected skill's directory without exposing host filesystem paths.
 */
function createReadSkillTool(agentDir: string, options: { readonly exposeBaseDir?: boolean } = {}): PortableTool {
  return defineTool({
    name: READ_SKILL_TOOL_NAME,
    description:
      "Load an available Agent Skill's instructions (SKILL.md) or a relative resource file inside that skill.",
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Skill name listed in <available_skills>.",
        },
        path: {
          type: "string",
          description:
            "Optional relative file path within the skill directory (for example, references/guide.md). Omit to load SKILL.md.",
        },
      },
      required: ["name"],
    } as const,
    execute: async (args) => {
      const skillName = typeof args.name === "string" ? args.name.trim() : "";
      const skill = readSkills(agentDir).find((entry) => !entry.disableModelInvocation && entry.name === skillName);
      if (skill === undefined) {
        return { isError: true, output: [{ type: "text", text: `Unknown skill: ${String(args.name)}` }] };
      }
      const rawRelPath = typeof args.path === "string" ? args.path.trim() : "";
      if (rawRelPath === "" || rawRelPath === "SKILL.md") {
        let stat: ReturnType<typeof statSync>;
        try {
          stat = statSync(skill.filePath);
        } catch {
          return { isError: true, output: [{ type: "text", text: `Skill file unavailable: ${skill.name}` }] };
        }
        if (stat.size > MAX_SKILL_READ_BYTES) {
          return {
            isError: true,
            output: [{ type: "text", text: `Skill exceeds ${MAX_SKILL_READ_BYTES} byte read limit: ${skill.name}` }],
          };
        }
        const { body } = frontmatter(readFileSync(skill.filePath, "utf8"), skill.filePath);
        const resources = listSkillResources(skill.baseDir);
        const lines = [`<skill_content name="${escapeXml(skill.name)}">`];
        if (options.exposeBaseDir === true) {
          lines.push(`Skill directory: ${skill.baseDir}`);
          lines.push("Relative paths in this skill are relative to the skill directory.");
          lines.push("");
        }
        lines.push(body.trim());
        if (resources.length > 0) {
          lines.push("");
          lines.push("<skill_resources>");
          for (const resource of resources) {
            lines.push(`  <file>${escapeXml(resource)}</file>`);
          }
          lines.push("</skill_resources>");
        }
        lines.push("</skill_content>");
        return { output: [{ type: "text", text: lines.join("\n") }] };
      }

      if (isAbsolute(rawRelPath)) {
        return {
          isError: true,
          output: [
            { type: "text", text: `Skill resource path must be relative to the skill directory: ${rawRelPath}` },
          ],
        };
      }
      let resolved: string;
      try {
        resolved = resolveConfinedPath(skill.baseDir, rawRelPath);
      } catch (error) {
        return {
          isError: true,
          output: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
        };
      }
      let stat: ReturnType<typeof statSync>;
      try {
        stat = statSync(resolved);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          return { isError: true, output: [{ type: "text", text: `Skill resource not found: ${rawRelPath}` }] };
        }
        return { isError: true, output: [{ type: "text", text: `Cannot read skill resource: ${rawRelPath}` }] };
      }
      if (stat.isDirectory()) {
        return { isError: true, output: [{ type: "text", text: `Cannot read directory: ${rawRelPath}` }] };
      }
      if (stat.size > MAX_SKILL_READ_BYTES) {
        return {
          isError: true,
          output: [
            { type: "text", text: `Skill resource exceeds ${MAX_SKILL_READ_BYTES} byte read limit: ${rawRelPath}` },
          ],
        };
      }
      const normalizedPath = relative(skill.baseDir, resolved).split(sep).join("/");
      const content = readFileSync(resolved, "utf8");
      return {
        output: [
          {
            type: "text",
            text: `<skill_resource skill="${escapeXml(skill.name)}" path="${escapeXml(normalizedPath)}">\n${content}\n</skill_resource>`,
          },
        ],
      };
    },
  });
}

/**
 * Built-in skill tools required for `agentDir` given `codingTools`: empty when workspace `read` is enabled or no
 * model-invocable skills exist; `[read_skill]` otherwise so `codingTools: false` still gets progressive disclosure.
 */
export function skillToolsFor(
  agentDir: string,
  codingTools: readonly CodingToolName[] = CODING_TOOL_NAMES,
): readonly PortableTool[] {
  const tools = new Set<CodingToolName>(codingTools);
  if (tools.has("read")) return [];
  const listed = readSkills(agentDir).filter((skill) => !skill.disableModelInvocation);
  if (listed.length === 0) return [];
  return [createReadSkillTool(agentDir, { exposeBaseDir: tools.has("bash") })];
}

/** The skills the model may choose, loaded progressively via `read` (file mode) or `read_skill` (tool mode). */
function skillsPrompt(skills: readonly Skill[], mode: "file" | "tool"): string | undefined {
  const listed = skills.filter((skill) => !skill.disableModelInvocation);
  if (listed.length === 0) return undefined;
  const header =
    mode === "file"
      ? [
          "The following skills provide specialized instructions for specific tasks.",
          "Use the read tool to load a skill's file when the task matches its description.",
          "When a skill file references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.",
        ]
      : [
          "The following skills provide specialized instructions for specific tasks.",
          `When a task matches a skill's description, call the ${READ_SKILL_TOOL_NAME} tool with the skill's name to load its instructions, and pass a relative path to ${READ_SKILL_TOOL_NAME} to read any referenced resource file.`,
        ];
  return [
    ...header,
    "",
    "<available_skills>",
    ...listed.flatMap((skill) => [
      "  <skill>",
      `    <name>${escapeXml(skill.name)}</name>`,
      `    <description>${escapeXml(skill.description)}</description>`,
      ...(skill.compatibility === undefined
        ? []
        : [`    <compatibility>${escapeXml(skill.compatibility)}</compatibility>`]),
      ...(mode === "file" ? [`    <location>${escapeXml(skill.filePath)}</location>`] : []),
      "  </skill>",
    ]),
    "</available_skills>",
  ].join("\n");
}

const fileText = (path: string): string | undefined => {
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, "utf8").trim();
  return text === "" ? undefined : text;
};

/**
 * The prompt the definition contributes: `SYSTEM.md` as written, `AGENTS.md` as project context, the skills, where it
 * works, and, deployed, what of a change it makes to itself lasts. `runsAs` says whether it is deployed, and where.
 */
export function definitionSections(
  agentDir: string,
  options: {
    runsAs: RunsAs;
    workdir?: string;
    source?: boolean;
    codingTools?: readonly CodingToolName[];
    hasSkillTool?: boolean;
  },
): DefinitionSection[] {
  const tools = new Set<CodingToolName>(options.codingTools ?? CODING_TOOL_NAMES);
  const hasCodingTools = tools.size > 0;
  const hasRead = tools.has("read");
  const hasSkillTool = options.hasSkillTool ?? (!hasRead && skillToolsFor(agentDir, [...tools]).length > 0);
  const canWrite = tools.has("write") || tools.has("edit") || tools.has("bash");
  const canExec = tools.has("bash");
  return [
    { key: "system", tag: false, render: () => fileText(join(agentDir, "SYSTEM.md")) },
    { key: "project_context", render: () => fileText(join(agentDir, "AGENTS.md")) },
    {
      key: "skills",
      render: () =>
        hasRead
          ? skillsPrompt(readSkills(agentDir), "file")
          : hasSkillTool
            ? skillsPrompt(readSkills(agentDir), "tool")
            : undefined,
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
