/** `fastagent build [--no-check] [--json]`: the agent compiled into `dist/`. */
import { flushCompileCache, getCompileCacheDir } from "node:module";
import { relative, resolve } from "node:path";
import { buildProject } from "../../harnesses/build.ts";
import { resolveHarnessProvider } from "../../harnesses/harness-loader.ts";
import { preloadBuiltinCatalog } from "../../harnesses/models/models.ts";
import { log } from "../../log.ts";
import { isBunRuntime } from "../../runtime.ts";
import { agentDirOrExit, failStartup } from "../fail.ts";

export interface BuildCommandOptions {
  check: boolean;
  json: boolean;
}

/**
 * When Node's compile cache is active (e.g. during container image builds), pre-load the runtime chunks that
 * `fastagent start` lazily imports so their V8 bytecode lands in the image cache without executing user code.
 */
async function warmRuntimeCompileCache(dir: string): Promise<void> {
  if (isBunRuntime() || getCompileCacheDir() === undefined) return;
  await Promise.all([
    import("../../index.ts"),
    import("./start.ts"),
    import("@effect/platform-node/NodeHttpServer"),
    resolveHarnessProvider("pi-durable", dir),
    preloadBuiltinCatalog(),
  ]);
  flushCompileCache();
}

export async function runBuild(dirArg: string, opts: BuildCommandOptions): Promise<void> {
  const dir = agentDirOrExit(resolve(dirArg));
  const { dist, definition, warnings } = await buildProject(dir, { check: opts.check }).catch(failStartup);
  await warmRuntimeCompileCache(dir).catch(failStartup);
  for (const warning of warnings) log.warn(`[fastagent] ${warning}`);
  if (opts.json) {
    console.log(JSON.stringify({ dist, name: definition.name, version: definition.version, warnings }));
    return;
  }
  console.log(relative(process.cwd(), dist) || dist);
}
