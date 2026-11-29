/**
 * Translates FastAgent's sandbox posture into DSH's `LocalSandboxProvider` `SandboxPolicy`
 * and re-exports canonical `realpath` path confinement from `@fastagent-sh/fastagent/harness`.
 */
import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { SandboxPolicy as DshRuntimeSandboxPolicy, SandboxProvider } from "@deepseek-ai/dsh-sandbox";
import type { SessionId } from "@deepseek-ai/dsh-session";
import { agentError } from "@fastagent-sh/client/agent-api";
import { resolveConfinedPath, resolveReadablePath } from "@fastagent-sh/fastagent/harness";
import type { DshSandboxMode, DshSandboxPolicy } from "./types.ts";

export { resolveConfinedPath, resolveReadablePath };

function safeRealpath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

export function buildDshSandboxPolicy(options: {
  readonly workdir: string;
  readonly mode?: DshSandboxMode;
  readonly network?: boolean;
  readonly extraReadablePaths?: readonly string[];
}): DshSandboxPolicy | undefined {
  const mode = options.mode ?? "workspace";
  if (mode === "off") return undefined;
  if (!isAbsolute(options.workdir)) {
    throw new Error(`DSH sandbox workdir must be an absolute path, got ${JSON.stringify(options.workdir)}`);
  }
  const readablePaths = [options.workdir, ...(options.extraReadablePaths ?? [])];
  for (const path of readablePaths) {
    if (!isAbsolute(path)) {
      throw new Error(`DSH sandbox path must be absolute, got ${JSON.stringify(path)}`);
    }
  }
  return {
    workspace: options.workdir,
    writablePaths: mode === "workspace" ? [options.workdir] : [],
    readablePaths,
    network: options.network === true ? "allow" : "none",
  };
}

export function toRuntimeSandboxPolicy(options: {
  readonly workdir: string;
  readonly mode: DshSandboxMode;
  readonly sessionId?: SessionId;
}): DshRuntimeSandboxPolicy | undefined {
  if (options.mode === "off") return undefined;
  if (!isAbsolute(options.workdir)) {
    throw new Error(`DSH sandbox workdir must be an absolute path, got ${JSON.stringify(options.workdir)}`);
  }
  const workspaceRoot = safeRealpath(options.workdir);
  return {
    mode: options.mode === "read-only" ? "read-only" : "workspace-write",
    workspaceRoot,
    ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
  };
}

export async function verifyBashSandbox(
  provider: Pick<SandboxProvider, "confine"> | undefined,
  options: { readonly workdir: string; readonly mode: DshSandboxMode },
): Promise<void> {
  if (options.mode === "off") return;
  const runtimePolicy = toRuntimeSandboxPolicy(options);
  if (provider === undefined || runtimePolicy === undefined) {
    throw agentError("unavailable", "OS sandbox is required for bash tools, but no sandbox provider is available");
  }
  try {
    await provider.confine(["true"], runtimePolicy);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw agentError(
      "unavailable",
      `OS sandbox (${options.mode}) is unavailable for bash tools on this host: ${detail}. ` +
        `Enable a supported OS sandbox (bwrap or Landlock on Linux, sandbox-exec on macOS), remove "bash" from codingTools, or set sandbox: "off".`,
    );
  }
}
