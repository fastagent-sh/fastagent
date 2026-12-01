// Namespace import (not `import { install }`): Bun intercepts `undici` with a native shim that omits `install`,
// and a static named import of a missing export fails at link time.
import * as undici from "undici";
import { readOptionalEnv, readProcessEnv, setProcessEnvVar } from "./process-env.ts";
import { isBunRuntime } from "./runtime.ts";

/**
 * What is ALWAYS exempt from the proxy. `EnvHttpProxyAgent` proxies EVERYTHING while NO_PROXY is empty — loopback
 * included ("Always proxy if NO_PROXY is not set or empty") — so installing a proxy would otherwise send this process's
 * own local traffic through it: a Docker health probe on 127.0.0.1, a control-plane call to a local serve, an `ssh -L`
 * forward given to a control-plane client's `url`. None of those are what a proxy variable is asking for.
 *
 * APPENDED to a declared NO_PROXY rather than used as its default, because `NO_PROXY=.corp.com` is the normal shape of
 * a corporate environment and it is not a statement about 127.0.0.1: replacing would hand exactly the users who have a
 * proxy back the failure this exists to remove, as a probe timeout rather than an error.
 */
const LOOPBACK = "localhost,127.0.0.1,::1";

/**
 * The exemption list the dispatcher is built with: whatever the environment declares, plus {@link LOOPBACK}.
 *
 * Its own function because installing happens ONCE per process, so these branches are unreachable through
 * {@link installProxyFetch} — and the wildcard one is the kind that is silently wrong until someone reads it.
 */
function noProxyList(env: Readonly<Record<string, string | undefined>> = readProcessEnv()): string {
  // Mirroring undici's own precedence (lowercase first) so our value cannot disagree with the one it would read.
  // `||`, not `??`: a `NO_PROXY=` line in a .env is an empty string, and undici treats it as "proxy everything".
  const declared = (env.no_proxy || env.NO_PROXY)?.trim();
  if (!declared) return LOOPBACK;
  // `*` is undici's "never proxy anything", matched EXACTLY (`#noProxyValue === '*'`). Appending would demote it to a
  // hostname that matches nothing — turning "disable the proxy" into "proxy everything but loopback".
  return declared === "*" ? declared : `${declared},${LOOPBACK}`;
}

/** The install is process-global and once is enough; a second call would only leak the first dispatcher (nothing
 *  closes it) and re-read the same environment. */
let installed = false;
let installedDispatcher: undici.Dispatcher | undefined;
let previousDispatcher: undici.Dispatcher | undefined;

const CLOSE_GRACE_MS = 200;

/** Whoever owned `fetch` before this module loaded. A caller that replaced it since (a test's mock, an embedder's
 *  instrumentation) meant it, so the swap below leaves it alone — the dispatcher still routes everything that runs
 *  on undici's global. */
const originalFetch = globalThis.fetch;

/**
 * Point this process's fetch at the proxy the environment declares, with loopback exempt by default.
 *
 * Two jobs in one:
 * - Under Node: Node's fetch does not honor HTTP(S)_PROXY at all, and Node 26's bundled fetch skips gzip decompression
 *   when it dispatches through npm undici (empty `stopReason:"stop"`), so fetch and the dispatcher must come from the
 *   SAME undici.
 * - Under Bun: native fetch honors HTTP(S)_PROXY dynamically (and Bun's `undici` shim omits `install`), but it still
 *   routes loopback through HTTP_PROXY unless NO_PROXY exempts it, so we ensure loopback is listed in NO_PROXY.
 *
 * Call it through `enterAgentEnv` (env.ts) rather than directly: the proxy may be declared in the agent's own `.env`,
 * so it has to be read first. The only direct callers are the ones with no agent directory to read.
 */
export function installProxyFetch(): void {
  if (installed) return;
  const noProxy = noProxyList();
  if (isBunRuntime()) {
    setProcessEnvVar("NO_PROXY", noProxy);
    if (readOptionalEnv("no_proxy") !== undefined) setProcessEnvVar("no_proxy", noProxy);
    installed = true;
    return;
  }
  const previous = undici.getGlobalDispatcher();
  const dispatcher = new undici.EnvHttpProxyAgent({ noProxy });
  undici.setGlobalDispatcher(dispatcher);
  // Skipping `install` leaves the caller's fetch in place, and with it Node 26's missing gzip decompression above.
  if (globalThis.fetch === originalFetch) undici.install();
  previousDispatcher = previous;
  installedDispatcher = dispatcher;
  installed = true; // last: a throw above must leave the latch open, or the process runs un-proxied forever
}

/**
 * Close the process-global proxy dispatcher installed by {@link installProxyFetch} so idle keep-alive sockets do not
 * hold the event loop open after one-shot CLI commands complete. Safe and idempotent when never installed or on Bun.
 */
export async function closeProxyFetch(): Promise<void> {
  const dispatcher = installedDispatcher;
  const previous = previousDispatcher;
  installedDispatcher = undefined;
  previousDispatcher = undefined;
  installed = false;
  if (previous !== undefined) {
    undici.setGlobalDispatcher(previous);
  }
  if (dispatcher === undefined) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      dispatcher.close().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          void dispatcher.destroy().catch(() => undefined);
          resolve();
        }, CLOSE_GRACE_MS);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
