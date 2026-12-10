import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { agUiHandler } from "@fastagent-sh/client/ag-ui";
import { uiMessageStreamHandler } from "@fastagent-sh/client/ui-stream";
import {
  AgentError,
  baseEnv,
  openAgent,
  openPostgresDatabase,
  type AgentDefinition,
  type InterruptResolution,
  type LocalAgent,
  type SessionEvent,
  type SharedPostgresDatabase,
} from "@fastagent-sh/fastagent";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";

const here = dirname(fileURLToPath(import.meta.url));
const indexHtml = readFileSync(join(here, "public/index.html"), "utf8");

const definitionPath = resolve(process.env.AGENT_DIST ?? "./agent/dist/index.js");
const definition = ((await import(definitionPath)) as { default: AgentDefinition }).default;

// Optional shared PostgreSQL pool across all tenant instances (falls back to per-tenant SQLite if unset).
const sharedDb: SharedPostgresDatabase | undefined = process.env.FASTAGENT_DATABASE_URL
  ? openPostgresDatabase({ url: process.env.FASTAGENT_DATABASE_URL }, { max: 20 })
  : undefined;

// Optional local dev OAuth credentials file created by `fastagent login openai-codex --method account -g`.
const authFile = process.env.FASTAGENT_AUTH_FILE
  ? resolve(process.env.FASTAGENT_AUTH_FILE.replace(/^~(?=\/|$)/, homedir()))
  : undefined;
if (authFile && !existsSync(authFile)) {
  throw new Error(
    `FASTAGENT_AUTH_FILE not found at ${authFile}. Sign in first with: npx fastagent login openai-codex --method account -g`,
  );
}

const TENANT_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const TENANT_IDLE_MS = Number(process.env.TENANT_IDLE_MS ?? 5 * 60_000);
const MAX_CACHED_TENANTS = Number(process.env.MAX_CACHED_TENANTS ?? 200);

interface TenantEntry {
  readonly pending: Promise<LocalAgent>;
  agent?: LocalAgent;
  lastUsedAt: number;
  activeStreams: number;
}

const tenants = new Map<string, TenantEntry>();
// Track evicted closes only so SIGTERM awaits them before closing `sharedDb`; `openAgent()` handles reopen handoffs.
const draining = new Set<Promise<void>>();

function closeTenant(agent: LocalAgent): void {
  const done = agent
    .close()
    .catch(() => undefined)
    .finally(() => draining.delete(done));
  draining.add(done);
}

function isTenantIdle(entry: TenantEntry): boolean {
  return entry.agent !== undefined && entry.agent.ready() && entry.activeStreams === 0 && !entry.agent.busy();
}

function evictOverflowTenants(): void {
  if (tenants.size <= MAX_CACHED_TENANTS) return;
  const victims = [...tenants.entries()]
    .filter(([, entry]) => isTenantIdle(entry))
    .toSorted(([, a], [, b]) => a.lastUsedAt - b.lastUsedAt);
  for (const [id, entry] of victims) {
    if (tenants.size <= MAX_CACHED_TENANTS) break;
    tenants.delete(id);
    if (entry.agent !== undefined) closeTenant(entry.agent);
  }
}

const reaper = setInterval(() => {
  const cutoff = Date.now() - TENANT_IDLE_MS;
  for (const [id, entry] of [...tenants.entries()]) {
    if (entry.lastUsedAt > cutoff || !isTenantIdle(entry)) continue;
    tenants.delete(id);
    if (entry.agent !== undefined) closeTenant(entry.agent);
  }
}, Math.min(60_000, Math.max(5_000, Math.floor(TENANT_IDLE_MS / 2))));
reaper.unref();

function getTenantEntry(tenantId: string): TenantEntry {
  if (!TENANT_PATTERN.test(tenantId)) {
    throw new Error(`Invalid tenant id "${tenantId}"`);
  }
  const existing = tenants.get(tenantId);
  if (existing !== undefined && (existing.agent === undefined || existing.agent.ready())) {
    existing.lastUsedAt = Date.now();
    return existing;
  }
  tenants.delete(tenantId);

  // `openAgent()` automatically waits for any in-flight `close()` or cooperative handoff on this tenant's storage.
  const tenantRoot = resolve(process.env.TENANTS_ROOT ?? "./.tenants", tenantId);
  if (authFile) {
    const stateDir = join(tenantRoot, ".state");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const targetAuth = join(stateDir, "auth.json");
    const shouldSeed =
      !existsSync(targetAuth) || statSync(authFile).mtimeMs > statSync(targetAuth).mtimeMs;
    if (shouldSeed) {
      const tmpAuth = join(stateDir, `.auth.${randomUUID()}.tmp`);
      try {
        writeFileSync(tmpAuth, readFileSync(authFile), { mode: 0o600 });
        renameSync(tmpAuth, targetAuth);
      } catch (error) {
        try {
          unlinkSync(tmpAuth);
        } catch {
          // ignore cleanup errors
        }
        throw error;
      }
    }
  }
  const pending = openAgent(definition, {
    root: tenantRoot,
    name: `tenant-${tenantId}`,
    ...(sharedDb ? { database: sharedDb } : {}),
    secrets: {
      TENANT_ID: tenantId,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
      APP_API_BASE: process.env.APP_API_BASE,
      APP_API_TOKEN: process.env.APP_API_TOKEN,
    },
    env: baseEnv(process.env),
    ...(process.env.FASTAGENT_MODEL ? { model: process.env.FASTAGENT_MODEL } : {}),
    verifyApproval: ({ responder, policy }) => {
      if (policy?.requiredRole === "workspace-admin" && responder !== "role:workspace-admin") {
        return { ok: false, reason: "Workspace admin role required to approve billing changes", mode: "reject" };
      }
      return { ok: true };
    },
  })
    .then((agent) => {
      if (tenants.get(tenantId)?.pending === pending) {
        if (agent.ready()) {
          entry.agent = agent;
        } else {
          tenants.delete(tenantId);
        }
      }
      void agent.closed?.then(() => {
        if (tenants.get(tenantId)?.pending === pending) tenants.delete(tenantId);
      });
      return agent;
    })
    .catch((error) => {
      if (tenants.get(tenantId)?.pending === pending) tenants.delete(tenantId);
      throw error;
    });
  const entry: TenantEntry = { pending, lastUsedAt: Date.now(), activeStreams: 0 };
  tenants.set(tenantId, entry);
  evictOverflowTenants();
  return entry;
}

function getTenantAgent(tenantId: string): Promise<LocalAgent> {
  return getTenantEntry(tenantId).pending;
}

const app = new Hono();

// Replace with your real auth middleware (JWT, HttpOnly session cookie, etc.).
function tenantFromHeader(header: string | undefined): string | undefined {
  const id = header?.trim().toLowerCase();
  return id && TENANT_PATTERN.test(id) ? id : undefined;
}

// Serve the zero-build interactive chat & HITL approval UI
app.get("/", (c) => c.html(indexHtml));

app.get("/api/meta", (c) =>
  c.json({
    storage: sharedDb ? "postgres" : "sqlite",
    model: process.env.FASTAGENT_MODEL ?? null,
    activeTenants: tenants.size,
  }),
);

// List recent durable sessions owned by the authenticated tenant
app.get("/api/sessions", async (c) => {
  const tenantId = tenantFromHeader(c.req.header("x-tenant-id"));
  if (!tenantId) return c.json({ error: "missing or invalid x-tenant-id header" }, 401);
  const agent = await getTenantAgent(tenantId);
  const page = await agent.sessions.list({ limit: 25 });
  return c.json(page);
});

// Create a session owned by the authenticated tenant
app.post("/api/sessions", async (c) => {
  const tenantId = tenantFromHeader(c.req.header("x-tenant-id"));
  if (!tenantId) return c.json({ error: "missing or invalid x-tenant-id header" }, 401);
  const agent = await getTenantAgent(tenantId);
  const session = await agent.sessions.create();
  return c.json(session, 201);
});

// Fetch durable session state, pending interrupts, and transcript entries (used on initial load / page reload)
app.get("/api/sessions/:sessionId", async (c) => {
  const tenantId = tenantFromHeader(c.req.header("x-tenant-id"));
  if (!tenantId) return c.json({ error: "missing or invalid x-tenant-id header" }, 401);
  const agent = await getTenantAgent(tenantId);
  const sessionId = c.req.param("sessionId");
  try {
    const [session, entries] = await Promise.all([
      agent.sessions.get(sessionId),
      agent.sessions.entries(sessionId, { limit: 100 }),
    ]);
    return c.json({ session, entries: entries.data });
  } catch (error) {
    if (error instanceof AgentError) {
      return c.json({ error: { code: error.code, message: error.message } }, error.code === "not_found" ? 404 : 409);
    }
    throw error;
  }
});

// Send a message into a tenant session (returns immediately once persisted, or waits if requested)
app.post("/api/sessions/:sessionId/messages", async (c) => {
  const tenantId = tenantFromHeader(c.req.header("x-tenant-id"));
  if (!tenantId) return c.json({ error: "missing or invalid x-tenant-id header" }, 401);
  const agent = await getTenantAgent(tenantId);
  const { content, idempotencyKey, wait } = await c.req.json<{
    content: string;
    idempotencyKey?: string;
    wait?: number;
  }>();
  try {
    const message = await agent.messages.send(
      { sessionId: c.req.param("sessionId"), content, ...(idempotencyKey ? { idempotencyKey } : {}) },
      wait === undefined ? undefined : { wait },
    );
    return c.json(message);
  } catch (error) {
    if (error instanceof AgentError) {
      return c.json({ error: { code: error.code, message: error.message } }, error.code === "not_found" ? 404 : 409);
    }
    throw error;
  }
});

// Resumable SSE stream: clients pass `?after=<lastEntryId>` (or `Last-Event-ID`) after page refresh or network drop.
// Note: `?tenant=` fallback exists only so browser `EventSource` can connect in this local demo without cookies.
app.get("/api/sessions/:sessionId/events", async (c) => {
  const tenantId = tenantFromHeader(c.req.header("x-tenant-id") ?? c.req.query("tenant"));
  if (!tenantId) return c.json({ error: "missing or invalid x-tenant-id header" }, 401);
  const entry = getTenantEntry(tenantId);
  entry.activeStreams += 1;
  let streamAttached = false;
  try {
    const agent = await entry.pending;
    const after = c.req.query("after") ?? c.req.header("last-event-id") ?? undefined;
    const controller = new AbortController();
    const signal = AbortSignal.any([c.req.raw.signal, controller.signal]);
    const iterator = agent.sessions
      .events(c.req.param("sessionId"), { ...(after ? { after } : {}), signal })
      [Symbol.asyncIterator]();

    let first: IteratorResult<SessionEvent>;
    try {
      first = await iterator.next();
    } catch (error) {
      controller.abort();
      if (error instanceof AgentError) {
        return c.json({ error: { code: error.code, message: error.message } }, error.code === "not_found" ? 404 : 409);
      }
      throw error;
    }

    streamAttached = true;
    return streamSSE(c, async (stream) => {
      stream.onAbort(() => controller.abort());
      try {
        for (let next = first; !next.done; next = await iterator.next()) {
          entry.lastUsedAt = Date.now();
          const event = next.value;
          await stream.writeSSE({
            event: event.type,
            data: JSON.stringify(event),
            ...(event.type === "entry" ? { id: event.entry.id } : {}),
          });
        }
      } finally {
        controller.abort();
        entry.activeStreams -= 1;
        entry.lastUsedAt = Date.now();
      }
    });
  } finally {
    if (!streamAttached) entry.activeStreams -= 1;
  }
});

// Resolve a parked approval/input interrupt using server-authenticated caller role (`verifyApproval`)
app.post("/api/sessions/:sessionId/interrupts/:interruptId", async (c) => {
  const tenantId = tenantFromHeader(c.req.header("x-tenant-id"));
  if (!tenantId) return c.json({ error: "missing or invalid x-tenant-id header" }, 401);
  const role = c.req.header("x-user-role")?.trim().toLowerCase();
  const agent = await getTenantAgent(tenantId);
  const { resolution, idempotencyKey, wait } = await c.req.json<{
    resolution: InterruptResolution;
    idempotencyKey?: string;
    wait?: number;
  }>();
  try {
    const message = await agent.messages.resolve(
      {
        sessionId: c.req.param("sessionId"),
        interruptId: c.req.param("interruptId"),
        resolution,
        ...(role ? { responder: `role:${role}` } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
      },
      wait === undefined ? undefined : { wait },
    );
    return c.json(message);
  } catch (error) {
    if (error instanceof AgentError) {
      const status =
        error.code === "not_found"
          ? 404
          : error.code === "unauthorized"
            ? 403
            : error.code === "invalid_request"
              ? 400
              : 409;
      return c.json({ error: { code: error.code, message: error.message } }, status);
    }
    throw error;
  }
});

async function withTrackedTenantStream(
  entry: TenantEntry,
  run: (agent: LocalAgent) => Promise<Response>,
): Promise<Response> {
  entry.activeStreams += 1;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    entry.activeStreams -= 1;
    entry.lastUsedAt = Date.now();
  };
  let trackedBody = false;
  try {
    const agent = await entry.pending;
    const res = await run(agent);
    if (!res.body) return res;
    trackedBody = true;
    const reader = res.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const chunk = await reader.read();
          entry.lastUsedAt = Date.now();
          if (chunk.done) {
            release();
            controller.close();
            return;
          }
          controller.enqueue(chunk.value);
        } catch (err) {
          release();
          controller.error(err);
        }
      },
      async cancel(reason) {
        release();
        await reader.cancel(reason);
      },
    });
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  } finally {
    if (!trackedBody) release();
  }
}

// Stateless @ai-sdk/react `useChat()` endpoint scoped to the authenticated tenant
app.post("/api/chat", async (c) => {
  const tenantId = tenantFromHeader(c.req.header("x-tenant-id"));
  if (!tenantId) return c.json({ error: "missing or invalid x-tenant-id header" }, 401);
  return withTrackedTenantStream(getTenantEntry(tenantId), (agent) =>
    uiMessageStreamHandler(agent, {
      resolveTarget: () => ({ conversation: `copilot:${tenantId}:default` }),
    })(c.req.raw),
  );
});

// Stateless AG-UI 1.0 SSE endpoint (including durable HITL approval interrupts & resume)
app.post("/api/ag-ui", async (c) => {
  const tenantId = tenantFromHeader(c.req.header("x-tenant-id"));
  if (!tenantId) return c.json({ error: "missing or invalid x-tenant-id header" }, 401);
  return withTrackedTenantStream(getTenantEntry(tenantId), (agent) =>
    agUiHandler(agent, {
      resolveTarget: (_req, input) => ({ conversation: `copilot:${tenantId}:${input.threadId}` }),
    })(c.req.raw),
  );
});

const port = Number(process.env.PORT ?? 3000);
const server = serve({ fetch: app.fetch, port }, () => {
  console.log(`Multi-tenant SaaS copilot UI + API listening on http://127.0.0.1:${port}`);
  console.log(`Storage: ${sharedDb ? "shared PostgreSQL pool" : "per-tenant local SQLite"}`);
  console.log(`Model: ${process.env.FASTAGENT_MODEL ?? "(unset — set FASTAGENT_MODEL=provider/modelId)"}`);
  if (authFile) console.log(`Auth file: ${authFile}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    clearInterval(reaper);
    server.close();
    const opened = await Promise.all([...tenants.values()].map((entry) => entry.pending.catch(() => undefined)));
    await Promise.all([
      ...opened.map((a) => a?.close().catch(() => undefined)),
      ...draining,
    ]);
    await sharedDb?.close();
    process.exit(0);
  });
}
