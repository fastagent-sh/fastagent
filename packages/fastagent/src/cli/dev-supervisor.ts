/**
 * The `fastagent dev` process supervisor: re-spawn the CLI as a worker (`FASTAGENT_DEV_WORKER=1`) and restart it on
 * debounced edits to the agent's CODE inputs.
 */
import { spawn } from "node:child_process";
import { relative, resolve, sep } from "node:path";
import { watch as watchTree } from "chokidar";
import { definedValues } from "../declared-secrets.ts";
import { AGENT_CONFIG_FILE, MCP_CONFIG_FILES, isUnderDir } from "../paths.ts";
import { dotEnvPath, loadEnvValues } from "../value-file.ts";
import { log } from "../log.ts";
import { readProcessEnv } from "../process-env.ts";

/** The agent's code (`src/tools/`), loaded ONCE per worker: a restart is its only re-read. */
const CODE_DIR = "src";

const WATCHED_HINT = `${CODE_DIR}/, package.json, fastagent.config.ts, .mcp.json, .env`;

/** chokidar `ignored` matcher for the narrow watch scope (true = ignore), rooted at the AGENT DIR. */
function devWatchIgnored(root: string, envFile: string): (path: string) => boolean {
  // The `.env` is allow-listed by its RESOLVED path so `--env-file` works anywhere under the agent dir.
  const envRel = relative(root, envFile).split(sep);
  return (path: string): boolean => {
    if (path === root) return false; // the root itself must not be pruned
    const rel = relative(root, path);
    // Code and MCP inputs at the agent dir root: config, MCP declarations, package.json, and `src/`.
    if (rel === AGENT_CONFIG_FILE) return false;
    if ((MCP_CONFIG_FILES as readonly string[]).includes(rel)) return false;
    if (rel === "package.json") return false;
    const segments = rel.split(sep);
    if (segments[0] === CODE_DIR) return false;
    // Watch `.env` so edits trigger in-place secret reload (`reload-env` IPC -> `updateSecrets()`).
    if (segments.length <= envRel.length && segments.every((seg, i) => seg === envRel[i])) return false;
    return true;
  };
}

/** How long a dev worker waits for its running turns before it restarts anyway. */
const DEV_RESTART_WAIT_MS = 10 * 60_000;

/**
 * In the dev worker: on the supervisor's `restart`, wait until no turn runs (`busy`, which the worker's opened
 * instance supplies), then `stop`. Bounded by `limitMs`, after which it stops anyway and says it cut work off: a chat
 * that keeps the worker busy must not hold an edit back forever. A second `restart` while waiting is the same restart.
 */
/**
 * Resolve fresh secret values from `envFile` layered under `shellEnv` (shell variables win over `.env`, matching
 * Node's `--env-file` precedence, while edits or removals in `.env` take effect immediately).
 */
export function resolveDevEnvSecrets(
  shellEnv: Readonly<Record<string, string | undefined>>,
  envFile: string | undefined,
): Record<string, string> {
  const fromFile = envFile === undefined ? {} : Object.fromEntries(loadEnvValues(envFile));
  return { ...fromFile, ...definedValues(shellEnv) };
}

export function listenForRestart(
  stop: () => void,
  options: { busy?: () => number; limitMs?: number; pollMs?: number } = {},
): (message: unknown) => void {
  const { busy = () => 0, limitMs = DEV_RESTART_WAIT_MS, pollMs = 100 } = options;
  let restarting = false;
  return (message) => {
    if ((message as { type?: unknown } | null)?.type !== "restart" || restarting) return;
    restarting = true;
    void (async () => {
      // `busy` counts pieces of work, not turns, so no number.
      if (busy() > 0) log.info("[fastagent] restarting once the turns running now finish");
      const deadline = Date.now() + limitMs;
      while (busy() > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, pollMs));
      if (busy() > 0) {
        log.warn(`[fastagent] restarting with work still running after ${limitMs / 60_000} minutes: it is cut off`);
      }
      stop();
    })();
  };
}

/** Spawn the dev worker and restart it on agent-dir edits; supervise its lifecycle until the process exits. */
export async function runDevSupervisor(
  agentDir: string,
  workerEnv: Readonly<Record<string, string>> = {},
  ambientEnv: Readonly<Record<string, string | undefined>> = readProcessEnv(),
): Promise<void> {
  // The agent directory arrives RESOLVED from the command (which already routed its refusal through failStartup).
  const envFilePath = resolve(dotEnvPath(agentDir));
  let worker: ReturnType<typeof spawn> | undefined;
  let reloadPending = false;
  let everServed = false; // has any worker successfully bound (sent `ready`) yet?
  let hasChanges = false;
  let pendingEnvOnly = true;
  let timer: NodeJS.Timeout | undefined;

  const spawnWorker = (): void => {
    // ipc fd so the worker can signal readiness once it binds; stdio otherwise inherited.
    // biome-ignore lint/style/noNonNullAssertion: argv[1] is always the script path under a node entry
    const w = spawn(process.execPath, [process.argv[1]!, ...process.argv.slice(2)], {
      stdio: ["inherit", "inherit", "inherit", "ipc"],
      env: { ...ambientEnv, ...workerEnv, FASTAGENT_DEV_WORKER: "1" },
    });
    worker = w;
    w.on("message", (m: { type?: string }) => {
      if (m?.type === "ready") everServed = true;
    });
    w.on("exit", (code, signal) => {
      if (worker !== w) return; // already superseded
      worker = undefined;
      if (reloadPending) {
        reloadPending = false;
        spawnWorker(); // restart requested: the old worker has exited, so the port is free
      } else if (!everServed) {
        // Failed BEFORE ever serving — a non-editable startup failure (bad flag, EADDRINUSE, broken initial
        // definition) that saving cannot fix.
        process.exit(code ?? 1);
      } else {
        // A worker that HAD been serving stopped (broken edit or crash). Fixable; wait for the next save.
        log.warn(`[fastagent] dev stopped (worker exited: ${signal ?? code}) — save a change to retry`);
      }
    });
  };

  const triggerReload = (): void => {
    if (!hasChanges) return;
    const envOnly = pendingEnvOnly;
    hasChanges = false;
    pendingEnvOnly = true;
    if (envOnly && worker?.connected && everServed && !reloadPending) {
      worker.send({ type: "reload-env" });
      return;
    }
    log.info(`[fastagent] change detected — restarting…`);
    if (worker) {
      reloadPending = true;
      // The worker stops once its running turns finish (listenForRestart); the exit handler respawns it then. A turn
      // that wrote the very file that changed is not cut off by its own edit. A worker whose IPC channel is
      // already closed is exiting: its exit handler respawns it, and `send` would throw ERR_IPC_CHANNEL_CLOSED.
      if (worker.connected) worker.send({ type: "restart" });
    } else {
      spawnWorker(); // worker was down (broken edit) — retry now
    }
  };

  // chokidar gives reliable cross-platform recursion + structural ignore that native fs.watch cannot.
  const watcher = watchTree(agentDir, {
    ignoreInitial: true, // the startup scan is not a change
    ignored: devWatchIgnored(agentDir, envFilePath),
  });
  watcher.on("all", (_event, changedPath) => {
    hasChanges = true;
    if (resolve(changedPath) !== envFilePath) {
      pendingEnvOnly = false;
    }
    clearTimeout(timer);
    timer = setTimeout(triggerReload, 200);
  });
  watcher.on("error", (error) =>
    log.warn(`[fastagent] file watching error (${(error as Error).message}); some edits may need a manual restart`),
  );
  log.info(
    `[fastagent] watching ${WATCHED_HINT} — code edits restart the dev worker (--no-watch to disable); SYSTEM.md, AGENTS.md, skills/, prompts/ and .env go live without a restart`,
  );
  // --env-file can move the `.env` OUT of the agent dir entirely.
  if (!isUnderDir(dotEnvPath(agentDir), agentDir)) {
    log.warn(
      `[fastagent] .env lives outside the agent dir (--env-file → ${dotEnvPath(agentDir)}) — it is NOT watched; restart dev after editing it`,
    );
  }

  const shutdown = (): never => {
    worker?.kill("SIGTERM");
    void watcher.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  spawnWorker();
}
