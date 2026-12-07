/** The program's `fastagent.config.ts`, checked: the one place an agent's settings are written. */
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { declareServers } from "../mcp/config.ts";
import { modelRefOf } from "../model-ref.ts";
import { decodeRuntimeCliEnv } from "../process-env.ts";
import {
  CODING_TOOL_NAMES,
  type ActiveSandboxMode,
  type AgentConfig,
  type CodemodeOptions,
  type CodemodeSetting,
  type CodingToolName,
  type CodingToolsConfig,
  type HarnessName,
  type SandboxConfigObject,
  type SandboxMode,
  type SandboxProviderName,
  type SandboxSetting,
} from "./define.ts";
import type { SandboxProvider } from "./sandbox.ts";
import type { AgentDefinition } from "../definition/definition.ts";

const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly ModelThinkingLevel[];
const THINKING_LEVEL_SET = new Set<string>(THINKING_LEVELS);
const MAX_STARTERS = 6;
const MAX_STARTER_LENGTH = 200;

const KEYS = [
  "model",
  "thinkingLevel",
  "harness",
  "sandbox",
  "codingTools",
  "codemode",
  "maxSteps",
  "starters",
  "providers",
  "mcpServers",
];
const KEY_SET = new Set<string>(KEYS);
const CODING_TOOL_SET = new Set<string>(CODING_TOOL_NAMES);
const CODEMODE_OBJECT_KEYS = new Set<string>(["timeoutMs", "memoryLimitBytes", "maxOutputTokens", "inlineBudget"]);
const MAX_CODEMODE_TIMEOUT_MS = 2_147_483_647;

export const CODEMODE_TOOL_NAME = "codemode";
const DEFAULT_CODEMODE_TIMEOUT_MS = 60_000;
const DEFAULT_CODEMODE_MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
const DEFAULT_CODEMODE_MAX_OUTPUT_TOKENS = 10_000;
const DEFAULT_CODEMODE_INLINE_BUDGET = 3_000;

export interface ResolvedCodemodeConfig {
  readonly timeoutMs: number;
  readonly memoryLimitBytes: number;
  readonly maxOutputTokens: number;
  readonly inlineBudget: number;
}
const ACTIVE_SANDBOX_MODES = ["workspace", "read-only"] as const satisfies readonly ActiveSandboxMode[];
const ACTIVE_SANDBOX_MODE_SET = new Set<string>(ACTIVE_SANDBOX_MODES);
const RESERVED_PROVIDER_NAMES = new Set<string>(["off", "workspace", "read-only"]);
const SANDBOX_OBJECT_KEYS = new Set<string>(["provider", "mode", "options"]);
const HARNESS_IDENTIFIER = /^[a-z][a-z0-9-]*$/;
export const SANDBOX_PROVIDER_IDENTIFIER = /^[a-z][a-z0-9-]*$/;

export const HARNESS_ENV = "FASTAGENT_HARNESS";
export const SANDBOX_ENV = "FASTAGENT_SANDBOX";

/** External runtime package required by `harness`, or `undefined` for the built-in `pi-durable` harness. */
export function harnessPackage(harness: HarnessName | undefined): string | undefined {
  if (harness === undefined || harness === "pi-durable") return undefined;
  return HARNESS_IDENTIFIER.test(harness) ? `@fastagent-sh/harness-${harness}` : undefined;
}

/** Subpath specifier in `@fastagent-sh/fastagent/sandboxes/<name>` for a declarative sandbox provider name (e.g. `"e2b"`). */
export function sandboxProviderSubpath(provider: SandboxProviderName | undefined): string | undefined {
  if (provider === undefined) return undefined;
  return SANDBOX_PROVIDER_IDENTIFIER.test(provider) ? `@fastagent-sh/fastagent/sandboxes/${provider}` : undefined;
}

/**
 * Optional vendor SDK package required by a built-in cloud sandbox provider name (if known).
 * Intentionally omits `"cloudflare"` because Cloudflare Worker HTTP gateway mode needs no local `@cloudflare/sandbox`.
 */
export function sandboxVendorPackage(provider: SandboxProviderName | undefined): string | undefined {
  switch (provider) {
    case "e2b":
      return "e2b";
    case "vercel":
      return "@vercel/sandbox";
    case "modal":
      return "modal";
    case "opensandbox":
      return "@alibaba-group/opensandbox";
    case "sandboxplease":
      return "sandboxplease";
    default:
      return undefined;
  }
}

/** Type guard for a concrete `SandboxProvider` object (`{ name, open }`). */
export function isSandboxProvider(value: unknown): value is SandboxProvider {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<SandboxProvider>;
  return typeof candidate.name === "string" && candidate.name.trim() !== "" && typeof candidate.open === "function";
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parsed representation of any `SandboxSetting` (string spec, config object, or `SandboxProvider` instance). */
export interface ParsedSandboxSetting {
  readonly mode: SandboxMode;
  readonly providerName?: SandboxProviderName;
  readonly providerInstance?: SandboxProvider;
  readonly providerOptions?: Readonly<Record<string, unknown>>;
}

const SANDBOX_SPEC_HINT =
  'expected "off", "workspace", "read-only", "local", or "<provider>[:workspace|read-only]" (e.g. "e2b", "vercel:read-only")';

function validateProviderName(raw: string, prefix: string): SandboxProviderName {
  if (!SANDBOX_PROVIDER_IDENTIFIER.test(raw) || RESERVED_PROVIDER_NAMES.has(raw)) {
    throw new Error(`${prefix}invalid sandbox provider ${JSON.stringify(raw)} (${SANDBOX_SPEC_HINT})`);
  }
  return raw as SandboxProviderName;
}

/**
 * Parse a compact CLI / env / config sandbox string spec:
 * - `"off"` -> `{ mode: "off" }`
 * - `"workspace"` | `"local"` | `"local:workspace"` -> `{ mode: "workspace" }`
 * - `"read-only"` | `"local:read-only"` -> `{ mode: "read-only" }`
 * - `"<provider>"` | `"<provider>:workspace"` | `"<provider>:read-only"` -> `{ mode, providerName }`
 */
export function parseSandboxSpec(raw: string, prefix = ""): ParsedSandboxSetting {
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new Error(`${prefix}invalid sandbox ${JSON.stringify(raw)} (${SANDBOX_SPEC_HINT})`);
  }
  if (trimmed === "off") return { mode: "off" };
  if (trimmed === "workspace" || trimmed === "local") return { mode: "workspace" };
  if (trimmed === "read-only") return { mode: "read-only" };

  const colonIndex = trimmed.indexOf(":");
  if (colonIndex === -1) {
    return { mode: "workspace", providerName: validateProviderName(trimmed, prefix) };
  }
  const left = trimmed.slice(0, colonIndex);
  const right = trimmed.slice(colonIndex + 1);
  if (!ACTIVE_SANDBOX_MODE_SET.has(right)) {
    throw new Error(
      `${prefix}invalid sandbox ${JSON.stringify(raw)}: mode after ":" must be "workspace" or "read-only" (${SANDBOX_SPEC_HINT})`,
    );
  }
  const mode = right as ActiveSandboxMode;
  if (left === "local") return { mode };
  return { mode, providerName: validateProviderName(left, prefix) };
}

/** Parse and validate any unified `SandboxSetting` (string spec, `{ provider, mode, options }`, or `SandboxProvider`). */
export function parseSandboxSetting(setting: unknown, prefix = ""): ParsedSandboxSetting {
  if (typeof setting === "string") return parseSandboxSpec(setting, prefix);
  if (isSandboxProvider(setting)) return { mode: "workspace", providerInstance: setting };
  if (!isPlainRecord(setting)) {
    throw new Error(
      `${prefix}invalid sandbox ${JSON.stringify(setting)}: expected a sandbox spec string, { provider, mode, options }, or a SandboxProvider`,
    );
  }
  const unknownKey = Object.keys(setting).find((key) => !SANDBOX_OBJECT_KEYS.has(key));
  if (unknownKey !== undefined) {
    throw new Error(`${prefix}sandbox: unknown key "${unknownKey}" (allowed: provider, mode, options)`);
  }
  const obj = setting as SandboxConfigObject;
  let mode: ActiveSandboxMode = "workspace";
  if (obj.mode !== undefined) {
    if (obj.mode === ("off" as string)) {
      throw new Error(`${prefix}sandbox: use sandbox: "off" instead of { mode: "off" }`);
    }
    if (typeof obj.mode !== "string" || !ACTIVE_SANDBOX_MODE_SET.has(obj.mode)) {
      throw new Error(`${prefix}sandbox.mode must be "workspace" or "read-only" (got ${JSON.stringify(obj.mode)})`);
    }
    mode = obj.mode as ActiveSandboxMode;
  }
  let providerName: SandboxProviderName | undefined;
  let providerInstance: SandboxProvider | undefined;
  if (obj.provider !== undefined && obj.provider !== "local") {
    if (typeof obj.provider === "string") {
      providerName = validateProviderName(obj.provider, `${prefix}sandbox.provider: `);
    } else if (isSandboxProvider(obj.provider)) {
      providerInstance = obj.provider;
    } else {
      throw new Error(
        `${prefix}sandbox.provider must be "local", a cloud provider name (e.g. "e2b", "vercel"), or a SandboxProvider`,
      );
    }
  }
  let providerOptions: Readonly<Record<string, unknown>> | undefined;
  if (obj.options !== undefined) {
    if (!isPlainRecord(obj.options)) {
      throw new Error(`${prefix}sandbox.options must be an object`);
    }
    if (providerInstance !== undefined) {
      throw new Error(`${prefix}sandbox.options cannot be combined with a pre-built SandboxProvider instance`);
    }
    if (providerName === undefined) {
      throw new Error(`${prefix}sandbox.options requires a named cloud sandbox provider (e.g. provider: "e2b")`);
    }
    providerOptions = obj.options;
  }
  return {
    mode,
    ...(providerName === undefined ? {} : { providerName }),
    ...(providerInstance === undefined ? {} : { providerInstance }),
    ...(providerOptions === undefined ? {} : { providerOptions }),
  };
}

/** Whether a `SandboxSetting` selects a remote/custom `SandboxProvider` (rather than `"off"` or local OS sandbox). */
export function isRemoteSandboxSetting(setting: SandboxSetting | undefined): boolean {
  if (setting === undefined) return false;
  const parsed = parseSandboxSetting(setting);
  return parsed.providerName !== undefined || parsed.providerInstance !== undefined;
}

export interface HarnessSelection {
  readonly harness: HarnessName;
  readonly sandbox?: SandboxMode;
  readonly sandboxProvider?: SandboxProviderName;
  readonly sandboxProviderInstance?: SandboxProvider;
  readonly sandboxProviderOptions?: Readonly<Record<string, unknown>>;
}

function validateHarnessIdentifier(raw: string, prefix = ""): void {
  if (!HARNESS_IDENTIFIER.test(raw)) {
    throw new Error(
      `${prefix}invalid harness name ${JSON.stringify(raw)} (expected a lowercase identifier such as "pi-durable" or "dsh")`,
    );
  }
}

/**
 * Apply a loaded `HarnessProvider`'s capabilities to a resolved `HarnessSelection`:
 * refuses any sandbox mode or sandbox provider when `supportsSandbox !== true`, and defaults `sandbox` to `"off"`
 * when `supportsSandbox === true`. Shared by both the run plane (`openServing`) and observation plane (`fastagent info`).
 */
export function applyHarnessCapabilities(
  selection: HarnessSelection,
  provider: { readonly name: string; readonly supportsSandbox?: boolean },
): HarnessSelection {
  const requestedProvider = selection.sandboxProviderInstance ?? selection.sandboxProvider;
  if (provider.supportsSandbox !== true) {
    if (requestedProvider !== undefined) {
      const label = typeof requestedProvider === "string" ? requestedProvider : requestedProvider.name;
      throw new Error(`sandbox (${JSON.stringify(label)}) is not supported by harness "${provider.name}"`);
    }
    if (selection.sandbox !== undefined) {
      throw new Error(`sandbox (${JSON.stringify(selection.sandbox)}) is not supported by harness "${provider.name}"`);
    }
    return { harness: provider.name as HarnessName };
  }
  return {
    ...selection,
    harness: provider.name as HarnessName,
    sandbox: selection.sandbox ?? "off",
  };
}

/**
 * Resolve the effective harness and unified sandbox posture with precedence:
 * explicit override (CLI flag / openAgent option) > environment (`FASTAGENT_HARNESS` / `FASTAGENT_SANDBOX`) >
 * `fastagent.config.ts` > defaults (`"pi-durable"`, `sandbox: "off"`).
 */
export function resolveHarnessSelection(
  config: Pick<AgentConfig, "harness" | "sandbox">,
  overrides: {
    readonly harness?: string;
    readonly sandbox?: SandboxSetting;
  } = {},
  env?: Readonly<Record<string, string | undefined>>,
  providerCapabilities?: { readonly supportsSandbox: boolean },
): HarnessSelection {
  const envHarness = env === undefined ? decodeRuntimeCliEnv().harness : env[HARNESS_ENV];
  const envSandbox = env === undefined ? decodeRuntimeCliEnv().sandbox : env[SANDBOX_ENV];
  const rawHarness = overrides.harness ?? (envHarness || config.harness) ?? "pi-durable";
  validateHarnessIdentifier(rawHarness);
  const harness = rawHarness as HarnessName;

  const rawSandbox: SandboxSetting | undefined = overrides.sandbox ?? (envSandbox || config.sandbox);
  const parsedSandbox = rawSandbox === undefined ? undefined : parseSandboxSetting(rawSandbox);

  const baseSelection: HarnessSelection = {
    harness,
    ...(parsedSandbox?.mode === undefined ? {} : { sandbox: parsedSandbox.mode }),
    ...(parsedSandbox?.providerName === undefined ? {} : { sandboxProvider: parsedSandbox.providerName }),
    ...(parsedSandbox?.providerInstance === undefined
      ? {}
      : { sandboxProviderInstance: parsedSandbox.providerInstance }),
    ...(parsedSandbox?.providerOptions === undefined ? {} : { sandboxProviderOptions: parsedSandbox.providerOptions }),
  };

  if (providerCapabilities !== undefined) {
    return applyHarnessCapabilities(baseSelection, {
      name: harness,
      supportsSandbox: providerCapabilities.supportsSandbox,
    });
  }
  const sandboxMode = baseSelection.sandbox ?? (harness === "pi-durable" || harness === "dsh" ? "off" : undefined);
  return {
    ...baseSelection,
    ...(sandboxMode === undefined ? {} : { sandbox: sandboxMode }),
  };
}

/** Resolve `codingTools` from config into the concrete list of built-in coding tools to install. */
export function resolveCodingTools(setting: CodingToolsConfig | undefined): readonly CodingToolName[] {
  if (setting === undefined || setting === true) return CODING_TOOL_NAMES;
  if (setting === false) return [];
  return setting;
}

function checkPositiveSafeInt(value: unknown, field: string, prefix: string, max?: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || (max !== undefined && value > max)) {
    const cap = max === undefined ? "" : ` <= ${max}`;
    throw new Error(`${prefix}codemode.${field} must be a positive integer${cap}`);
  }
  return value;
}

/** Parse and validate `codemode` setting (`override ?? configSetting`), returning `undefined` when disabled. */
export function resolveCodemodeConfig(
  configSetting: CodemodeSetting | undefined,
  overrideSetting?: CodemodeSetting,
  prefix = "",
): ResolvedCodemodeConfig | undefined {
  const effective = overrideSetting !== undefined ? overrideSetting : configSetting;
  if (effective === undefined || effective === false) return undefined;
  if (effective === true) {
    return {
      timeoutMs: DEFAULT_CODEMODE_TIMEOUT_MS,
      memoryLimitBytes: DEFAULT_CODEMODE_MEMORY_LIMIT_BYTES,
      maxOutputTokens: DEFAULT_CODEMODE_MAX_OUTPUT_TOKENS,
      inlineBudget: DEFAULT_CODEMODE_INLINE_BUDGET,
    };
  }
  if (!isPlainRecord(effective)) {
    throw new Error(`${prefix}"codemode" must be a boolean or an options object`);
  }
  const unknownKey = Object.keys(effective).find((key) => !CODEMODE_OBJECT_KEYS.has(key));
  if (unknownKey !== undefined) {
    throw new Error(
      `${prefix}codemode: unknown key "${unknownKey}" (allowed: timeoutMs, memoryLimitBytes, maxOutputTokens, inlineBudget)`,
    );
  }
  const typed = effective as CodemodeOptions;
  return {
    timeoutMs:
      typed.timeoutMs === undefined
        ? DEFAULT_CODEMODE_TIMEOUT_MS
        : checkPositiveSafeInt(typed.timeoutMs, "timeoutMs", prefix, MAX_CODEMODE_TIMEOUT_MS),
    memoryLimitBytes:
      typed.memoryLimitBytes === undefined
        ? DEFAULT_CODEMODE_MEMORY_LIMIT_BYTES
        : checkPositiveSafeInt(typed.memoryLimitBytes, "memoryLimitBytes", prefix),
    maxOutputTokens:
      typed.maxOutputTokens === undefined
        ? DEFAULT_CODEMODE_MAX_OUTPUT_TOKENS
        : checkPositiveSafeInt(typed.maxOutputTokens, "maxOutputTokens", prefix),
    inlineBudget:
      typed.inlineBudget === undefined
        ? DEFAULT_CODEMODE_INLINE_BUDGET
        : checkPositiveSafeInt(typed.inlineBudget, "inlineBudget", prefix),
  };
}

function checkCodingTools(value: unknown, file: string): void {
  if (value === undefined || typeof value === "boolean") return;
  if (!Array.isArray(value)) {
    throw new Error(`${file}: "codingTools" must be a boolean or an array of (${CODING_TOOL_NAMES.join(", ")})`);
  }
  const invalidIndex = value.findIndex((item) => typeof item !== "string" || !CODING_TOOL_SET.has(item));
  if (invalidIndex !== -1) {
    throw new Error(
      `${file}: unknown coding tool ${JSON.stringify(value[invalidIndex])} (allowed: ${CODING_TOOL_NAMES.join(", ")})`,
    );
  }
  const duplicate = (value as readonly string[]).find((item, index, list) => list.indexOf(item) !== index);
  if (duplicate !== undefined) {
    throw new Error(`${file}: duplicate coding tool "${duplicate}"`);
  }
}

function checkScalarConfigFields(config: AgentConfig, file: string): void {
  const problems: string[] = [];
  if (config.model !== undefined) {
    if (typeof config.model !== "string" || config.model.length < 3) {
      problems.push("/model must be a string of at least 3 characters");
    }
  }
  if (config.thinkingLevel !== undefined) {
    if (typeof config.thinkingLevel !== "string" || !THINKING_LEVEL_SET.has(config.thinkingLevel)) {
      problems.push(`/thinkingLevel must be one of (${THINKING_LEVELS.join(", ")})`);
    }
  }
  if (config.maxSteps !== undefined) {
    if (typeof config.maxSteps !== "number" || !Number.isInteger(config.maxSteps) || config.maxSteps < 1) {
      problems.push("/maxSteps must be an integer >= 1");
    }
  }
  if (config.starters !== undefined) {
    if (!Array.isArray(config.starters)) {
      problems.push("/starters must be an array");
    } else {
      if (config.starters.length > MAX_STARTERS) {
        problems.push(`/starters must have <= ${MAX_STARTERS} items`);
      }
      for (let i = 0; i < config.starters.length; i++) {
        const item = config.starters[i];
        if (typeof item !== "string") {
          problems.push(`/starters/${i} must be a string`);
        } else if (item.length > MAX_STARTER_LENGTH || !/\S/.test(item)) {
          problems.push(`/starters/${i} must be a non-blank string of <= ${MAX_STARTER_LENGTH} characters`);
        }
      }
    }
  }
  if (problems.length > 0) {
    throw new Error(`${file}: ${problems.join("; ")}`);
  }
}

/** The program's `fastagent.config.ts` default export, checked; `{}` without one. */
export function checkProgramConfig(config: unknown, file: string): AgentConfig {
  if (config === undefined) return {};
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw new Error(`${file} must default-export defineAgent({ ... })`);
  }
  const unknownKey = Object.keys(config).find((key) => !KEY_SET.has(key));
  if (unknownKey !== undefined) {
    const hint = unknownKey === "defaults" ? ": its keys are top-level now (model, thinkingLevel, starters)" : "";
    throw new Error(`${file}: unknown key "${unknownKey}"${hint} (keys: ${KEYS.join(", ")})`);
  }
  const typed = config as AgentConfig;
  const { model, harness, sandbox, codingTools, codemode, providers, mcpServers } = typed;
  checkScalarConfigFields(typed, file);
  if (harness !== undefined) {
    if (typeof harness !== "string") {
      throw new Error(`${file}: "harness" must be a string`);
    }
    validateHarnessIdentifier(harness, `${file}: `);
  }
  if (sandbox !== undefined) {
    parseSandboxSetting(sandbox, `${file}: `);
  }
  checkCodingTools(codingTools, file);
  if (codemode !== undefined) {
    resolveCodemodeConfig(codemode, undefined, `${file}: `);
  }
  if (model !== undefined) modelRefOf(model, `${file}: /model`);
  if (providers !== undefined && !Array.isArray(providers)) throw new Error(`${file}: "providers" must be an array`);
  if (mcpServers !== undefined) declareServers(mcpServers, file);
  return typed;
}

/** What `info()` reports of who the agent is: the package's name and description, and its starters. */
export function agentPresentation(definition: AgentDefinition): {
  agent: { name: string; description?: string };
  starters?: readonly string[];
} {
  return {
    agent: {
      name: definition.name,
      ...(definition.description === undefined ? {} : { description: definition.description }),
    },
    ...(definition.config.starters === undefined ? {} : { starters: definition.config.starters }),
  };
}
