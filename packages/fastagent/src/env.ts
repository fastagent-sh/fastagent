import type { SecretInput } from "./declared-secrets.ts";
import { applyProcessEnvIfUnset } from "./process-env.ts";
import { installProxyFetch } from "./proxy.ts";
import { loadEnvValues, valueFileOf } from "./value-file.ts";

/**
 * Write parsed values into `process.env`, matching Node's `--env-file` / `process.loadEnvFile` precedence on BOTH
 * axes: a real env var wins over the file, and within the file the last
 * occurrence wins (`parseEnvContent`).
 */
export function applyEnvValues(values: ReadonlyMap<string, SecretInput>): void {
  applyProcessEnvIfUnset(values);
}

/**
 * ENTER an agent directory's runtime environment: its `.env` becomes `process.env`, and this process's outbound fetch
 * follows whatever proxy that (or the ambient environment) declares.
 *
 * ONE function because the two steps are one fact in a fixed order — the proxy can be declared in the `.env`, so it
 * has to be read first, and `installProxyFetch` reads the environment at construction. A command that did only half
 * would send an authored tool or a skill download DIRECT on a machine that has no
 * direct route. Whether a given request then uses the proxy is the dispatcher's decision, not the
 * caller's — see {@link installProxyFetch} on loopback.
 */
export function enterAgentEnv(agentDir: string): void {
  loadDotEnv(agentDir);
  installProxyFetch();
}

/**
 * Load the agent's `.env` ({@link valueFileOf}) into `process.env` ({@link applyEnvValues}), treating a MISSING file as
 * normal (no .env). Commands want {@link enterAgentEnv}, which is this plus the proxy that `.env` may declare.
 */
function loadDotEnv(agentDir: string): void {
  const path = valueFileOf(agentDir);
  if (path === undefined) return;
  applyEnvValues(loadEnvValues(path)); // ONE definition of "a missing value file is normal" (loadEnvValues)
}
