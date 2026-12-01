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
export type SandboxProviderName = "e2b" | "vercel" | "modal" | "opensandbox" | "cloudflare" | (string & {});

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
  /** Maximum model steps (tool rounds) per message turn before stopping `incomplete`. Positive integer; unset means unlimited. */
  maxSteps?: number;
  /** Example first messages a client may offer as drafts, up to six: `info().starters`. */
  starters?: readonly string[];
  /** Model providers beyond pi-ai's built-ins (a self-hosted endpoint, a gateway); a built-in's id replaces it. */
  providers?: readonly (Provider | Needs<Provider>)[];
  mcpServers?: Record<string, McpServerInput>;
}

/** @public */
export function defineAgent(config: AgentConfig): AgentConfig {
  return config;
}
