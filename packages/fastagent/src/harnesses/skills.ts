/**
 * AAIF Agent Skills (`agentskills.io`) discovery, strict frontmatter validation, slash loading,
 * prompt rendering, and built-in read-only `read_skill` progressive disclosure tool.
 */
import { lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { parse as YamlParse } from "yaml";
import { log } from "../log.ts";
import { CODING_TOOL_NAMES, type CodingToolName } from "./define.ts";
import { resolveConfinedPath } from "./sandbox.ts";
import { type PortableTool, defineTool } from "./tool.ts";

const READ_SKILL_TOOL_NAME = "read_skill";
const MAX_SKILL_READ_BYTES = 1024 * 1024;
const MAX_SKILL_RESOURCES_LISTED = 50;
const MAX_SKILL_RESOURCE_DEPTH = 4;

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
export const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

interface SkillBase {
  readonly name: string;
  readonly description: string;
  readonly license?: string;
  readonly compatibility?: string;
  readonly metadata?: Readonly<Record<string, string>>;
  readonly allowedTools?: readonly string[];
  /** Extension flag: offered only through `/skill:<name>`, omitted from model-driven discovery. */
  readonly disableModelInvocation: boolean;
}

/** Disk-backed AAIF Agent Skill (`skills/<name>/SKILL.md`). */
export interface FileSkill extends SkillBase {
  readonly kind: "file";
  /** Absolute: what the model's `read` opens when workspace file reading is enabled. */
  readonly filePath: string;
  readonly baseDir: string;
}

/** In-memory AAIF Agent Skill injected via a runtime context layer. */
export interface InlineSkill extends SkillBase {
  readonly kind: "inline";
  readonly body: string;
  readonly layerId: string;
}

/** Discovered or layer-injected AAIF Agent Skill. */
export type Skill = FileSkill | InlineSkill;

interface SkillInspection {
  readonly skills: readonly FileSkill[];
  readonly issues: readonly string[];
}

let cachedParseYaml: typeof YamlParse | undefined;
function parseYaml(src: string): unknown {
  if (cachedParseYaml === undefined) {
    const req = createRequire(import.meta.url);
    cachedParseYaml = (req("yaml") as { readonly parse: typeof YamlParse }).parse;
  }
  return cachedParseYaml(src);
}

/** A file's YAML frontmatter and its body. `hasFrontmatter` distinguishes an explicit block from plain Markdown. */
export function frontmatter(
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

/** Each problem once per process: text is read per request, and a broken file should not flood logs. */
const reported = new Set<string>();
export function reportTextProblem(problem: string): void {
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

  const skills: FileSkill[] = [];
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
      kind: "file",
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
  return inspectSkills(dir).issues.map((issue) => (issue.startsWith(prefix) ? issue.slice(prefix.length) : issue));
}

/** The skills in `<dir>/skills`: `<name>/SKILL.md`. One that breaks the specification or repeats a name is reported and skipped. */
export function readSkills(dir: string): FileSkill[] {
  const { skills, issues } = inspectSkills(dir);
  for (const issue of issues) reportTextProblem(issue);
  return [...skills];
}

/** Merge artifact skills with ordered layer skills (nearest-wins) and filter out artifact skills hidden by layers. */
function mergeSkills(
  artifactSkills: readonly Skill[],
  layerSkills: readonly Skill[] = [],
  hiddenSkills: ReadonlySet<string> = new Set(),
): Skill[] {
  if (layerSkills.length === 0 && hiddenSkills.size === 0) return [...artifactSkills];
  const byName = new Map<string, Skill>();
  for (const skill of artifactSkills) {
    if (!hiddenSkills.has(skill.name)) byName.set(skill.name, skill);
  }
  for (const skill of layerSkills) byName.set(skill.name, skill);
  return [...byName.values()];
}

/** Effective skills for `dir` after applying optional layer overrides and hidden skill filters. */
export function resolveEffectiveSkills(
  dir: string,
  layerSkills: readonly Skill[] = [],
  hiddenSkills: ReadonlySet<string> = new Set(),
): Skill[] {
  return mergeSkills(readSkills(dir), layerSkills, hiddenSkills);
}

/** A skill's instructions as a message carries them when `/skill:<name>` loads it. */
export function loadedSkill(skill: Skill, args: string, exposeLocation: boolean): string {
  const body =
    skill.kind === "inline" ? skill.body : frontmatter(readFileSync(skill.filePath, "utf8"), skill.filePath).body;
  const block =
    skill.kind === "file" && exposeLocation
      ? `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body.trim()}\n</skill>`
      : `<skill name="${skill.name}">\n${body.trim()}\n</skill>`;
  return args.trim() === "" ? block : `${block}\n\n${args.trim()}`;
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
function createReadSkillTool(
  listSkills: () => readonly Skill[],
  options: { readonly exposeBaseDir?: boolean } = {},
): PortableTool {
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
      const skill = listSkills().find((entry) => !entry.disableModelInvocation && entry.name === skillName);
      if (skill === undefined) {
        return { isError: true, output: [{ type: "text", text: `Unknown skill: ${String(args.name)}` }] };
      }
      const rawRelPath = typeof args.path === "string" ? args.path.trim() : "";
      if (skill.kind === "inline") {
        if (rawRelPath !== "" && rawRelPath !== "SKILL.md") {
          return {
            isError: true,
            output: [{ type: "text", text: `Skill resource not found: ${rawRelPath}` }],
          };
        }
        return {
          output: [
            {
              type: "text",
              text: `<skill_content name="${escapeXml(skill.name)}">\n${skill.body.trim()}\n</skill_content>`,
            },
          ],
        };
      }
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
 * Built-in skill tools required for `agentDir` given `codingTools` and optional layer overrides:
 * registered whenever any model-invocable inline skill exists (not on disk) or when workspace `read` is disabled
 * and model-invocable skills exist.
 */
export function skillToolsFor(
  agentDir: string,
  codingTools: readonly CodingToolName[] = CODING_TOOL_NAMES,
  layerOptions?: { readonly skills?: readonly Skill[]; readonly hiddenSkills?: ReadonlySet<string> },
): readonly PortableTool[] {
  const tools = new Set<CodingToolName>(codingTools);
  const listSkills = () => resolveEffectiveSkills(agentDir, layerOptions?.skills, layerOptions?.hiddenSkills);
  const listed = listSkills().filter((skill) => !skill.disableModelInvocation);
  if (listed.length === 0) return [];
  const hasInlineSkill = listed.some((skill) => skill.kind === "inline");
  if (tools.has("read") && !hasInlineSkill) return [];
  return [createReadSkillTool(listSkills, { exposeBaseDir: tools.has("bash") })];
}

/** The skills the model may choose, loaded progressively via `read` (file mode) or `read_skill` (tool mode). */
export function skillsPrompt(skills: readonly Skill[], mode: "file" | "tool"): string | undefined {
  const listed = skills.filter((skill) => !skill.disableModelInvocation);
  if (listed.length === 0) return undefined;
  const hasInline = listed.some((skill) => skill.kind === "inline");
  const hasFile = listed.some((skill) => skill.kind === "file");
  const header =
    mode === "file"
      ? hasInline && hasFile
        ? [
            "The following skills provide specialized instructions for specific tasks.",
            `Use the read tool to load a skill that lists a <location>, or call ${READ_SKILL_TOOL_NAME} with the skill's name to load any inline skill.`,
            "When a file skill references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.",
          ]
        : hasInline
          ? [
              "The following skills provide specialized instructions for specific tasks.",
              `When a task matches a skill's description, call the ${READ_SKILL_TOOL_NAME} tool with the skill's name to load its instructions.`,
            ]
          : [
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
      ...(mode === "file" && skill.kind === "file" ? [`    <location>${escapeXml(skill.filePath)}</location>`] : []),
      "  </skill>",
    ]),
    "</available_skills>",
  ].join("\n");
}
