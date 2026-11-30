/**
 * Sandbox policy validation and canonical path confinement re-exports for `@fastagent-sh/harness-dsh`.
 * Delegates runtime confinement and remote execution to `@fastagent-sh/fastagent/harness`'s `SandboxProvider`.
 */
import { isAbsolute } from "node:path";
import { resolveConfinedPath } from "@fastagent-sh/fastagent/harness";
import type { DshSandboxMode, DshSandboxPolicy } from "./types.ts";

export { resolveConfinedPath };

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
