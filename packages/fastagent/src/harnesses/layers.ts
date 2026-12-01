/**
 * Resolved runtime context layers: pre-flattened read-only overlays (instructions, skills, hidden skills, defaults,
 * and MCP servers) applied identically across `openAgent()`, CLI `--layer`/`FASTAGENT_LAYERS`, and both harnesses
 * without introducing org/workspace hierarchy logic into the FastAgent kernel.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, delimiter, extname, join, resolve } from "node:path";
import * as Schema from "effect/Schema";
import { type LayerInfo, ThinkingLevel } from "@fastagent-sh/client/agent-api";
import {
  type McpDeclaration,
  type McpServerInput,
  declareMcp,
  declareServers,
  mergeMcpDeclarations,
} from "../mcp/config.ts";
import { decodeRuntimeCliEnv } from "../process-env.ts";
import { type FileSkill, type InlineSkill, SKILL_NAME, type Skill, frontmatter, inspectSkills } from "./skills.ts";

export const LAYERS_ENV = "FASTAGENT_LAYERS";

/** In-memory AAIF skill supplied programmatically through a runtime context layer. */
export interface ContextLayerSkill {
  readonly name: string;
  readonly description: string;
  /** Markdown skill body (YAML frontmatter is stripped if present). */
  readonly content: string;
  readonly license?: string;
  readonly compatibility?: string;
  readonly metadata?: Readonly<Record<string, string>>;
  readonly allowedTools?: readonly string[];
  readonly disableModelInvocation?: boolean;
}

/** Inherited runtime defaults carried by a context layer. */
export interface ContextLayerDefaults {
  readonly model?: string;
  readonly thinkingLevel?: ThinkingLevel;
  readonly maxSteps?: number;
}

/**
 * One pre-flattened read-only context layer supplied at runtime (for example an organization or workspace overlay).
 * FastAgent never walks org/workspace trees itself; callers flatten their hierarchy and pass the ordered list from
 * broadest to narrowest (later layers win on skill, default, and MCP server conflicts).
 */
export interface ContextLayer {
  /** Stable identifier for this layer (e.g. `"org:acme"`, `"workspace:eng"`). Must be unique across layers. */
  readonly id: string;
  /** Optional human-readable label surfaced in sanitized `info().layers` metadata. */
  readonly label?: string;
  /** Additive read-only instruction segment(s) appended after artifact `SYSTEM.md` and `AGENTS.md`. */
  readonly instructions?: string | readonly string[];
  /** Additional or overriding in-memory skills (nearest-wins over earlier layers and artifact `skills/`). */
  readonly skills?: readonly ContextLayerSkill[];
  /** Skill names hidden from model discovery, `/skill:<name>`, and `read_skill` (including artifact skills). */
  readonly hideSkills?: readonly string[];
  /** Runtime defaults overriding earlier layers and artifact `fastagent.config.ts`. */
  readonly defaults?: ContextLayerDefaults;
  /** Additional or overriding MCP server declarations (nearest-wins by server name, supports `${VAR}` secrets). */
  readonly mcpServers?: Readonly<Record<string, McpServerInput>>;
}

export type ContextLayersInput = readonly ContextLayer[];

/** Internal directory-backed layer extension preserving real file paths for disk-loaded `--layer <dir>` overlays. */
const FILE_SKILLS_SYMBOL: unique symbol = Symbol.for("@fastagent-sh/fastagent/layerFileSkills");
const MCP_DECLARATIONS_SYMBOL: unique symbol = Symbol.for("@fastagent-sh/fastagent/layerMcpDeclarations");
const EXTRA_READABLE_ROOTS_SYMBOL: unique symbol = Symbol.for("@fastagent-sh/fastagent/layerExtraReadableRoots");

interface InternalContextLayer extends ContextLayer {
  readonly [FILE_SKILLS_SYMBOL]?: readonly FileSkill[];
  readonly [MCP_DECLARATIONS_SYMBOL]?: readonly McpDeclaration[];
  readonly [EXTRA_READABLE_ROOTS_SYMBOL]?: readonly string[];
}

interface ResolvedLayerInstruction {
  readonly id: string;
  readonly label?: string;
  readonly text: string;
}

/** Validated, flattened runtime layer state consumed by `openServing`, prompt/skill assembly, and `info()`. */
export interface ResolvedContextLayers {
  readonly instructions: readonly ResolvedLayerInstruction[];
  readonly skills: readonly Skill[];
  readonly hiddenSkills: ReadonlySet<string>;
  readonly defaults: ContextLayerDefaults;
  readonly mcpDeclarations: readonly McpDeclaration[];
  readonly extraReadableRoots: readonly string[];
  readonly provenance: readonly LayerInfo[];
}

const EMPTY_RESOLVED_LAYERS: ResolvedContextLayers = Object.freeze({
  instructions: Object.freeze([]),
  skills: Object.freeze([]),
  hiddenSkills: new Set<string>(),
  defaults: Object.freeze({}),
  mcpDeclarations: Object.freeze([]),
  extraReadableRoots: Object.freeze([]),
  provenance: Object.freeze([]),
});

const ALLOWED_LAYER_KEYS: ReadonlySet<string> = new Set([
  "id",
  "label",
  "instructions",
  "skills",
  "hideSkills",
  "defaults",
  "mcpServers",
]);

const ALLOWED_DEFAULTS_KEYS: ReadonlySet<string> = new Set(["model", "thinkingLevel", "maxSteps"]);
const ALLOWED_SKILL_KEYS: ReadonlySet<string> = new Set([
  "name",
  "description",
  "content",
  "license",
  "compatibility",
  "metadata",
  "allowedTools",
  "disableModelInvocation",
]);

const isThinkingLevel = Schema.is(ThinkingLevel);

function assertPlainObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function assertNoUnknownKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  const unknown = Object.keys(obj).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    throw new Error(`${label} has unknown key(s): ${unknown.map((key) => JSON.stringify(key)).join(", ")}`);
  }
}

function normalizeInstructions(raw: unknown, label: string): string | undefined {
  if (raw === undefined) return undefined;
  const parts: string[] = [];
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed !== "") parts.push(trimmed);
  } else if (Array.isArray(raw)) {
    for (const [index, entry] of raw.entries()) {
      if (typeof entry !== "string") {
        throw new Error(`${label}.instructions[${index}] must be a string`);
      }
      const trimmed = entry.trim();
      if (trimmed !== "") parts.push(trimmed);
    }
  } else {
    throw new Error(`${label}.instructions must be a string or an array of strings`);
  }
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

function normalizeInlineSkill(raw: unknown, layerId: string, label: string): InlineSkill {
  const obj = assertPlainObject(raw, label);
  assertNoUnknownKeys(obj, ALLOWED_SKILL_KEYS, label);
  const { name, description, content, license, compatibility, metadata, allowedTools, disableModelInvocation } = obj;
  if (typeof name !== "string" || name.length > 64 || !SKILL_NAME.test(name)) {
    throw new Error(`${label}.name must be lowercase letters, digits, and single hyphens (max 64 chars)`);
  }
  if (typeof description !== "string" || description.trim() === "" || description.length > 1024) {
    throw new Error(`${label}.description must be a non-empty string of at most 1024 characters`);
  }
  if (typeof content !== "string" || content.trim() === "") {
    throw new Error(`${label}.content must be a non-empty string`);
  }
  if (license !== undefined && (typeof license !== "string" || license.trim() === "")) {
    throw new Error(`${label}.license must be a non-empty string`);
  }
  if (
    compatibility !== undefined &&
    (typeof compatibility !== "string" || compatibility.trim() === "" || compatibility.length > 500)
  ) {
    throw new Error(`${label}.compatibility must be a non-empty string of at most 500 characters`);
  }
  let normalizedMetadata: Readonly<Record<string, string>> | undefined;
  if (metadata !== undefined) {
    const metaObj = assertPlainObject(metadata, `${label}.metadata`);
    for (const [k, v] of Object.entries(metaObj)) {
      if (typeof v !== "string") throw new Error(`${label}.metadata.${k} must be a string`);
    }
    normalizedMetadata = Object.freeze({ ...(metaObj as Record<string, string>) });
  }
  let normalizedAllowedTools: readonly string[] | undefined;
  if (allowedTools !== undefined) {
    if (!Array.isArray(allowedTools) || allowedTools.some((item) => typeof item !== "string" || item.trim() === "")) {
      throw new Error(`${label}.allowedTools must be an array of non-empty strings`);
    }
    normalizedAllowedTools = Object.freeze(allowedTools.map((item) => item.trim()));
  }
  if (disableModelInvocation !== undefined && typeof disableModelInvocation !== "boolean") {
    throw new Error(`${label}.disableModelInvocation must be a boolean`);
  }
  const parsed = frontmatter(content, `${label} (${name})`);
  const body = parsed.body.trim();
  if (body === "") {
    throw new Error(`${label}.content must contain non-empty skill instructions`);
  }
  return {
    kind: "inline",
    layerId,
    name,
    description: description.trim(),
    body,
    ...(typeof license === "string" ? { license: license.trim() } : {}),
    ...(typeof compatibility === "string" ? { compatibility: compatibility.trim() } : {}),
    ...(normalizedMetadata === undefined ? {} : { metadata: normalizedMetadata }),
    ...(normalizedAllowedTools === undefined ? {} : { allowedTools: normalizedAllowedTools }),
    disableModelInvocation: disableModelInvocation === true,
  };
}

function normalizeDefaults(raw: unknown, label: string): ContextLayerDefaults | undefined {
  if (raw === undefined) return undefined;
  const obj = assertPlainObject(raw, label);
  assertNoUnknownKeys(obj, ALLOWED_DEFAULTS_KEYS, label);
  const { model, thinkingLevel, maxSteps } = obj;
  if (model !== undefined && (typeof model !== "string" || model.trim() === "")) {
    throw new Error(`${label}.model must be a non-empty "provider/modelId" string`);
  }
  if (thinkingLevel !== undefined && !isThinkingLevel(thinkingLevel)) {
    throw new Error(`${label}.thinkingLevel is invalid: ${JSON.stringify(thinkingLevel)}`);
  }
  if (maxSteps !== undefined && (typeof maxSteps !== "number" || !Number.isInteger(maxSteps) || maxSteps < 1)) {
    throw new Error(`${label}.maxSteps must be an integer >= 1`);
  }
  const normalized: { model?: string; thinkingLevel?: ThinkingLevel; maxSteps?: number } = {};
  if (typeof model === "string") normalized.model = model.trim();
  if (thinkingLevel !== undefined) normalized.thinkingLevel = thinkingLevel;
  if (typeof maxSteps === "number") normalized.maxSteps = maxSteps;
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizeHideSkills(raw: unknown, label: string): readonly string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error(`${label}.hideSkills must be an array of skill names`);
  const names: string[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of raw.entries()) {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw new Error(`${label}.hideSkills[${index}] must be a non-empty string`);
    }
    const trimmed = entry.trim();
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      names.push(trimmed);
    }
  }
  return names;
}

/** Validate and flatten ordered context layers into a harness-neutral resolved overlay and sanitized provenance. */
export function normalizeContextLayers(
  input: ContextLayersInput | undefined,
  options: { readonly baseDir?: string } = {},
): ResolvedContextLayers {
  if (input === undefined || input.length === 0) return EMPTY_RESOLVED_LAYERS;
  if (!Array.isArray(input)) {
    throw new Error("layers must be an array of context layer objects");
  }

  const baseDir = resolve(options.baseDir ?? process.cwd());
  const seenLayerIds = new Set<string>();
  const instructions: ResolvedLayerInstruction[] = [];
  const skillsByName = new Map<string, Skill>();
  const hiddenSkills = new Set<string>();
  let mergedDefaults: ContextLayerDefaults = {};
  let mergedMcp: McpDeclaration[] = [];
  const extraReadableRootsSet = new Set<string>();
  const provenance: LayerInfo[] = [];

  for (const [index, rawLayer] of input.entries()) {
    const label = `layers[${index}]`;
    const obj = assertPlainObject(rawLayer, label);
    assertNoUnknownKeys(obj, ALLOWED_LAYER_KEYS, label);
    const internal = rawLayer as InternalContextLayer;

    if (typeof obj.id !== "string" || obj.id.trim() === "") {
      throw new Error(`${label}.id must be a non-empty string`);
    }
    const id = obj.id.trim();
    if (seenLayerIds.has(id)) {
      throw new Error(`duplicate context layer id "${id}"`);
    }
    seenLayerIds.add(id);

    if (obj.label !== undefined && (typeof obj.label !== "string" || obj.label.trim() === "")) {
      throw new Error(`${label}.label must be a non-empty string`);
    }
    const displayLabel = typeof obj.label === "string" ? obj.label.trim() : undefined;
    const layerTag = `layer "${id}"`;

    const instructionText = normalizeInstructions(obj.instructions, layerTag);
    if (instructionText !== undefined) {
      instructions.push({
        id,
        ...(displayLabel === undefined ? {} : { label: displayLabel }),
        text: instructionText,
      });
    }

    const layerSkills: Skill[] = [];
    const seenLayerSkillNames = new Set<string>();
    for (const fileSkill of internal[FILE_SKILLS_SYMBOL] ?? []) {
      seenLayerSkillNames.add(fileSkill.name);
      layerSkills.push(fileSkill);
    }
    if (obj.skills !== undefined) {
      if (!Array.isArray(obj.skills)) throw new Error(`${layerTag}.skills must be an array`);
      for (const [skillIndex, rawSkill] of obj.skills.entries()) {
        const inlineSkill = normalizeInlineSkill(rawSkill, id, `${layerTag}.skills[${skillIndex}]`);
        if (seenLayerSkillNames.has(inlineSkill.name)) {
          throw new Error(`${layerTag}: duplicate skill "${inlineSkill.name}" within the same layer`);
        }
        seenLayerSkillNames.add(inlineSkill.name);
        layerSkills.push(inlineSkill);
      }
    }
    for (const skill of layerSkills) {
      hiddenSkills.delete(skill.name);
      skillsByName.set(skill.name, skill);
    }

    const layerHidden = normalizeHideSkills(obj.hideSkills, layerTag);
    for (const hiddenName of layerHidden) {
      skillsByName.delete(hiddenName);
      hiddenSkills.add(hiddenName);
    }

    const layerDefaults = normalizeDefaults(obj.defaults, `${layerTag}.defaults`);
    if (layerDefaults !== undefined) {
      mergedDefaults = {
        ...(mergedDefaults.model === undefined ? {} : { model: mergedDefaults.model }),
        ...(mergedDefaults.thinkingLevel === undefined ? {} : { thinkingLevel: mergedDefaults.thinkingLevel }),
        ...(mergedDefaults.maxSteps === undefined ? {} : { maxSteps: mergedDefaults.maxSteps }),
        ...layerDefaults,
      };
    }

    const layerMcpDeclarations: McpDeclaration[] =
      internal[MCP_DECLARATIONS_SYMBOL] !== undefined
        ? [...internal[MCP_DECLARATIONS_SYMBOL]]
        : Object.entries(declareServers(obj.mcpServers, layerTag)).map(
            ([name, server]): McpDeclaration => ({ name, server, file: layerTag, base: baseDir }),
          );
    if (layerMcpDeclarations.length > 0) {
      mergedMcp = mergeMcpDeclarations(mergedMcp, layerMcpDeclarations);
    }

    for (const root of internal[EXTRA_READABLE_ROOTS_SYMBOL] ?? []) {
      extraReadableRootsSet.add(root);
    }

    const layerSkillNames = layerSkills.map((skill) => skill.name);
    const layerMcpNames = layerMcpDeclarations.map((decl) => decl.name);
    provenance.push({
      id,
      ...(displayLabel === undefined ? {} : { label: displayLabel }),
      hasInstructions: instructionText !== undefined,
      ...(layerSkillNames.length > 0 ? { skills: layerSkillNames } : {}),
      ...(layerHidden.length > 0 ? { hiddenSkills: [...layerHidden] } : {}),
      ...(layerMcpNames.length > 0 ? { mcpServers: layerMcpNames } : {}),
      ...(layerDefaults === undefined ? {} : { defaults: layerDefaults }),
    });
  }

  return {
    instructions,
    skills: [...skillsByName.values()],
    hiddenSkills,
    defaults: mergedDefaults,
    mcpDeclarations: mergedMcp,
    extraReadableRoots: [...extraReadableRootsSet],
    provenance,
  };
}

/** Combine `FASTAGENT_LAYERS` (broader) and explicit `--layer` CLI flags (narrower/higher precedence). */
export function resolveCliLayerPaths(
  flagPaths: readonly string[] | undefined,
  env?: Readonly<Record<string, string | undefined>>,
): string[] {
  const fromEnvRaw = env === undefined ? decodeRuntimeCliEnv().layers : env[LAYERS_ENV];
  const fromEnv =
    typeof fromEnvRaw === "string"
      ? fromEnvRaw
          .split(delimiter)
          .map((entry) => entry.trim())
          .filter(Boolean)
      : [];
  const fromFlags = (flagPaths ?? []).map((entry) => entry.trim()).filter(Boolean);
  return [...fromEnv, ...fromFlags];
}

function readOptionalMarkdown(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  const st = statSync(path);
  if (!st.isFile()) throw new Error(`${path}: expected a file, found a directory`);
  const trimmed = readFileSync(path, "utf8").trim();
  return trimmed === "" ? undefined : trimmed;
}

function loadLayerFile(filePath: string): InternalContextLayer[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    throw new Error(`${filePath}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const fallbackId = basename(filePath, extname(filePath)) || "layer";
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const baseDir = resolve(filePath, "..");
  return items.map((entry, idx) => {
    const obj = assertPlainObject(entry, `${filePath}${Array.isArray(parsed) ? `[${idx}]` : ""}`);
    assertNoUnknownKeys(obj, ALLOWED_LAYER_KEYS, `${filePath}${Array.isArray(parsed) ? `[${idx}]` : ""}`);
    const id =
      typeof obj.id === "string" && obj.id.trim() !== ""
        ? obj.id.trim()
        : Array.isArray(parsed)
          ? `${fallbackId}-${idx + 1}`
          : fallbackId;
    const mcpDecls =
      obj.mcpServers === undefined
        ? undefined
        : Object.entries(declareServers(obj.mcpServers, filePath)).map(
            ([name, server]): McpDeclaration => ({ name, server, file: filePath, base: baseDir }),
          );
    return {
      ...(obj as unknown as ContextLayer),
      id,
      ...(mcpDecls === undefined ? {} : { [MCP_DECLARATIONS_SYMBOL]: mcpDecls }),
    };
  });
}

function loadLayerDirectory(dirPath: string): InternalContextLayer {
  const manifestPath = join(dirPath, "layer.json");
  let manifest: Record<string, unknown> = {};
  if (existsSync(manifestPath)) {
    const st = statSync(manifestPath);
    if (!st.isFile()) throw new Error(`${manifestPath}: expected a JSON file, found a directory`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch (error) {
      throw new Error(`${manifestPath}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    manifest = assertPlainObject(parsed, manifestPath);
    assertNoUnknownKeys(manifest, ALLOWED_LAYER_KEYS, manifestPath);
  }

  const id =
    typeof manifest.id === "string" && manifest.id.trim() !== "" ? manifest.id.trim() : basename(dirPath) || "layer";

  const instructionSegments: string[] = [];
  const systemMd = readOptionalMarkdown(join(dirPath, "SYSTEM.md"));
  if (systemMd !== undefined) instructionSegments.push(systemMd);
  const agentsMd = readOptionalMarkdown(join(dirPath, "AGENTS.md"));
  if (agentsMd !== undefined) instructionSegments.push(agentsMd);
  const manifestInstructions = normalizeInstructions(manifest.instructions, manifestPath);
  if (manifestInstructions !== undefined) instructionSegments.push(manifestInstructions);

  const inspected = inspectSkills(dirPath);
  if (inspected.issues.length > 0) {
    throw new Error(`layer "${id}" has invalid skill(s): ${inspected.issues.join("; ")}`);
  }

  const mcpDeclarations = declareMcp(manifest.mcpServers, dirPath, manifestPath);
  const skillsDir = join(dirPath, "skills");
  const extraReadableRoots = inspected.skills.length > 0 ? [skillsDir] : [];

  return {
    id,
    ...(typeof manifest.label === "string" ? { label: manifest.label } : {}),
    ...(instructionSegments.length > 0 ? { instructions: instructionSegments } : {}),
    ...(manifest.skills !== undefined ? { skills: manifest.skills as readonly ContextLayerSkill[] } : {}),
    ...(manifest.hideSkills !== undefined ? { hideSkills: manifest.hideSkills as readonly string[] } : {}),
    ...(manifest.defaults !== undefined ? { defaults: manifest.defaults as ContextLayerDefaults } : {}),
    ...(inspected.skills.length > 0 ? { [FILE_SKILLS_SYMBOL]: inspected.skills } : {}),
    ...(mcpDeclarations.length > 0 ? { [MCP_DECLARATIONS_SYMBOL]: mcpDeclarations } : {}),
    ...(extraReadableRoots.length > 0 ? { [EXTRA_READABLE_ROOTS_SYMBOL]: extraReadableRoots } : {}),
  };
}

/**
 * Load ordered context layers from CLI `--layer` / `FASTAGENT_LAYERS` paths.
 * Each path may point to a directory (`SYSTEM.md`, `AGENTS.md`, `skills/`, `.mcp.json`, optional `layer.json`)
 * or a JSON file containing one layer object or an array of layer objects.
 */
export function loadContextLayersFromPaths(paths: readonly string[], baseDir: string = process.cwd()): ContextLayer[] {
  const loaded: ContextLayer[] = [];
  for (const rawPath of paths) {
    const resolvedPath = resolve(baseDir, rawPath);
    if (!existsSync(resolvedPath)) {
      throw new Error(`context layer not found: ${rawPath}`);
    }
    const stat = statSync(resolvedPath);
    if (stat.isDirectory()) {
      loaded.push(loadLayerDirectory(resolvedPath));
    } else if (stat.isFile()) {
      loaded.push(...loadLayerFile(resolvedPath));
    } else {
      throw new Error(`context layer must be a directory or JSON file: ${rawPath}`);
    }
  }
  return loaded;
}
