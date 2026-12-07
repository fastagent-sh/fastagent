/**
 * What an agent's author writes in `fastagent.config.ts`: `defineAgent()` returns its typed configuration object;
 * `harnesses/assembly.ts` validates and loads it at startup.
 */
import type { ModelThinkingLevel, Provider } from "@earendil-works/pi-ai";
import type { McpServerInput } from "../mcp/config.ts";
import type { Needs } from "../needs.ts";
import type { SandboxProvider } from "./sandbox.ts";

/** The built-in coding tools FastAgent ships. */
export const CODING_TOOL_NAMES = ["read", "write", "edit", "bash"] as const;
export type CodingToolName = (typeof CODING_TOOL_NAMES)[number];
/** Built-in coding tools to install: `true` (default) for all four, `false` for none, or an explicit subset. */
export type CodingToolsConfig = boolean | readonly CodingToolName[];

/** First-party runtime harnesses; third-party `@fastagent-sh/harness-<name>` plugins are also accepted. */
export type HarnessName = "pi-durable" | "dsh" | (string & {});

/** Built-in `@fastagent-sh/fastagent/sandboxes/<name>` cloud sandbox provider identifiers. */
export type SandboxProviderName =
  | "e2b"
  | "vercel"
  | "modal"
  | "opensandbox"
  | "cloudflare"
  | "sandboxplease"
  | (string & {});

/** Sandbox execution posture across `pi-durable`, `dsh`, and custom `SandboxProvider` implementations. */
const SANDBOX_MODES = ["workspace", "read-only", "off"] as const;
export type SandboxMode = (typeof SANDBOX_MODES)[number];
/** Active sandbox confinement posture (excludes `"off"`). */
export type ActiveSandboxMode = Exclude<SandboxMode, "off">;

/**
 * Compact UNIX sandbox specifier for CLI (`--sandbox`), `FASTAGENT_SANDBOX`, and `fastagent.config.ts`:
 * - `"off"` — disable sandboxing (host/container boundary)
 * - `"workspace"` | `"local"` | `"local:workspace"` — local OS sandbox (writable workspace)
 * - `"read-only"` | `"local:read-only"` — local OS sandbox (read-only)
 * - `"<provider>"` | `"<provider>:workspace"` | `"<provider>:read-only"` — cloud `SandboxProvider` (e.g. `"e2b"`, `"vercel:read-only"`)
 */
export type SandboxSpec =
  | SandboxMode
  | "local"
  | `local:${ActiveSandboxMode}`
  | SandboxProviderName
  | `${SandboxProviderName}:${ActiveSandboxMode}`;

/** Structured sandbox configuration combining a provider (or `"local"`), active mode, and provider factory options. */
export interface SandboxConfigObject {
  readonly provider?: "local" | SandboxProviderName | SandboxProvider;
  readonly mode?: ActiveSandboxMode;
  readonly options?: Readonly<Record<string, unknown>>;
}

/** Unified sandbox setting accepted in `fastagent.config.ts` and `openAgent({ sandbox })`. */
export type SandboxSetting = SandboxSpec | SandboxConfigObject | SandboxProvider;

/** Resource and prompt budgets for opt-in QuickJS-WASM `codemode` tool aggregation. */
export interface CodemodeOptions {
  /** Hard execution deadline (ms) per script (caps `@options.timeout_ms`). Default: `60_000`. */
  readonly timeoutMs?: number;
  /** Maximum heap bytes the QuickJS-WASM VM may allocate per execution. Default: `67_108_864` (64 MiB). */
  readonly memoryLimitBytes?: number;
  /** Default output token budget (`~4 chars/token`) before middle-truncation. Default: `10_000`. */
  readonly maxOutputTokens?: number;
  /** Estimated token budget for inlined TypeScript tool declarations in the system prompt. Default: `3_000`. */
  readonly inlineBudget?: number;
}

/** Opt-in QuickJS-WASM `codemode` configuration (`true` for defaults, `false` to disable, or explicit budgets). */
export type CodemodeSetting = boolean | CodemodeOptions;

/** Model specification inside {@link defineOpenAICompatibleProvider}. */
export interface OpenAICompatibleModelSpec {
  readonly id: string;
  readonly name?: string;
  readonly reasoning?: boolean;
  readonly input?: readonly ("text" | "image")[];
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  readonly cost?: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead?: number;
    readonly cacheWrite?: number;
  };
}

/** Options for {@link defineOpenAICompatibleProvider}. */
export interface OpenAICompatibleProviderOptions {
  /** Provider identifier used in `"<id>/<modelId>"` specs; matching a built-in id replaces it. */
  readonly id: string;
  /** Human-readable provider name (defaults to `id`). */
  readonly name?: string;
  /** OpenAI-compatible endpoint base URL (e.g. `"http://vllm.internal:8000/v1"`). */
  readonly baseUrl: string;
  /** Optional static API key (omit for unauthenticated local gateways). */
  readonly apiKey?: string;
  /** Optional default headers attached to requests to this provider. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Models offered by this endpoint (at least one). */
  readonly models: readonly OpenAICompatibleModelSpec[];
}

/** Declarative OpenAI-compatible provider descriptor materialized by the runtime without requiring `@earendil-works/pi-ai`. */
export interface OpenAICompatibleProvider extends OpenAICompatibleProviderOptions {
  readonly kind: "fastagent.openai-compatible-provider";
}

export type ProviderEntry = Provider | OpenAICompatibleProvider;

export function isOpenAICompatibleProvider(value: unknown): value is OpenAICompatibleProvider {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { kind?: unknown }).kind === "fastagent.openai-compatible-provider"
  );
}

/**
 * Declare an OpenAI-compatible model provider (vLLM, LiteLLM, self-hosted gateway) for `fastagent.config.ts`
 * without importing internal `@earendil-works/pi-ai` APIs directly.
 * @public
 */
export function defineOpenAICompatibleProvider(options: OpenAICompatibleProviderOptions): OpenAICompatibleProvider {
  if (typeof options.id !== "string" || options.id.trim() === "") {
    throw new Error("defineOpenAICompatibleProvider: id must be a non-empty string");
  }
  if (typeof options.baseUrl !== "string" || options.baseUrl.trim() === "") {
    throw new Error(`defineOpenAICompatibleProvider(${options.id}): baseUrl must be a non-empty string`);
  }
  if (!Array.isArray(options.models) || options.models.length === 0) {
    throw new Error(`defineOpenAICompatibleProvider(${options.id}): models must contain at least one model`);
  }
  if (options.apiKey !== undefined && (typeof options.apiKey !== "string" || options.apiKey.trim() === "")) {
    throw new Error(`defineOpenAICompatibleProvider(${options.id}): apiKey must be a non-empty string when provided`);
  }
  for (const model of options.models) {
    if (typeof model?.id !== "string" || model.id.trim() === "") {
      throw new Error(`defineOpenAICompatibleProvider(${options.id}): every model must have a non-empty id`);
    }
  }
  return Object.freeze({
    kind: "fastagent.openai-compatible-provider" as const,
    id: options.id.trim(),
    ...(options.name !== undefined ? { name: options.name } : {}),
    baseUrl: options.baseUrl.trim(),
    ...(options.apiKey !== undefined ? { apiKey: options.apiKey.trim() } : {}),
    ...(options.headers !== undefined ? { headers: Object.freeze({ ...options.headers }) } : {}),
    models: Object.freeze(options.models.map((m) => Object.freeze({ ...m, id: m.id.trim() }))),
  });
}

/** What `fastagent.config.ts` default-exports: the agent's own settings, the same for every place it runs. */
export interface AgentConfig {
  /** `"provider/modelId"`: what a session that names none answers with; `--model` or `FASTAGENT_MODEL` may override it. */
  model?: string;
  thinkingLevel?: ModelThinkingLevel;
  /** Runtime harness. Default `"pi-durable"`; pass `"dsh"` or another `@fastagent-sh/harness-<name>` plugin name. */
  harness?: HarnessName;
  /**
   * Unified sandbox setting across `pi-durable` and `dsh`.
   * Default `"off"`; accepts `"workspace"`, `"read-only"`, `"e2b"`, `"vercel:read-only"`, a `{ provider, mode, options }` object, or a `SandboxProvider` instance.
   */
  sandbox?: SandboxSetting;
  /** Built-in coding tools (`read`, `write`, `edit`, `bash`). Default `true`; pass `false` or a subset to restrict. */
  codingTools?: CodingToolsConfig;
  /** Opt-in QuickJS-WASM `codemode` tool aggregation for batching/filtering read-only tool calls (`false` by default). */
  codemode?: CodemodeSetting;
  /** Maximum model steps (tool rounds) per message turn before stopping `incomplete`. Positive integer; unset means unlimited. */
  maxSteps?: number;
  /** Example first messages a client may offer as drafts, up to six: `info().starters`. */
  starters?: readonly string[];
  /** Model providers beyond pi-ai's built-ins (`defineOpenAICompatibleProvider(...)` or a pi-ai `Provider`); a built-in's id replaces it. */
  providers?: readonly (ProviderEntry | Needs<ProviderEntry>)[];
  mcpServers?: Record<string, McpServerInput>;
}

/** @public */
export function defineAgent(config: AgentConfig): AgentConfig {
  return config;
}
