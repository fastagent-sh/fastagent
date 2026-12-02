/**
 * Built-in sandboxed coding tools (`read`, `write`, `edit`, `bash`) for `@fastagent-sh/harness-dsh`.
 * Delegates directly to the shared `@fastagent-sh/fastagent/harness` implementation so `dsh`, `codemode`,
 * and third-party harnesses share one canonical `SandboxSession` tool layer.
 */
import {
  buildSandboxCodingTools,
  resolveEnabledCodingTools as resolveSharedCodingTools,
  type PortableTool,
  type SandboxCodingToolsContext,
} from "@fastagent-sh/fastagent/harness";
import type { DshCodingToolName } from "./types.ts";

export type CodingToolsContext = SandboxCodingToolsContext;

export function resolveEnabledCodingTools(
  config: boolean | readonly DshCodingToolName[] | undefined,
): readonly DshCodingToolName[] {
  return resolveSharedCodingTools(config);
}

export function buildCodingTools(enabled: readonly DshCodingToolName[], ctx: CodingToolsContext): PortableTool[] {
  return buildSandboxCodingTools(enabled, ctx);
}
