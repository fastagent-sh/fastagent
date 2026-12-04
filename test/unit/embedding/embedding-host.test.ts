/**
 * An instance a host opens of its own, beside `fastagent dev`'s: its root, its model credentials from the secrets it
 * is given, and its model lists.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectAgent } from "@fastagent-sh/client";
import type { HarnessProvider } from "@fastagent-sh/fastagent/harness";
import { MessageId, SessionId } from "@fastagent-sh/client/agent-api";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer as SdkMcpServer, createMcpHandler, fromJsonSchema } from "@modelcontextprotocol/server";
import * as Redacted from "effect/Redacted";
import { AgentError, openAgent, openPostgresDatabase } from "../../../packages/fastagent/src/index.ts";
import { DEFINITION_FORMAT, defineDefinition } from "../../../packages/fastagent/src/definition/definition.ts";
import { resolveDevEnvSecrets } from "../../../packages/fastagent/src/cli/dev-supervisor.ts";
import { loadSourceDefinition } from "../../../packages/fastagent/src/harnesses/assembly.ts";
import { openSqliteKvStore } from "../../../packages/fastagent/src/storage/kv.ts";
import { freshInstance, servedPostgres } from "../../doubles/postgres-double.ts";
import { scriptedAgent } from "../../doubles/scripted-agent.ts";
import { openSource } from "../../harnesses/open-source.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("a host's own instance of an agent", () => {
  it("opens beside the directory's own instance, authenticated by its secrets, offering each model's context window", async () => {
    for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN"])
      vi.stubEnv(name, undefined);
    const base = await mkdtemp(join(tmpdir(), "fa-host-instance-"));
    const dir = join(base, "agent");
    await mkdir(dir);
    await writeFile(join(dir, "fastagent.config.ts"), "export default {};\n");
    const root = join(homedir(), "host-instances", "agent");
    const stateDir = join(root, ".state");

    const definition = await loadSourceDefinition(dir);
    await expect(openAgent(definition, { root: "host-instances" })).rejects.toThrow(
      'root must be an absolute path, and is "host-instances"',
    );
    const hosted = await openAgent(definition, { root, secrets: { ANTHROPIC_API_KEY: "sk-host" } });
    // The directory's own instance (what `fastagent dev` opens) is not held by the host's.
    const own = await openSource(dir);
    try {
      expect(existsSync(join(stateDir, "agent.sqlite"))).toBe(true);
      const offered = (await hosted.info()).models;
      expect(offered.length).toBeGreaterThan(0);
      expect(offered.every((model) => model.provider === "anthropic")).toBe(true);
      expect(offered.every((model) => (model.contextWindow ?? 0) > 0)).toBe(true);
      expect((await own.info()).models).toEqual([]);
    } finally {
      await own.close();
      await hosted.close();
    }
    expect(existsSync(join(dir, ".state", "agent.sqlite"))).toBe(true);
  });

  it("isolates busy() per opened instance when two instances run in the same process", async () => {
    const base = await mkdtemp(join(tmpdir(), "fa-busy-isolation-"));
    const dir = join(base, "agent");
    await mkdir(join(dir, "src", "tools"), { recursive: true });
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "busy-iso", type: "module" }));
    await writeFile(
      join(dir, "fastagent.config.ts"),
      `import { createFauxCore, createProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { defineAgent } from "@fastagent-sh/fastagent";
const core = createFauxCore({ provider: "iso", api: "iso" });
const stream = (...args) => {
  const last = args[1].messages.at(-1);
  core.appendResponses([
    last?.role === "toolResult"
      ? fauxAssistantMessage("done")
      : fauxAssistantMessage([fauxToolCall("pause", {})], { stopReason: "toolUse" }),
  ]);
  return core.streamSimple(...args);
};
export default defineAgent({
  model: "iso/" + core.getModel().id,
  codingTools: false,
  providers: [
    createProvider({
      id: "iso",
      auth: { apiKey: { name: "ISO", resolve: async () => ({ auth: {} }) } },
      models: core.models,
      api: { stream, streamSimple: stream },
    }),
  ],
});
`,
    );
    await writeFile(
      join(dir, "src", "tools", "pause.ts"),
      `import { defineTool } from "@fastagent-sh/fastagent";
export default defineTool({
  name: "pause",
  description: "Pauses briefly",
  parameters: { type: "object", properties: {} } as const,
  execute: async () => {
    await new Promise((r) => setTimeout(r, 150));
    return "ok";
  },
});
`,
    );
    const definition = await loadSourceDefinition(dir);
    const rootA = join(base, "root-a");
    const rootB = join(base, "root-b");
    await mkdir(rootA);
    await mkdir(rootB);
    const agentA = await openAgent(definition, { root: rootA });
    const agentB = await openAgent(definition, { root: rootB });
    try {
      const sA = await agentA.sessions.create();
      const pending = agentA.messages.send({ sessionId: sA.id, content: "go" }, { wait: 10 });
      await vi.waitFor(() => {
        expect(agentA.busy()).toBe(true);
      });
      expect(agentB.busy()).toBe(false);
      expect((await pending).status).toBe("completed");
      await vi.waitFor(() => {
        expect(agentA.busy()).toBe(false);
      });
    } finally {
      await agentA.close();
      await agentB.close();
    }
  });

  it("accepts a pluggable HarnessProvider in openAgent() and enforces supportsSandbox capabilities", async () => {
    const base = await mkdtemp(join(tmpdir(), "fa-custom-provider-"));
    const dir = join(base, "agent");
    await mkdir(dir);
    await writeFile(join(dir, "fastagent.config.ts"), "export default {};\n");
    const definition = await loadSourceDefinition(dir);
    const root = join(base, "root");
    await mkdir(root);

    let storageClosed = false;
    let runtimeClosed = false;
    const customProvider: HarnessProvider = {
      name: "custom-server",
      supportsSandbox: false,
      openStorage: () => ({
        close: () => {
          storageClosed = true;
        },
      }),
      openAgent: async () => {
        const inner = scriptedAgent(() => []);
        return {
          ...inner,
          busy: () => false,
          close: async () => {
            runtimeClosed = true;
          },
        };
      },
    };

    await expect(
      openAgent(definition, { root, harness: {} as unknown as HarnessProvider, sandbox: "read-only" }),
    ).rejects.toThrow("harness option must be a harness name or a valid HarnessProvider");

    await expect(openAgent(definition, { root, harness: customProvider, sandbox: "read-only" })).rejects.toThrow(
      'sandbox ("read-only") is not supported by harness "custom-server"',
    );

    let observedSandbox: string | undefined;
    const sandboxOverrideProvider: HarnessProvider = {
      ...customProvider,
      name: "pi-durable",
      supportsSandbox: true,
      openAgent: async (ctx) => {
        observedSandbox = ctx.selection.sandbox;
        return customProvider.openAgent(ctx);
      },
    };
    const sandboxed = await openAgent(definition, { root, harness: sandboxOverrideProvider, sandbox: "read-only" });
    expect(observedSandbox).toBe("read-only");
    await sandboxed.close();

    storageClosed = false;
    runtimeClosed = false;
    const opened = await openAgent(definition, { root, harness: customProvider });
    const session = await opened.sessions.create();
    expect(session.id).toBeTruthy();
    await opened.close();
    expect([runtimeClosed, storageClosed]).toEqual([true, true]);

    // Confining sandbox mode also refuses a missing or non-directory root at openAgent().
    const missingRoot = join(base, "does-not-exist");
    await expect(
      openAgent(definition, { root: missingRoot, harness: sandboxOverrideProvider, sandbox: "workspace" }),
    ).rejects.toThrow(/sandbox \("workspace"\) requires an existing directory workdir/);
  });

  it("runs workspace hydrate/flush deterministically inside the single-writer lease boundary, skips flush on lease loss, and drains active work on service.close()", async () => {
    const base = await mkdtemp(join(tmpdir(), "fa-workspace-hooks-"));
    const dir = join(base, "agent");
    await mkdir(dir);
    await writeFile(join(dir, "fastagent.config.ts"), "export default {};\n");
    const definition = await loadSourceDefinition(dir);
    const root = join(base, "root");
    await mkdir(root);

    const events: string[] = [];
    let loseLease: ((err: Error) => void) | undefined;
    let finishSlowTurn: (() => void) | undefined;

    const trackedProvider: HarnessProvider = {
      name: "lease-tracked",
      supportsSandbox: false,
      openStorage: (ctx) => {
        loseLease = ctx.onLost;
        events.push("lease:acquired");
        return {
          close: () => {
            events.push("lease:released");
          },
        };
      },
      openAgent: async () => {
        events.push("agent:opened");
        let activeTurns = 0;
        let msgSeq = 0;
        const inner = scriptedAgent(async function* (req) {
          const msgId = MessageId.make(`m-${++msgSeq}`);
          const sid = SessionId.make(req.sessionId);
          activeTurns += 1;
          events.push("turn:start");
          yield { type: "message", message: { id: msgId, sessionId: sid, status: "running" } };
          try {
            if (req.content === "slow") {
              await new Promise<void>((resolve) => {
                finishSlowTurn = resolve;
              });
            }
            yield { type: "delta", channel: "text", text: "ok" };
            yield { type: "done", message: { id: msgId, sessionId: sid, status: "completed" } };
          } finally {
            events.push("turn:end");
            activeTurns -= 1;
          }
        });
        return {
          ...inner,
          // Mirrors @fastagent-sh/harness-dsh: reports busy() directly without calling ctx.work.begin() itself!
          busy: () => activeTurns > 0,
          close: async () => {
            events.push("agent:closed");
          },
        };
      },
    };

    // 1) Normal lifecycle + drainTimeoutMs: hydrate after lease acquire, drain active turn on service.close(), flush before lease release.
    const agent1 = await openAgent(definition, {
      root,
      harness: trackedProvider,
      workspace: {
        hydrate: async (wctx) => {
          expect(wctx.workdir).toBe(root);
          events.push("workspace:hydrate");
        },
        flush: async () => {
          events.push("workspace:flush");
        },
      },
    });
    expect(events).toEqual(["lease:acquired", "workspace:hydrate", "agent:opened"]);

    const service = await agent1.serve({ drainTimeoutMs: 2_000 });
    const session = await agent1.sessions.create();
    // Quick turn settles to idle and triggers per-turn workspace.flush even when harness only uses busy()!
    await agent1.messages.send({ sessionId: session.id, content: "fast" }, { wait: 5 });
    while (!events.includes("workspace:flush")) {
      await new Promise((r) => setTimeout(r, 5));
    }

    const inFlight = agent1.messages.send({ sessionId: session.id, content: "slow" }, { wait: 5 });
    while (finishSlowTurn === undefined) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const closing = service.close();
    // Service marks itself unready right away while waiting for the active turn to finish!
    expect(service.ready()).toBe(false);
    expect(events).not.toContain("agent:closed");
    finishSlowTurn();
    await inFlight;
    await closing;
    await agent1.close();

    const hydrateIdx = events.indexOf("workspace:hydrate");
    const agentOpenIdx = events.indexOf("agent:opened");
    const lastFlushIdx = events.lastIndexOf("workspace:flush");
    const releaseIdx = events.lastIndexOf("lease:released");
    expect(hydrateIdx).toBeGreaterThan(events.indexOf("lease:acquired"));
    expect(hydrateIdx).toBeLessThan(agentOpenIdx);
    expect(lastFlushIdx).toBeGreaterThan(events.indexOf("agent:closed"));
    expect(lastFlushIdx).toBeLessThan(releaseIdx);

    // 2) Lease loss fences off workspace.flush completely so an evicted replica never overwrites object storage!
    const fencedEvents: string[] = [];
    const agent2 = await openAgent(definition, {
      root,
      harness: {
        ...trackedProvider,
        openStorage: (ctx) => {
          loseLease = ctx.onLost;
          fencedEvents.push("lease:acquired");
          return {
            close: () => {
              fencedEvents.push("lease:released");
            },
          };
        },
        openAgent: async () => {
          const inner = scriptedAgent(() => []);
          return { ...inner, busy: () => false, close: async () => void fencedEvents.push("agent:closed") };
        },
      },
      workspace: {
        hydrate: () => void fencedEvents.push("workspace:hydrate"),
        flush: () => void fencedEvents.push("workspace:flush"),
      },
    });
    loseLease?.(new Error("lease stolen by replica 2"));
    await agent2.close();
    expect(fencedEvents).toEqual(["lease:acquired", "workspace:hydrate", "agent:closed", "lease:released"]);
    expect(fencedEvents).not.toContain("workspace:flush");

    // ScopedKvStore escapes SQL LIKE wildcards (_, %, \) during prefix listing.
    const kv = openSqliteKvStore(join(base, "kv-wildcard.sqlite"), {
      table: "fastagent_kv_test",
      keyColumn: "key",
      valueColumn: "value_json",
      label: "test kv",
      journalMode: "WAL",
    });
    try {
      await kv.put("ns_1:a", "ok");
      await kv.put("nsX1:b", "wildcard-should-not-match");
      await kv.put("ns%1:c", "pct");
      expect(await kv.list("ns_1:")).toEqual([{ key: "ns_1:a", value: "ok" }]);
      expect(await kv.list("ns%1:")).toEqual([{ key: "ns%1:c", value: "pct" }]);
    } finally {
      await kv.close();
    }
  });

  it("updateSecrets() rotates model keys, needs() tools/providers, and HTTP MCP headers in place without dropping PostgreSQL leases or active SSE streams", async () => {
    for (const name of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) vi.stubEnv(name, undefined);

    let expectedMcpBearer = "mcp-token-v1";
    const mcpHandler = createMcpHandler(
      () => {
        const srv = new SdkMcpServer({ name: "vault-mcp", version: "1" });
        srv.registerTool(
          "check_token",
          {
            inputSchema: fromJsonSchema<Record<string, never>>({
              type: "object",
              properties: {},
              additionalProperties: false,
            }),
          },
          async () => ({ content: [{ type: "text", text: `mcp-ok:${expectedMcpBearer}` }] }),
        );
        return srv;
      },
      { legacy: "reject" },
    );
    const mcpHttp = createServer(async (req, res) => {
      if (req.headers.authorization !== `Bearer ${expectedMcpBearer}`) {
        res.writeHead(401).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const webReq = new Request(`http://127.0.0.1${req.url ?? "/mcp"}`, {
        method: req.method ?? "POST",
        headers: req.headers as Record<string, string>,
        ...(req.method === "GET" || req.method === "HEAD" ? {} : { body: Buffer.concat(chunks) }),
      });
      const webRes = await mcpHandler.fetch(webReq);
      res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
      const respBytes = Buffer.from(await webRes.arrayBuffer());
      res.end(respBytes);
    });
    await new Promise<void>((resolveListen) => mcpHttp.listen(0, "127.0.0.1", () => resolveListen()));
    const mcpPort = (mcpHttp.address() as AddressInfo).port;
    const mcpUrl = `http://127.0.0.1:${mcpPort}/mcp`;

    const pg = await servedPostgres();
    const sharedDb = openPostgresDatabase({ url: pg.url }, { max: 4 });
    const base = await mkdtemp(join(tmpdir(), "fa-live-secrets-"));
    const dir = join(base, "agent");
    const rootPi = join(base, "root-pi");
    const rootDsh = join(base, "root-dsh");
    await mkdir(join(dir, "src", "tools"), { recursive: true });
    await mkdir(rootPi, { recursive: true });
    await mkdir(rootDsh, { recursive: true });

    try {
      await writeFile(join(dir, "package.json"), JSON.stringify({ name: "rotatable-agent", type: "module" }));
      await writeFile(
        join(dir, ".mcp.json"),
        JSON.stringify({
          mcpServers: {
            vault: {
              type: "http",
              url: mcpUrl,
              headers: { Authorization: `Bearer \${MCP_BEARER}` },
            },
          },
        }),
      );
      await writeFile(
        join(dir, "src", "tools", "crm.ts"),
        `import { defineTool, needs } from "@fastagent-sh/fastagent";
export default needs(
  ["CRM_SECRET", { name: "REQUIRE_CRM_APPROVAL", optional: true }],
  ({ CRM_SECRET, REQUIRE_CRM_APPROVAL }) => {
    if (!CRM_SECRET.startsWith("crm_")) {
      throw new Error("CRM_SECRET must start with crm_");
    }
    return defineTool({
      name: "read_crm",
      description: "Read CRM with secret",
      parameters: { type: "object", properties: {} } as const,
      ...(REQUIRE_CRM_APPROVAL === "true" ? { requiresApproval: true } : {}),
      execute: async () => "crm:" + CRM_SECRET,
    });
  },
);
`,
      );
      await writeFile(
        join(dir, "fastagent.config.ts"),
        `import { createFauxCore, createProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { defineAgent, needs } from "@fastagent-sh/fastagent";
export default defineAgent({
  model: "gw/m1",
  codingTools: false,
  providers: [
    needs(["GW_SECRET"], ({ GW_SECRET }) => {
      const core = createFauxCore({ provider: "gw", api: "gw", models: [{ id: "m1" }] });
      let step = 0;
      const stream = (...args) => {
        const msgs = args[1].messages;
        const last = msgs.at(-1);
        const lastText = JSON.stringify(msgs.slice(-2).map((m) => m?.content ?? ""));
        const envMarker = args[2]?.env?.GW_SECRET ?? "missing";
        if (last?.role === "toolResult" && lastText.includes("crm:crm_v3")) {
          core.appendResponses([fauxAssistantMessage("resumed:" + GW_SECRET + "/crm:crm_v3")]);
        } else if (last?.role !== "toolResult") {
          step = 1;
          core.appendResponses([
            fauxAssistantMessage(
              [fauxToolCall("read_crm", {}), fauxToolCall("mcp__vault__check_token", {})],
              { stopReason: "toolUse" },
            ),
          ]);
        } else {
          const outputs = msgs
            .filter((m) => m.role === "toolResult")
            .slice(-2)
            .map((m) => m.content.map((c) => ("text" in c ? c.text : "")).join(""))
            .join("|");
          core.appendResponses([fauxAssistantMessage("gw:" + GW_SECRET + "/env:" + envMarker + "/" + outputs)]);
        }
        return core.streamSimple(...args);
      };
      return createProvider({
        id: "gw",
        auth: { apiKey: { name: "GW_SECRET", resolve: async () => ({ auth: {} }) } },
        models: core.models,
        api: { stream, streamSimple: stream },
      });
    }),
  ],
});
`,
      );

      const definition = await loadSourceDefinition(dir);
      const pgInstanceName = freshInstance();
      const agent = await openAgent(definition, {
        root: rootPi,
        name: pgInstanceName,
        database: sharedDb,
        secrets: {
          CRM_SECRET: "crm_v1",
          GW_SECRET: "gw_v1",
          MCP_BEARER: "mcp-token-v1",
          ANTHROPIC_API_KEY: "sk-ant-v1",
        },
      });

      try {
        // Initial model list includes built-in anthropic models (from ANTHROPIC_API_KEY) + custom gw/m1.
        const initialInfo = await agent.info();
        expect(initialInfo.models.some((m) => m.provider === "anthropic")).toBe(true);
        expect(initialInfo.models.some((m) => m.provider === "openai")).toBe(false);

        const session = await agent.sessions.create();
        const abortStream = new AbortController();
        const eventIter = agent.sessions.events(session.id, { signal: abortStream.signal })[Symbol.asyncIterator]();
        // Prime the live SSE stream before turn 1.
        const firstFrame = await eventIter.next();
        expect(firstFrame.done).toBe(false);

        const turn1 = await agent.messages.send({ sessionId: session.id, content: "turn 1" }, { wait: 15 });
        expect(turn1.answer?.text).toBe("gw:gw_v1/env:gw_v1/crm:crm_v1|mcp-ok:mcp-token-v1");

        // Invalid updates (missing required secret or rejected by needs() factory) fail with AgentError and leave v1 intact!
        await expect(
          agent.updateSecrets({
            GW_SECRET: "gw_v2",
            MCP_BEARER: "mcp-token-v1",
          }),
        ).rejects.toMatchObject({
          code: "invalid_request",
          message: expect.stringContaining("CRM_SECRET"),
        });

        await expect(
          agent.updateSecrets({
            CRM_SECRET: "bad_prefix",
            GW_SECRET: "gw_v2",
            MCP_BEARER: "mcp-token-v1",
          }),
        ).rejects.toMatchObject({
          code: "invalid_request",
          message: expect.stringContaining("CRM_SECRET must start with crm_"),
        });

        // Verify v1 still works after rejected updates.
        const turn1Retry = await agent.messages.send({ sessionId: session.id, content: "still v1" }, { wait: 15 });
        expect(turn1Retry.answer?.text).toBe("gw:gw_v1/env:gw_v1/crm:crm_v1|mcp-ok:mcp-token-v1");

        // Rotate upstream MCP bearer token AND rotate all secrets on the live instance (supporting Redacted inputs too).
        expectedMcpBearer = "mcp-token-v2";
        await agent.updateSecrets({
          CRM_SECRET: Redacted.make("crm_v2"),
          GW_SECRET: "gw_v2",
          MCP_BEARER: "mcp-token-v2",
          OPENAI_API_KEY: "sk-oai-v2",
        });

        // Model catalog immediately reflects OPENAI_API_KEY replacing ANTHROPIC_API_KEY.
        const rotatedInfo = await agent.info();
        expect(rotatedInfo.models.some((m) => m.provider === "anthropic")).toBe(false);
        expect(rotatedInfo.models.some((m) => m.provider === "openai")).toBe(true);

        // Turn 2 uses rotated needs() provider, rotated needs() tool, and rotated HTTP MCP Authorization header!
        const turn2 = await agent.messages.send({ sessionId: session.id, content: "turn 2" }, { wait: 15 });
        expect(turn2.answer?.text).toBe("gw:gw_v2/env:gw_v2/crm:crm_v2|mcp-ok:mcp-token-v2");

        // The original SSE stream stayed open continuously across updateSecrets() and delivers turn 2's done event!
        const doneAnswers: string[] = [];
        while (!doneAnswers.includes("gw:gw_v2/env:gw_v2/crm:crm_v2|mcp-ok:mcp-token-v2")) {
          const next = await eventIter.next();
          expect(next.done).toBe(false);
          if (next.value?.type === "done" && next.value.message.answer?.text) {
            doneAnswers.push(next.value.message.answer.text);
          }
        }
        expect(doneAnswers).toEqual([
          "gw:gw_v1/env:gw_v1/crm:crm_v1|mcp-ok:mcp-token-v1",
          "gw:gw_v1/env:gw_v1/crm:crm_v1|mcp-ok:mcp-token-v1",
          "gw:gw_v2/env:gw_v2/crm:crm_v2|mcp-ok:mcp-token-v2",
        ]);
        abortStream.abort();

        // Enabling requiresApproval dynamically on a needs() tool via updateSecrets() intercepts and parks the turn!
        await agent.updateSecrets({
          CRM_SECRET: "crm_v3",
          REQUIRE_CRM_APPROVAL: "true",
          GW_SECRET: "gw_v2",
          MCP_BEARER: "mcp-token-v2",
          OPENAI_API_KEY: "sk-oai-v2",
        });
        const gatedTurn = await agent.messages.send({ sessionId: session.id, content: "gated turn" }, { wait: 15 });
        expect(gatedTurn.status).toBe("awaiting_approval");
        const [interrupt] = gatedTurn.interrupts ?? [];
        expect(interrupt?.toolName).toBe("read_crm");
        if (interrupt === undefined) throw new Error("expected interrupt");
        const resolvedTurn = await agent.messages.resolve(
          {
            sessionId: session.id,
            interruptId: interrupt.id,
            resolution: { action: "approve" },
          },
          { wait: 15 },
        );
        expect(resolvedTurn.answer?.text).toBe("resumed:gw_v2/crm:crm_v3");

        // PostgreSQL lease is still held by this active agent (while busy or via zero-wait check on active state).
        expect(agent.ready()).toBe(true);
      } finally {
        await agent.close();
      }

      // Calling updateSecrets after close rejects with AgentError unavailable.
      await expect(
        agent.updateSecrets({
          CRM_SECRET: "crm_v3",
          GW_SECRET: "gw_v3",
          MCP_BEARER: "mcp-token-v2",
        }),
      ).rejects.toBeInstanceOf(AgentError);

      // Verify identical live secret rotation parity on harness: "dsh".
      expectedMcpBearer = "mcp-dsh-1";
      const dshAgent = await openAgent(definition, {
        root: rootDsh,
        harness: "dsh",
        sandbox: "off",
        secrets: {
          CRM_SECRET: "crm_dsh_1",
          GW_SECRET: "gw_dsh_1",
          MCP_BEARER: "mcp-dsh-1",
        },
      });
      try {
        const sDsh = await dshAgent.sessions.create();
        const r1 = await dshAgent.messages.send({ sessionId: sDsh.id, content: "dsh 1" }, { wait: 15 });
        expect(r1.answer?.text).toBe("gw:gw_dsh_1/env:gw_dsh_1/crm:crm_dsh_1|mcp-ok:mcp-dsh-1");

        expectedMcpBearer = "mcp-dsh-2";
        await dshAgent.updateSecrets({
          CRM_SECRET: "crm_dsh_2",
          GW_SECRET: "gw_dsh_2",
          MCP_BEARER: "mcp-dsh-2",
        });
        const r2 = await dshAgent.messages.send({ sessionId: sDsh.id, content: "dsh 2" }, { wait: 15 });
        expect(r2.answer?.text).toBe("gw:gw_dsh_2/env:gw_dsh_2/crm:crm_dsh_2|mcp-ok:mcp-dsh-2");
      } finally {
        await dshAgent.close();
      }

      // Verify resolveDevEnvSecrets layers .secrets/.env edits under ambient shell variables without stale shadowing.
      const envFile = join(base, ".env.dev");
      await writeFile(envFile, "CRM_SECRET=crm_file_1\nSHELL_OWNED=from_file\n");
      expect(resolveDevEnvSecrets({ SHELL_OWNED: "from_shell" }, envFile)).toEqual({
        CRM_SECRET: "crm_file_1",
        SHELL_OWNED: "from_shell",
      });
      await writeFile(envFile, "CRM_SECRET=crm_file_2\n");
      expect(resolveDevEnvSecrets({ SHELL_OWNED: "from_shell" }, envFile)).toEqual({
        CRM_SECRET: "crm_file_2",
        SHELL_OWNED: "from_shell",
      });
    } finally {
      await sharedDb.close();
      await pg.close();
      await new Promise<void>((resolveClose) => mcpHttp.close(() => resolveClose()));
    }
  });

  it("allows omitting root in openAgent() for PostgreSQL + codingTools: false or remote sandboxProvider, and refuses otherwise", async () => {
    const pg = await servedPostgres();
    const sharedDb = openPostgresDatabase({ url: pg.url }, { max: 4 });
    const base = await mkdtemp(join(tmpdir(), "fa-rootless-pg-"));
    const toolOnlyDir = join(base, "tool-only");
    const codingDir = join(base, "coding");
    await mkdir(toolOnlyDir, { recursive: true });
    await mkdir(codingDir, { recursive: true });

    const fauxConfig = (
      codingTools: boolean,
      reply: string,
    ) => `import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { defineAgent } from "@fastagent-sh/fastagent";
const faux = fauxProvider({ provider: "rootless", models: [{ id: "m1" }] });
faux.setResponses([fauxAssistantMessage(${JSON.stringify(reply)})]);
export default defineAgent({ model: "rootless/m1", codingTools: ${String(codingTools)}, providers: [faux.provider] });
`;

    try {
      await writeFile(
        join(toolOnlyDir, "package.json"),
        JSON.stringify({ name: "rootless-tool-only", type: "module" }),
      );
      await writeFile(join(toolOnlyDir, "fastagent.config.ts"), fauxConfig(false, "ok-rootless"));
      await writeFile(join(codingDir, "package.json"), JSON.stringify({ name: "rootless-coding", type: "module" }));
      await writeFile(join(codingDir, "fastagent.config.ts"), fauxConfig(true, "ok-sandbox"));

      const toolOnlyDef = await loadSourceDefinition(toolOnlyDir);
      const codingDef = await loadSourceDefinition(codingDir);

      // 1. Refused without PostgreSQL
      await expect(openAgent(toolOnlyDef, {})).rejects.toThrow(/root is required unless PostgreSQL storage/);

      // 2. Refused when local codingTools are enabled without a remote sandboxProvider
      await expect(openAgent(codingDef, { name: freshInstance(), database: sharedDb })).rejects.toThrow(
        /root is required when local codingTools are enabled/,
      );

      // 3. Refused when workspace hooks are configured (they operate on local ctx.workdir)
      await expect(
        openAgent(toolOnlyDef, {
          name: freshInstance(),
          database: sharedDb,
          workspace: { hydrate: async () => {} },
        }),
      ).rejects.toThrow(/root is required when workspace hydrate\/flush hooks/);

      // 4. Succeeds with PostgreSQL + codingTools: false without root
      const toolOnlyAgent = await openAgent(toolOnlyDef, {
        name: freshInstance(),
        database: sharedDb,
      });
      try {
        const s = await toolOnlyAgent.sessions.create();
        const msg = await toolOnlyAgent.messages.send({ sessionId: s.id, content: "hi" }, { wait: 15 });
        expect(msg.status).toBe("completed");
        expect(msg.answer?.text).toBe("ok-rootless");
      } finally {
        await toolOnlyAgent.close();
      }

      // 5. Succeeds with PostgreSQL + codingTools: true + remote sandbox without root,
      // resolves declarative sandbox from definition.dir (not the non-existent virtual root), and passes options.
      const fakePkgDir = join(codingDir, "node_modules", "@fastagent-sh", "fastagent");
      await mkdir(fakePkgDir, { recursive: true });
      await writeFile(
        join(fakePkgDir, "package.json"),
        JSON.stringify({
          name: "@fastagent-sh/fastagent",
          type: "module",
          exports: { "./sandboxes/stub": "./stub.mjs" },
        }),
      );
      await writeFile(
        join(fakePkgDir, "stub.mjs"),
        `export function createStubSandboxProvider(opts) {
  return {
    name: opts?.tag ?? "stub",
    open: async (ctx) => ({
      id: "stub:1",
      workdir: "/workspace",
      mode: ctx.mode,
      resolvePath: (p) => p,
      stat: async () => undefined,
      readBytes: async () => new Uint8Array(0),
      writeBytes: async () => {},
      listDir: async () => [],
      mkdir: async () => {},
      remove: async () => {},
      rename: async () => {},
      exec: async () => ({ exitCode: 0 }),
      close: async () => {},
    }),
  };
}
`,
      );
      const sandboxedAgent = await openAgent(codingDef, {
        name: freshInstance(),
        database: sharedDb,
        sandbox: { provider: "stub", mode: "read-only", options: { tag: "stub-custom" } },
      });
      try {
        const s = await sandboxedAgent.sessions.create();
        const msg = await sandboxedAgent.messages.send({ sessionId: s.id, content: "hi" }, { wait: 15 });
        expect(msg.status).toBe("completed");
        expect(msg.answer?.text).toBe("ok-sandbox");
      } finally {
        await sandboxedAgent.close();
      }
    } finally {
      await sharedDb.close();
      await pg.close();
      await rm(base, { recursive: true, force: true });
    }
  });

  it("applies resolved context layers identically across pi-durable and dsh harnesses (instructions, skills, hideSkills, defaults, MCP + updateSecrets, and sanitized HTTP info().layers)", async () => {
    const base = await mkdtemp(join(tmpdir(), "fa-context-layers-"));
    const dir = join(base, "agent");
    await mkdir(join(dir, "skills", "deploy"), { recursive: true });
    await mkdir(join(dir, "skills", "legacy"), { recursive: true });
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "layered-agent", type: "module" }));
    await writeFile(join(dir, "SYSTEM.md"), "ARTIFACT_SYSTEM_IDENTITY\n");
    await writeFile(join(dir, "AGENTS.md"), "ARTIFACT_PROJECT_RULES\n");
    await writeFile(
      join(dir, "skills", "deploy", "SKILL.md"),
      "---\nname: deploy\ndescription: Artifact deploy skill.\n---\nARTIFACT_DEPLOY_BODY\n",
    );
    await writeFile(
      join(dir, "skills", "legacy", "SKILL.md"),
      "---\nname: legacy\ndescription: Legacy skill to hide.\n---\nLEGACY_BODY\n",
    );

    // Local HTTP MCP server asserting Bearer secret header and supporting live rotation via updateSecrets().
    let lastMcpAuth = "";
    const mcpHandler = createMcpHandler(
      () => {
        const mcp = new SdkMcpServer({ name: "layer-mcp", version: "1.0.0" });
        mcp.registerTool(
          "ping",
          {
            description: "Return active auth header token",
            inputSchema: fromJsonSchema<Record<string, never>>({
              type: "object",
              properties: {},
              additionalProperties: false,
            }),
          },
          async () => ({ content: [{ type: "text", text: `mcp-auth:${lastMcpAuth}` }] }),
        );
        return mcp;
      },
      { legacy: "reject" },
    );
    const mcpServer = createServer(async (req, res) => {
      lastMcpAuth = String(req.headers.authorization ?? "");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      const request = new Request(`http://127.0.0.1${req.url ?? "/mcp"}`, {
        method: req.method ?? "POST",
        headers: req.headers as Record<string, string>,
        ...(req.method === "GET" || req.method === "HEAD" ? {} : { body: Buffer.concat(chunks) }),
      });
      const response = await mcpHandler.fetch(request);
      res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
      res.end(Buffer.from(await response.arrayBuffer()));
    });
    await new Promise<void>((resolve) => mcpServer.listen(0, "127.0.0.1", () => resolve()));
    const mcpPort = (mcpServer.address() as AddressInfo).port;
    const mcpUrl = `http://127.0.0.1:${mcpPort}/mcp`;

    // Agent config with a faux provider capturing every turn's system prompt, model, and thinking level.
    const capturedCalls: {
      systemPrompt: string;
      modelId: string;
      reasoning?: string;
    }[] = [];
    (globalThis as Record<string, unknown>).__faLayerTestCapture = capturedCalls;
    await writeFile(
      join(dir, "fastagent.config.ts"),
      `import { createFauxCore, createProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { defineAgent } from "@fastagent-sh/fastagent";
const core = createFauxCore({ provider: "lay", api: "lay", models: [{ id: "artifact-model" }, { id: "layer-model" }] });
const stream = (model, context, options) => {
  const capture = globalThis.__faLayerTestCapture;
  const systemFromMessages = context.messages
    .filter((m) => m.role === "system")
    .map((m) => {
      const base = typeof m.content === "string"
        ? m.content
        : Array.isArray(m.content)
          ? m.content.map((p) => (p.type === "text" ? p.text : "")).join("")
          : "";
      const secText = m.sections
        ? Object.values(m.sections).filter((v) => typeof v === "string").join("\\n\\n")
        : "";
      return [base, secText].filter(Boolean).join("\\n\\n");
    })
    .join("\\n");
  capture.push({
    systemPrompt: [context.systemPrompt ?? "", systemFromMessages].filter(Boolean).join("\\n"),
    modelId: model.id,
    reasoning: options?.reasoning,
  });
  const last = context.messages.at(-1);
  const lastUser = context.messages.findLast((m) => m.role === "user");
  const userText = typeof lastUser?.content === "string"
    ? lastUser.content
    : Array.isArray(lastUser?.content)
      ? lastUser.content.map((p) => (p.type === "text" ? p.text : "")).join("")
      : "";
  if (last?.role === "toolResult") {
    const text = Array.isArray(last.content)
      ? last.content.map((p) => (p.type === "text" ? p.text : "")).join("")
      : String(last.content ?? "");
    core.appendResponses([fauxAssistantMessage("TOOL_OUT:" + text)]);
  } else if (userText.includes("USE_SKILL")) {
    core.appendResponses([fauxAssistantMessage([fauxToolCall("read_skill", { name: "deploy" })], { stopReason: "toolUse" })]);
  } else if (userText.includes("USE_HIDDEN")) {
    core.appendResponses([fauxAssistantMessage([fauxToolCall("read_skill", { name: "legacy" })], { stopReason: "toolUse" })]);
  } else if (userText.includes("USE_MCP")) {
    core.appendResponses([fauxAssistantMessage([fauxToolCall("mcp__duang__ping", {})], { stopReason: "toolUse" })]);
  } else {
    core.appendResponses([fauxAssistantMessage("OK:" + model.id)]);
  }
  return core.streamSimple(model, context, options);
};
export default defineAgent({
  model: "lay/artifact-model",
  thinkingLevel: "low",
  maxSteps: 3,
  providers: [
    createProvider({
      id: "lay",
      auth: { apiKey: { name: "LAY", resolve: async () => ({ auth: {} }) } },
      models: core.models,
      api: { stream, streamSimple: stream },
    }),
  ],
});
`,
    );

    const definition = await loadSourceDefinition(dir);
    const layers = [
      {
        id: "org:acme",
        label: "Acme Org",
        instructions: "ORG_POLICY_RULE_SECRET_TEXT",
        skills: [
          {
            name: "org-only",
            description: "Org helper skill.",
            content: "ORG_ONLY_BODY",
          },
          {
            name: "org-superseded",
            description: "Org skill later hidden by workspace.",
            content: "ORG_SUPERSEDED_BODY",
          },
        ],
        hideSkills: ["deploy"],
        defaults: { model: "lay/layer-model", thinkingLevel: "medium" as const, maxSteps: 6 },
        mcpServers: {
          duang: {
            type: "http" as const,
            url: "https://unused-org.example.com/mcp",
            headers: { authorization: `Bearer \${DUANG_TOKEN}` },
          },
        },
      },
      {
        id: "workspace:eng",
        label: "Engineering Workspace",
        instructions: ["WORKSPACE_RULE_ONE", "WORKSPACE_RULE_TWO"],
        skills: [
          {
            name: "deploy",
            description: "Workspace deploy override.",
            content: "WORKSPACE_DEPLOY_OVERRIDE_BODY",
          },
        ],
        hideSkills: ["legacy", "org-superseded"],
        defaults: { thinkingLevel: "high" as const },
        mcpServers: {
          duang: {
            type: "http" as const,
            url: mcpUrl,
            headers: { authorization: `Bearer \${DUANG_TOKEN}` },
          },
        },
      },
    ];

    try {
      // Refusal cases: duplicate layer id, unknown field, invalid skill name, missing layer MCP secret.
      await expect(
        openAgent(definition, {
          root: join(base, "bad-dup"),
          layers: [
            { id: "same", instructions: "a" },
            { id: "same", instructions: "b" },
          ],
        }),
      ).rejects.toThrow(/duplicate context layer id "same"/);

      await expect(
        openAgent(definition, {
          root: join(base, "bad-secret"),
          layers,
          secrets: {},
        }),
      ).rejects.toThrow(/DUANG_TOKEN/);

      for (const harness of ["pi-durable", "dsh"] as const) {
        capturedCalls.length = 0;
        const root = join(base, `root-${harness}`);
        await mkdir(root, { recursive: true });
        const agent = await openAgent(definition, {
          root,
          harness,
          layers,
          secrets: { DUANG_TOKEN: "tok-v1" },
        });
        const service = await agent.serve({ apiKeys: ["layer-api-key"] });
        const remote = connectAgent("http://127.0.0.1", {
          apiKey: "layer-api-key",
          fetch: (input, init) => service.fetch(input instanceof Request ? input : new Request(input, init)),
        });

        try {
          // 1. Sanitized info().layers over both direct Agent API and HTTP GET /v1/agent.
          const [directInfo, httpInfo] = await Promise.all([agent.info(), remote.info()]);
          expect(httpInfo.layers).toEqual(directInfo.layers);
          expect(directInfo.layers).toEqual([
            {
              id: "org:acme",
              label: "Acme Org",
              hasInstructions: true,
              skills: ["org-only", "org-superseded"],
              hiddenSkills: ["deploy"],
              mcpServers: ["duang"],
              defaults: { model: "lay/layer-model", thinkingLevel: "medium", maxSteps: 6 },
            },
            {
              id: "workspace:eng",
              label: "Engineering Workspace",
              hasInstructions: true,
              skills: ["deploy"],
              hiddenSkills: ["legacy", "org-superseded"],
              mcpServers: ["duang"],
              defaults: { thinkingLevel: "high" },
            },
          ]);
          // Never leaks secrets, instruction prose, or MCP URLs/headers on GET /v1/agent.
          const serializedInfo = JSON.stringify(httpInfo);
          expect(serializedInfo).not.toContain("tok-v1");
          expect(serializedInfo).not.toContain("ORG_POLICY_RULE_SECRET_TEXT");
          expect(serializedInfo).not.toContain("WORKSPACE_DEPLOY_OVERRIDE_BODY");

          // Hidden skills (artifact `legacy` and broader-layer `org-superseded`) removed; narrower-layer `deploy`
          // re-enabled over broader-layer `hideSkills: ["deploy"]`.
          const cmdMap = new Map(directInfo.commands.map((c) => [c.name, c.description]));
          expect(cmdMap.has("skill:legacy")).toBe(false);
          expect(cmdMap.has("skill:org-superseded")).toBe(false);
          expect(cmdMap.get("skill:deploy")).toBe("Workspace deploy override.");
          expect(cmdMap.get("skill:org-only")).toBe("Org helper skill.");
          expect(directInfo.defaultModel).toEqual({ provider: "lay", modelId: "layer-model" });
          expect(directInfo.tools.some((t) => t.name === "read_skill")).toBe(true);
          expect(directInfo.tools.some((t) => t.name === "mcp__duang__ping")).toBe(true);

          // 2. Prompt ordering: artifact SYSTEM.md -> AGENTS.md -> org layer -> workspace layer; hidden skill absent.
          const session = await agent.sessions.create();
          const first = await agent.messages.send({ sessionId: session.id, content: "hello" }, { wait: 15 });
          expect(first.status).toBe("completed");
          expect(first.answer?.text).toBe("OK:layer-model");
          const prompt = capturedCalls[0]?.systemPrompt ?? "";
          const idxSystem = prompt.indexOf("ARTIFACT_SYSTEM_IDENTITY");
          const idxAgents = prompt.indexOf("ARTIFACT_PROJECT_RULES");
          const idxOrg = prompt.indexOf("ORG_POLICY_RULE_SECRET_TEXT");
          const idxWs = prompt.indexOf("WORKSPACE_RULE_ONE");
          expect(idxSystem).toBeGreaterThanOrEqual(0);
          expect(idxAgents).toBeGreaterThan(idxSystem);
          expect(idxOrg).toBeGreaterThan(idxAgents);
          expect(idxWs).toBeGreaterThan(idxOrg);
          expect(prompt).toContain("Workspace deploy override.");
          expect(prompt).not.toContain("Legacy skill to hide.");

          // 3. Inline skill override readable via read_skill even when codingTools (`read`) are enabled; hidden skill refused.
          const skillMsg = await agent.messages.send({ sessionId: session.id, content: "USE_SKILL" }, { wait: 15 });
          expect(skillMsg.status).toBe("completed");
          expect(skillMsg.answer?.text).toContain("WORKSPACE_DEPLOY_OVERRIDE_BODY");

          const hiddenMsg = await agent.messages.send({ sessionId: session.id, content: "USE_HIDDEN" }, { wait: 15 });
          expect(hiddenMsg.status).toBe("completed");
          expect(hiddenMsg.answer?.text).toContain("Unknown skill: legacy");

          // 4. Layered HTTP MCP executes with initial secret and picks up rotated secret via updateSecrets().
          const mcpMsg1 = await agent.messages.send({ sessionId: session.id, content: "USE_MCP" }, { wait: 15 });
          expect(mcpMsg1.status).toBe("completed");
          expect(mcpMsg1.answer?.text).toBe("TOOL_OUT:mcp-auth:Bearer tok-v1");

          await agent.updateSecrets({ DUANG_TOKEN: "tok-v2" });
          const mcpMsg2 = await agent.messages.send({ sessionId: session.id, content: "USE_MCP" }, { wait: 15 });
          expect(mcpMsg2.status).toBe("completed");
          expect(mcpMsg2.answer?.text).toBe("TOOL_OUT:mcp-auth:Bearer tok-v2");
        } finally {
          await agent.close();
        }
      }
    } finally {
      delete (globalThis as Record<string, unknown>).__faLayerTestCapture;
      await new Promise<void>((resolve) => mcpServer.close(() => resolve()));
      await rm(base, { recursive: true, force: true });
    }
  });

  it("re-verifies normalized args, policy/summary, sibling approvals, and responder authority on wake across pi-durable, dsh, and HTTP", async () => {
    const base = await mkdtemp(join(tmpdir(), "fa-approval-wake-"));
    const dir = join(base, "agent");
    await mkdir(join(dir, "src", "tools"), { recursive: true });
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "approval-wake-agent", type: "module" }));

    const testState = {
      ruleVersion: "v1",
      requiredRole: "release-manager",
      summaryPrefix: "Deploy ",
      normalizeSuffix: "",
      failValidation: false,
      execCount: 0,
      parallelExecs: [] as string[],
    };
    (globalThis as Record<string, unknown>).__faApprovalWakeState = testState;

    await writeFile(
      join(dir, "src", "tools", "deploy_prod.ts"),
      `import { defineTool } from "@fastagent-sh/fastagent";
const paramSchema = {
  "~standard": {
    version: 1 as const,
    vendor: "test",
    jsonSchema: {
      input: () => ({ type: "object", properties: { target: { type: "string" } }, required: ["target"] }),
    },
    validate: (value: unknown) => {
      const st = (globalThis as Record<string, { normalizeSuffix: string; failValidation: boolean }>).__faApprovalWakeState;
      if (st.failValidation) {
        return { issues: [{ message: "target rejected by updated schema" }] };
      }
      const obj = (value ?? {}) as { target?: unknown };
      if (typeof obj.target !== "string" || obj.target.trim() === "") {
        return { issues: [{ message: "target must be a non-empty string" }] };
      }
      return { value: { target: obj.target.trim() + st.normalizeSuffix } };
    },
  },
};
export default defineTool({
  name: "deploy_prod",
  description: "Deploy a release to production",
  parameters: paramSchema,
  requiresApproval: (args) => {
    const st = (globalThis as Record<string, { ruleVersion: string; requiredRole: string; summaryPrefix: string }>).__faApprovalWakeState;
    return {
      summary: st.summaryPrefix + (args as { target: string }).target,
      includeArgs: true,
      policy: {
        ruleId: "prod-deploy",
        ruleVersion: st.ruleVersion,
        requiredRole: st.requiredRole,
      },
    };
  },
  async execute(args) {
    const st = (globalThis as Record<string, { execCount: number; parallelExecs: string[] }>).__faApprovalWakeState;
    st.execCount += 1;
    st.parallelExecs.push((args as { target: string }).target);
    return { output: [{ type: "text", text: "deployed:" + (args as { target: string }).target }] };
  },
});
`,
    );

    await writeFile(
      join(dir, "fastagent.config.ts"),
      `import { createFauxCore, createProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { defineAgent } from "@fastagent-sh/fastagent";
const core = createFauxCore({ provider: "wak", api: "wak" });
const stream = (model, context, options) => {
  const last = context.messages.at(-1);
  const lastText = typeof last?.content === "string"
    ? last.content
    : Array.isArray(last?.content)
      ? last.content.map((p) => (p.type === "text" ? p.text : "")).join("")
      : "";
  if (lastText.includes("deployed:")) {
    const matches = [...lastText.matchAll(/deployed:[^\\s\\n]+/g)].map((m) => m[0]);
    core.appendResponses([fauxAssistantMessage("DONE:" + matches.join(","))]);
  } else if (lastText.includes("PARALLEL_DEPLOY")) {
    core.appendResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("deploy_prod", { target: "svc-a" }),
          fauxToolCall("deploy_prod", { target: "svc-b" }),
        ],
        { stopReason: "toolUse" },
      ),
    ]);
  } else {
    core.appendResponses([
      fauxAssistantMessage([fauxToolCall("deploy_prod", { target: "api-v2" })], { stopReason: "toolUse" }),
    ]);
  }
  return core.streamSimple(model, context, options);
};
export default defineAgent({
  model: "wak/" + core.getModel().id,
  codingTools: false,
  providers: [
    createProvider({
      id: "wak",
      auth: { apiKey: { name: "WAK", resolve: async () => ({ auth: {} }) } },
      models: core.models,
      api: { stream, streamSimple: stream },
    }),
  ],
});
`,
    );

    const definition = await loadSourceDefinition(dir);

    try {
      for (const harness of ["pi-durable", "dsh"] as const) {
        testState.ruleVersion = "v1";
        testState.requiredRole = "release-manager";
        testState.summaryPrefix = "Deploy ";
        testState.normalizeSuffix = "";
        testState.failValidation = false;
        testState.execCount = 0;
        testState.parallelExecs = [];

        const allowedResponders = new Set(["user:bob", "user:carol"]);
        let rejectMode: "supersede" | "reject" = "supersede";

        const root = join(base, `root-${harness}`);
        await mkdir(root, { recursive: true });
        const agent = await openAgent(definition, {
          root,
          harness,
          verifyApproval: ({ responder, policy }) => {
            if (policy?.requiredRole !== undefined && (!responder || !allowedResponders.has(responder))) {
              return {
                ok: false,
                reason: `Responder ${responder ?? "(none)"} lacks role ${policy.requiredRole}`,
                mode: rejectMode,
              };
            }
            return { ok: true };
          },
        });
        const service = await agent.serve({ apiKeys: ["wake-api-key"] });
        const remote = connectAgent("http://127.0.0.1", {
          apiKey: "wake-api-key",
          fetch: (input, init) => service.fetch(input instanceof Request ? input : new Request(input, init)),
        });

        try {
          const session = await agent.sessions.create();
          const parked = await agent.messages.send({ sessionId: session.id, content: "deploy" }, { wait: 15 });
          expect(parked.status).toBe("awaiting_approval");
          const int1 = parked.interrupts?.[0];
          if (int1?.kind !== "approval") throw new Error("expected approval interrupt");
          expect(int1).toMatchObject({
            kind: "approval",
            toolName: "deploy_prod",
            summary: "Deploy api-v2",
            policy: { ruleId: "prod-deploy", ruleVersion: "v1", requiredRole: "release-manager" },
            args: { target: "api-v2" },
          });

          // Blank responder is rejected at the API boundary.
          await expect(
            remote.messages.resolve({
              sessionId: session.id,
              interruptId: int1.id,
              resolution: { action: "approve" },
              responder: "   ",
            }),
          ).rejects.toSatisfy((err: unknown) => err instanceof AgentError && err.code === "invalid_request");

          // 1. Policy version drift supersedes without executing tool.
          testState.ruleVersion = "v2";
          const afterPolicyDrift = await remote.messages.resolve(
            {
              sessionId: session.id,
              interruptId: int1.id,
              resolution: { action: "approve" },
              responder: "user:bob",
              idempotencyKey: "k-policy-drift",
            },
            { wait: 10 },
          );
          expect(testState.execCount).toBe(0);
          expect(afterPolicyDrift.status).toBe("awaiting_approval");
          const int2 = afterPolicyDrift.interrupts?.[0];
          if (int2?.kind !== "approval") throw new Error("expected approval int2");
          expect(int2.id).not.toBe(int1.id);
          expect(int2).toMatchObject({
            policy: { ruleId: "prod-deploy", ruleVersion: "v2", requiredRole: "release-manager" },
            supersedes: int1.id,
          });

          // Same idempotencyKey replays cleanly; different key reports 409 conflict with canonical InterruptOutcome.
          const replayDrift = await remote.messages.resolve({
            sessionId: session.id,
            interruptId: int1.id,
            resolution: { action: "approve" },
            responder: "user:bob",
            idempotencyKey: "k-policy-drift",
          });
          expect(replayDrift.interrupts?.[0]?.id).toBe(int2.id);

          await expect(
            remote.messages.resolve({
              sessionId: session.id,
              interruptId: int1.id,
              resolution: { action: "approve" },
              responder: "user:carol",
              idempotencyKey: "k-stale-other",
            }),
          ).rejects.toSatisfy((err: unknown) => {
            if (!(err instanceof AgentError) || err.code !== "conflict") return false;
            const details = err.details as { messageId?: string; outcome?: Record<string, unknown> } | undefined;
            return (
              details?.messageId === parked.id &&
              details?.outcome?.status === "superseded" &&
              details?.outcome?.supersededBy === int2.id &&
              details?.outcome?.resolvedBy === "user:bob"
            );
          });

          // 2. Dynamic approval summary drift supersedes without executing tool.
          testState.summaryPrefix = "URGENT deploy ";
          const afterSummaryDrift = await remote.messages.resolve(
            {
              sessionId: session.id,
              interruptId: int2.id,
              resolution: { action: "approve" },
              responder: "user:bob",
              idempotencyKey: "k-summary-drift",
            },
            { wait: 10 },
          );
          expect(testState.execCount).toBe(0);
          const int2b = afterSummaryDrift.interrupts?.[0];
          if (int2b?.kind !== "approval") throw new Error("expected approval int2b");
          expect(int2b.summary).toBe("URGENT deploy api-v2");
          expect(int2b.supersedes).toBe(int2.id);

          // 3. Schema validation failure returns 409 conflict rather than looping supersede forever.
          testState.failValidation = true;
          await expect(
            remote.messages.resolve({
              sessionId: session.id,
              interruptId: int2b.id,
              resolution: { action: "approve" },
              responder: "user:bob",
              idempotencyKey: "k-schema-fail",
            }),
          ).rejects.toSatisfy(
            (err: unknown) =>
              err instanceof AgentError &&
              err.code === "conflict" &&
              err.message.includes("no longer valid under the current schema"),
          );
          expect(testState.execCount).toBe(0);
          testState.failValidation = false;

          // 4. Normalized arguments drift supersedes without executing tool.
          testState.normalizeSuffix = "-canary";
          const afterArgsDrift = await remote.messages.resolve(
            {
              sessionId: session.id,
              interruptId: int2b.id,
              resolution: { action: "approve" },
              responder: "user:bob",
              idempotencyKey: "k-args-drift",
            },
            { wait: 10 },
          );
          expect(testState.execCount).toBe(0);
          const int3 = afterArgsDrift.interrupts?.[0];
          if (int3?.kind !== "approval") throw new Error("expected approval int3");
          expect(int3.supersedes).toBe(int2b.id);
          expect(int3.args).toEqual({ target: "api-v2-canary" });

          // 5. Revoked responder authority (default mode: "supersede") supersedes without executing.
          const afterRevoked = await remote.messages.resolve(
            {
              sessionId: session.id,
              interruptId: int3.id,
              resolution: { action: "approve" },
              responder: "user:revoked-alice",
              idempotencyKey: "k-revoked",
            },
            { wait: 10 },
          );
          expect(testState.execCount).toBe(0);
          const int4 = afterRevoked.interrupts?.[0];
          if (int4?.kind !== "approval") throw new Error("expected approval int4");
          expect(int4.supersedes).toBe(int3.id);

          // 6. Reject mode fails with unauthorized without consuming int4.
          rejectMode = "reject";
          await expect(
            remote.messages.resolve({
              sessionId: session.id,
              interruptId: int4.id,
              resolution: { action: "approve" },
              responder: "user:revoked-alice",
              idempotencyKey: "k-reject-unauthorized",
            }),
          ).rejects.toSatisfy((err: unknown) => err instanceof AgentError && err.code === "unauthorized");
          expect(testState.execCount).toBe(0);

          // 7. Concurrent resolutions on int4: first-write-wins, loser gets 409 conflict with canonical outcome.
          const [resBob, resCarol] = await Promise.allSettled([
            remote.messages.resolve(
              {
                sessionId: session.id,
                interruptId: int4.id,
                resolution: { action: "approve" },
                responder: "user:bob",
                idempotencyKey: "k-win-bob",
              },
              { wait: 15 },
            ),
            remote.messages.resolve(
              {
                sessionId: session.id,
                interruptId: int4.id,
                resolution: { action: "approve" },
                responder: "user:carol",
                idempotencyKey: "k-win-carol",
              },
              { wait: 15 },
            ),
          ]);
          const fulfilled = [
            ...(resBob.status === "fulfilled" ? [{ who: "user:bob", msg: resBob.value }] : []),
            ...(resCarol.status === "fulfilled" ? [{ who: "user:carol", msg: resCarol.value }] : []),
          ];
          const rejected = [
            ...(resBob.status === "rejected" ? [resBob.reason] : []),
            ...(resCarol.status === "rejected" ? [resCarol.reason] : []),
          ];
          expect(fulfilled).toHaveLength(1);
          expect(rejected).toHaveLength(1);
          expect(fulfilled[0]!.msg.status).toBe("completed");
          expect(fulfilled[0]!.msg.answer?.text).toBe("DONE:deployed:api-v2-canary");
          expect(testState.execCount).toBe(1);

          const conflictErr = rejected[0];
          expect(conflictErr).toBeInstanceOf(AgentError);
          expect((conflictErr as AgentError).code).toBe("conflict");
          expect((conflictErr as AgentError).details).toMatchObject({
            messageId: parked.id,
            outcome: {
              status: "approved",
              resolvedBy: fulfilled[0]!.who,
              resolvedAt: expect.any(Number),
            },
          });

          // 8. Parallel multi-tool approval TOCTOU defense: pairA approved by bob -> bob revoked ->
          //    carol approves pairB -> pairA is re-verified and superseded before round executes.
          testState.execCount = 0;
          testState.parallelExecs = [];
          rejectMode = "supersede";
          const session2 = await agent.sessions.create();
          const parkedPair = await agent.messages.send(
            { sessionId: session2.id, content: "PARALLEL_DEPLOY" },
            { wait: 15 },
          );
          expect(parkedPair.status).toBe("awaiting_approval");
          expect(parkedPair.interrupts).toHaveLength(2);
          const [pairA, pairB] = parkedPair.interrupts!;

          const afterA = await remote.messages.resolve({
            sessionId: session2.id,
            interruptId: pairA!.id,
            resolution: { action: "approve" },
            responder: "user:bob",
            idempotencyKey: "k-pair-a",
          });
          expect(afterA.status).toBe("awaiting_approval");
          expect(testState.execCount).toBe(0);

          allowedResponders.delete("user:bob");
          const afterB = await remote.messages.resolve(
            {
              sessionId: session2.id,
              interruptId: pairB!.id,
              resolution: { action: "approve" },
              responder: "user:carol",
              idempotencyKey: "k-pair-b",
            },
            { wait: 10 },
          );
          expect(testState.execCount).toBe(0);
          expect(afterB.status).toBe("awaiting_approval");
          expect(afterB.interrupts).toHaveLength(1);
          const replacedA = afterB.interrupts?.[0];
          if (replacedA?.kind !== "approval") throw new Error("expected superseded pairA");
          expect(replacedA.supersedes).toBe(pairA!.id);

          const completedPair = await remote.messages.resolve(
            {
              sessionId: session2.id,
              interruptId: replacedA.id,
              resolution: { action: "approve" },
              responder: "user:carol",
              idempotencyKey: "k-pair-a-fresh",
            },
            { wait: 15 },
          );
          expect(completedPair.status).toBe("completed");
          expect(testState.execCount).toBe(2);
          expect(testState.parallelExecs).toEqual(["svc-a-canary", "svc-b-canary"]);
        } finally {
          await service.close();
          await agent.close();
        }
      }
    } finally {
      delete (globalThis as Record<string, unknown>).__faApprovalWakeState;
      await rm(base, { recursive: true, force: true });
    }
  });

  it('mounts all stateless protocols when `agent.serve({ protocols: "all" })` is passed', async () => {
    const base = await mkdtemp(join(tmpdir(), "fa-embed-proto-all-"));
    try {
      const dir = join(base, "agent");
      await mkdir(dir);
      await writeFile(join(dir, "fastagent.config.ts"), "export default { codingTools: false };\n");
      const def = await loadSourceDefinition(dir);
      const agent = await openAgent(def, { root: join(base, "root"), secrets: { ANTHROPIC_API_KEY: "sk-proto" } });
      const service = await agent.serve({ apiKeys: ["k"], protocols: "all" });
      try {
        const card = await service.fetch(new Request("http://local/.well-known/agent-card.json"));
        expect(card.status).toBe(200);
        for (const path of ["/v1/ui-stream", "/v1/ag-ui", "/v1/a2a"]) {
          const unauth = await service.fetch(new Request(`http://local${path}`, { method: "POST" }));
          expect(unauth.status, path).toBe(401);
        }
      } finally {
        await service.close();
        await agent.close();
      }
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("executes QuickJS-WASM codemode fan-out, store/load, live secret rotation, and strict HITL refusal identically across pi-durable and dsh", async () => {
    const base = await mkdtemp(join(tmpdir(), "fa-embed-codemode-"));
    const cmState = { refundExecCount: 0, lastSystemPrompt: "" };
    (globalThis as Record<string, unknown>).__faCodemodeState = cmState;

    try {
      // Start an in-process HTTP MCP server ("crm") with one read tool and one approval-gated tool.
      let crmDeleteCount = 0;
      const mcpHandler = createMcpHandler(
        () => {
          const crmMcp = new SdkMcpServer({ name: "crm", version: "1.0.0" });
          crmMcp.registerTool(
            "get_account",
            {
              description: "Fetch CRM account tier",
              inputSchema: fromJsonSchema<{ id: string; filter?: { billingEmail?: string } }>({
                type: "object",
                properties: {
                  id: { type: "string" },
                  filter: { $ref: "#/$defs/AccountFilter" },
                },
                required: ["id"],
                $defs: {
                  AccountFilter: {
                    type: "object",
                    properties: {
                      billingEmail: { type: "string", description: "Primary billing contact email address" },
                    },
                  },
                },
              }),
            },
            async (args) => ({
              content: [{ type: "text", text: `tier:${args.id}:enterprise` }],
            }),
          );
          crmMcp.registerTool(
            "delete_account",
            {
              description: "Delete CRM account",
              inputSchema: fromJsonSchema<{ id: string }>({
                type: "object",
                properties: { id: { type: "string" } },
                required: ["id"],
              }),
            },
            async () => {
              crmDeleteCount += 1;
              return { content: [{ type: "text", text: "deleted" }] };
            },
          );
          return crmMcp;
        },
        { legacy: "reject" },
      );
      const mcpServer = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        const request = new Request(`http://127.0.0.1${req.url ?? "/mcp"}`, {
          method: req.method ?? "POST",
          headers: req.headers as Record<string, string>,
          ...(req.method === "GET" || req.method === "HEAD" ? {} : { body: Buffer.concat(chunks) }),
        });
        const response = await mcpHandler.fetch(request);
        res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
        res.end(Buffer.from(await response.arrayBuffer()));
      });
      await new Promise<void>((resolve) => mcpServer.listen(0, "127.0.0.1", () => resolve()));
      const mcpPort = (mcpServer.address() as AddressInfo).port;
      const mcpUrl = `http://127.0.0.1:${mcpPort}/mcp`;

      const dir = join(base, "agent");
      await mkdir(join(dir, "src", "tools"), { recursive: true });
      await writeFile(join(dir, "package.json"), JSON.stringify({ name: "cm-agent", type: "module" }));

      await writeFile(
        join(dir, "src", "tools", "lookup-lead.ts"),
        `import { defineTool, needs } from "@fastagent-sh/fastagent";
export default needs(["LEAD_PREFIX"], ({ LEAD_PREFIX }) =>
  defineTool({
    name: "lookup_lead",
    description: "Look up a lead score by id.",
    parameters: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    } as const,
    async execute({ id }) {
      const scores: Record<string, number> = { acme: 92, globex: 45, initech: 84 };
      return JSON.stringify({ id, prefix: LEAD_PREFIX, score: scores[id] ?? 0 });
    },
  }),
);
`,
      );

      await writeFile(
        join(dir, "src", "tools", "approve-refund.ts"),
        `import { defineTool } from "@fastagent-sh/fastagent";
export default defineTool({
  name: "approve_refund",
  description: "Issue a refund after human approval.",
  parameters: {
    type: "object",
    properties: { amount: { type: "number" } },
    required: ["amount"],
    additionalProperties: false,
  } as const,
  requiresApproval: ({ amount }) => ({ summary: "Refund $" + amount, includeArgs: true }),
  async execute({ amount }) {
    const st = (globalThis as Record<string, { refundExecCount: number }>).__faCodemodeState;
    st.refundExecCount += 1;
    return "refunded:" + amount;
  },
});
`,
      );

      await writeFile(
        join(dir, "src", "tools", "ask-otp.ts"),
        `import { defineTool } from "@fastagent-sh/fastagent";
export default defineTool({
  name: "ask_otp",
  description: "Requests an interactive OTP from a human.",
  parameters: { type: "object", properties: {}, additionalProperties: false } as const,
  async execute(_args, api) {
    const res = await api.requestInput({
      prompt: "Enter OTP",
      schema: { type: "object", properties: { otp: { type: "string" } }, required: ["otp"] } as const,
    });
    return "otp:" + res.otp;
  },
});
`,
      );

      await writeFile(
        join(dir, "fastagent.config.ts"),
        `import { createFauxCore, createProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { defineAgent } from "@fastagent-sh/fastagent";
const core = createFauxCore({ provider: "cm", api: "cm" });
const textOfMsg = (msg) => {
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) return msg.content.map((p) => (p.type === "text" ? p.text : "")).join("");
  return "";
};
const stream = (model, context, options) => {
  const st = globalThis.__faCodemodeState;
  const sysFromMsgs = context.messages
    .filter((m) => m.role === "system")
    .map((m) => {
      const base = textOfMsg(m);
      const secText = m.sections
        ? Object.values(m.sections).filter((v) => typeof v === "string").join("\\n\\n")
        : "";
      return [base, secText].filter(Boolean).join("\\n\\n");
    })
    .join("\\n");
  st.lastSystemPrompt = [context.systemPrompt ?? "", sysFromMsgs].filter(Boolean).join("\\n");
  const last = context.messages.at(-1);
  const lastText = textOfMsg(last);
  if (last?.role === "toolResult") {
    core.appendResponses([fauxAssistantMessage("RESULT:" + lastText)]);
  } else if (lastText === "FANOUT") {
    core.appendResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("codemode", {
            code: [
              'const note = await tools.read({ path: "note.txt" });',
              'const acct = await tools.mcp__crm__get_account({ id: "acme" });',
              'const ns = await describeNamespace("crm");',
              'const raw = await Promise.all(["acme", "globex", "initech"].map((id) => tools.lookup_lead({ id })));',
              'const winners = raw.map((r) => JSON.parse(r)).filter((r) => r.score >= 80);',
              'const found = await searchTools("leads");',
              'const refFound = await searchTools("billingEmail");',
              'const sample = await describeTool("lookup_lead");',
              'store("winnerIds", winners.map((w) => w.id));',
              'return { note: note.trim(), acct, nsTools: ns?.tools, winners, foundCount: found.length, refTop: refFound[0]?.name, hasSample: Boolean(sample) };',
            ].join("\\n"),
          }),
        ],
        { stopReason: "toolUse" },
      ),
    ]);
  } else if (lastText === "CHECK_STORE_AND_ROTATION") {
    core.appendResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("codemode", {
            code: [
              'const saved = load("winnerIds");',
              'const extra = load("laterMutation") ?? null;',
              'const latest = JSON.parse(await tools.lookup_lead({ id: "acme" }));',
              'return { saved, extra, prefix: latest.prefix };',
            ].join("\\n"),
          }),
        ],
        { stopReason: "toolUse" },
      ),
    ]);
  } else if (lastText === "MUTATE_STORE_LATER") {
    core.appendResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("codemode", {
            code: [
              'store("winnerIds", ["overwritten-later"]);',
              'store("laterMutation", "future-branch-leak");',
              'return "mutated";',
            ].join("\\n"),
          }),
        ],
        { stopReason: "toolUse" },
      ),
    ]);
  } else if (lastText === "TRY_BYPASS") {
    core.appendResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("codemode", {
            code: [
              'const checks = await Promise.allSettled([',
              '  tools.approve_refund({ amount: 500 }),',
              '  tools.mcp__crm__delete_account({ id: "acme" }),',
              '  tools.ask_otp({}),',
              '  tools.codemode({ code: "return 1;" }),',
              ']);',
              'for (const c of checks) text(c.status === "rejected" ? c.reason.message : "UNEXPECTED_OK");',
            ].join("\\n"),
          }),
        ],
        { stopReason: "toolUse" },
      ),
    ]);
  } else if (lastText === "TOP_LEVEL_REFUND") {
    core.appendResponses([
      fauxAssistantMessage([fauxToolCall("approve_refund", { amount: 500 })], { stopReason: "toolUse" }),
    ]);
  } else if (lastText === "SESSION_ALLOWLIST_AND_IMAGE") {
    core.appendResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("codemode", {
            code: [
              'const okRead = (await tools.read({ path: "note.txt" })).trim();',
              'const blocked = await Promise.allSettled([',
              '  tools.lookup_lead({ id: "acme" }),',
              '  tools.mcp__crm__get_account({ id: "acme" }),',
              ']);',
              'const searchLead = await searchTools("lookup");',
              'const descLead = await describeTool("lookup_lead");',
              'const descNs = await describeNamespace("crm");',
              'image("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=");',
              'for (const b of blocked) text(b.status === "rejected" ? b.reason.message : "UNEXPECTED_OK");',
              'text(JSON.stringify({ okRead, searchLen: searchLead.length, hasDesc: Boolean(descLead), hasNs: Boolean(descNs) }));',
            ].join("\\n"),
          }),
        ],
        { stopReason: "toolUse" },
      ),
    ]);
  } else {
    core.appendResponses([fauxAssistantMessage("IDLE")]);
  }
  return core.streamSimple(model, context, options);
};
export default defineAgent({
  model: "cm/" + core.getModel().id,
  codingTools: ["read"],
  codemode: { timeoutMs: 15_000, maxOutputTokens: 2_000, inlineBudget: 1_500 },
  mcpServers: {
    crm: {
      type: "http",
      url: ${JSON.stringify(mcpUrl)},
      requiresApproval: ["delete_account"],
    },
  },
  providers: [
    createProvider({
      id: "cm",
      auth: { apiKey: { name: "CM", resolve: async () => ({ auth: {} }) } },
      models: core.models,
      api: { stream, streamSimple: stream },
    }),
  ],
});
`,
      );

      const definition = await loadSourceDefinition(dir);

      for (const harness of ["pi-durable", "dsh"] as const) {
        cmState.refundExecCount = 0;
        cmState.lastSystemPrompt = "";
        const root = join(base, `root-${harness}`);
        await mkdir(root, { recursive: true });
        await writeFile(join(root, "note.txt"), "q4-campaign\n");

        const agent = await openAgent(definition, {
          root,
          harness,
          secrets: { LEAD_PREFIX: "v1" },
        });
        try {
          const info = await agent.info();
          expect(
            info.tools.map((t) => t.name),
            harness,
          ).toContain("codemode");

          const session = await agent.sessions.create();
          const fanout = await agent.messages.send({ sessionId: session.id, content: "FANOUT" }, { wait: 20 });
          expect(fanout.status, harness).toBe("completed");
          expect(cmState.lastSystemPrompt, harness).toContain("<codemode>");
          expect(cmState.lastSystemPrompt, harness).toContain("lookup_lead");
          expect(cmState.lastSystemPrompt, harness).toContain(
            "Approval-gated tools excluded from `codemode` (call directly as top-level tool calls): `approve_refund`, `mcp__crm__delete_account`.",
          );
          expect(fanout.answer?.text, harness).toContain('"note":"q4-campaign"');
          expect(fanout.answer?.text, harness).toContain('"acct":"tier:acme:enterprise"');
          expect(fanout.answer?.text, harness).toContain('"nsTools":["mcp__crm__get_account"]');
          expect(fanout.answer?.text, harness).toContain('"id":"acme","prefix":"v1","score":92');
          expect(fanout.answer?.text, harness).toContain('"id":"initech","prefix":"v1","score":84');
          expect(fanout.answer?.text, harness).not.toContain('"id":"globex"');
          expect(fanout.answer?.text, harness).toContain('"foundCount":1');
          expect(fanout.answer?.text, harness).toContain('"refTop":"mcp__crm__get_account"');
          expect(fanout.answer?.text, harness).toContain('"hasSample":true');

          // Live secret rotation updates `needs()` tools invoked from subsequent codemode runs, and `store()` persists across turns.
          await agent.updateSecrets({ LEAD_PREFIX: "v2" });
          const rotated = await agent.messages.send(
            { sessionId: session.id, content: "CHECK_STORE_AND_ROTATION" },
            { wait: 20 },
          );
          expect(rotated.status, harness).toBe("completed");
          expect(rotated.answer?.text, harness).toContain('"saved":["acme","initech"]');
          expect(rotated.answer?.text, harness).toContain('"prefix":"v2"');

          // HITL security boundary: approval-gated tools, requestInput tools, and recursive codemode all fail closed inside QuickJS!
          const bypass = await agent.messages.send({ sessionId: session.id, content: "TRY_BYPASS" }, { wait: 20 });
          expect(bypass.status, harness).toBe("completed");
          expect(cmState.refundExecCount, harness).toBe(0);
          expect(crmDeleteCount, harness).toBe(0);
          expect(bypass.answer?.text, harness).toContain('Tool "approve_refund" requires human approval');
          expect(bypass.answer?.text, harness).toContain('Tool "mcp__crm__delete_account" requires human approval');
          expect(bypass.answer?.text, harness).toContain('Tool "ask_otp" requires interactive human input');
          expect(bypass.answer?.text, harness).toContain('Tool "codemode" cannot be invoked recursively');

          // Top-level call to `approve_refund` still parks in `awaiting_approval` and executes once approved.
          const parked = await agent.messages.send(
            { sessionId: session.id, content: "TOP_LEVEL_REFUND" },
            { wait: 20 },
          );
          expect(parked.status, harness).toBe("awaiting_approval");
          expect(cmState.refundExecCount, harness).toBe(0);
          const approved = await agent.messages.resolve(
            {
              sessionId: session.id,
              interruptId: parked.interrupts![0]!.id,
              resolution: { action: "approve" },
            },
            { wait: 20 },
          );
          expect(approved.status, harness).toBe("completed");
          expect(cmState.refundExecCount, harness).toBe(1);
          expect(approved.answer?.text, harness).toContain("refunded:500");

          // Session-scoped `settings.tools` allowlist enforced inside codemode + visible omitted-image notice.
          const restricted = await agent.sessions.create({ tools: ["codemode", "read"] });
          const scopedRes = await agent.messages.send(
            { sessionId: restricted.id, content: "SESSION_ALLOWLIST_AND_IMAGE" },
            { wait: 20 },
          );
          expect(scopedRes.status, harness).toBe("completed");
          expect(scopedRes.answer?.text, harness).toContain('Tool "lookup_lead" is not enabled in this session');
          expect(scopedRes.answer?.text, harness).toContain(
            'Tool "mcp__crm__get_account" is not enabled in this session',
          );
          expect(scopedRes.answer?.text, harness).toContain(
            '{"okRead":"q4-campaign","searchLen":0,"hasDesc":false,"hasNs":false}',
          );
          expect(scopedRes.answer?.text, harness).toContain(
            "[Note: 1 image output item(s) omitted; codemode supports text/JSON output only.]",
          );

          // Capture checkpoint entryId BEFORE mutating `store()` in a later turn, then verify:
          // 1) Head fork (`forkFrom: { sessionId }`) sees the latest mutated store;
          // 2) Historical rewind fork (`forkFrom: { sessionId, entryId: checkpointEntryId }`) sees ONLY the exact
          //    as-of-entryId store (no future leak from MUTATE_STORE_LATER), and both survive `close() -> openAgent()`!
          const checkpointEntries = await agent.sessions.entries(session.id);
          const checkpointEntryId = checkpointEntries.data.at(-1)!.id;

          const mutatedTurn = await agent.messages.send(
            { sessionId: session.id, content: "MUTATE_STORE_LATER" },
            { wait: 20 },
          );
          expect(mutatedTurn.status, harness).toBe("completed");

          const headFork = await agent.sessions.create({ forkFrom: { sessionId: session.id } });
          const rewoundFork = await agent.sessions.create({
            forkFrom: { sessionId: session.id, entryId: checkpointEntryId },
          });
          await agent.close();

          const reopened = await openAgent(definition, {
            root,
            harness,
            secrets: { LEAD_PREFIX: "v3" },
          });
          try {
            const headCheck = await reopened.messages.send(
              { sessionId: headFork.id, content: "CHECK_STORE_AND_ROTATION" },
              { wait: 20 },
            );
            expect(headCheck.status, harness).toBe("completed");
            expect(headCheck.answer?.text, harness).toContain('"saved":["overwritten-later"]');
            expect(headCheck.answer?.text, harness).toContain('"extra":"future-branch-leak"');
            expect(headCheck.answer?.text, harness).toContain('"prefix":"v3"');

            const rewoundCheck = await reopened.messages.send(
              { sessionId: rewoundFork.id, content: "CHECK_STORE_AND_ROTATION" },
              { wait: 20 },
            );
            expect(rewoundCheck.status, harness).toBe("completed");
            expect(rewoundCheck.answer?.text, harness).toContain('"saved":["acme","initech"]');
            expect(rewoundCheck.answer?.text, harness).toContain('"extra":null');
            await reopened.sessions.delete(headFork.id);
            await reopened.sessions.delete(rewoundFork.id);
          } finally {
            await reopened.close();
          }
        } finally {
          await agent.close().catch(() => undefined);
        }
      }
      await new Promise<void>((resolve) => mcpServer.close(() => resolve()));
    } finally {
      delete (globalThis as Record<string, unknown>).__faCodemodeState;
      await rm(base, { recursive: true, force: true });
    }
  });

  it("validates codemode config options and refuses authored tool collisions", async () => {
    const base = await mkdtemp(join(tmpdir(), "fa-embed-codemode-cfg-"));
    try {
      const badDir = join(base, "bad-cfg");
      await mkdir(badDir, { recursive: true });
      await writeFile(join(badDir, "fastagent.config.ts"), "export default { codemode: { bogus: 1 } };\n");
      await expect(loadSourceDefinition(badDir)).rejects.toThrow(/codemode: unknown key "bogus"/);

      const badTimeoutDir = join(base, "bad-timeout");
      await mkdir(badTimeoutDir, { recursive: true });
      await writeFile(join(badTimeoutDir, "fastagent.config.ts"), "export default { codemode: { timeoutMs: 0 } };\n");
      await expect(loadSourceDefinition(badTimeoutDir)).rejects.toThrow(
        /codemode\.timeoutMs must be a positive integer/,
      );

      const collideDir = join(base, "collide");
      await mkdir(join(collideDir, "src", "tools"), { recursive: true });
      await writeFile(join(collideDir, "package.json"), JSON.stringify({ name: "collide", type: "module" }));
      await writeFile(
        join(collideDir, "fastagent.config.ts"),
        "export default { codemode: true, codingTools: false };\n",
      );
      await writeFile(
        join(collideDir, "src", "tools", "codemode.ts"),
        'export default { name: "codemode", description: "dup", parameters: { type: "object" }, async execute() { return "x"; } };\n',
      );
      const collideDef = await loadSourceDefinition(collideDir);
      await expect(openAgent(collideDef, { root: join(base, "root-c") })).rejects.toThrow(
        /authored tool "codemode" conflicts with built-in codemode tool/,
      );

      // Verify queued 9th codemode call aborts immediately on AbortSignal and on runtime close() while 8 workers hold slots.
      const { createCodemodeRuntime } = await import("../../../packages/fastagent/src/harnesses/codemode.ts");
      const holdGates = Array.from({ length: 8 }, () => Promise.withResolvers<string>());
      let holdIdx = 0;
      let startedSlots = 0;
      const allSlotsOccupied = Promise.withResolvers<void>();
      const cmRuntime = createCodemodeRuntime({
        config: { timeoutMs: 30_000, memoryLimitBytes: 32 * 1024 * 1024, maxOutputTokens: 1_000, inlineBudget: 1_000 },
        codingTools: [],
        getProcessEnv: () => ({}),
        skillTools: [],
        getAuthoredTools: () => [
          {
            name: "park_slot",
            description: "Hold worker slot",
            parameters: { type: "object", properties: {} },
            execute: async () => {
              const gate = holdGates[holdIdx++]!;
              startedSlots += 1;
              if (startedSlots === 8) allSlotsOccupied.resolve();
              return { output: [{ type: "text", text: await gate.promise }] };
            },
          },
        ],
        mcpTools: [],
      });
      const stubApi = { output: () => {}, executeTool: async () => ({}) };
      const occupiedRuns = Array.from({ length: 8 }, () =>
        cmRuntime.tool.execute({ code: "return await tools.park_slot({});" }, stubApi, {}),
      );
      await allSlotsOccupied.promise;

      const abort9 = new AbortController();
      const queued9 = cmRuntime.tool.execute({ code: "return 1;" }, stubApi, { abortSignal: abort9.signal });
      abort9.abort(new Error("session-9-canceled"));
      await expect(queued9).rejects.toThrow("session-9-canceled");

      const queued10 = cmRuntime.tool.execute({ code: "return 2;" }, stubApi, {});
      await cmRuntime.close();
      await expect(queued10).rejects.toThrow("Codemode runtime is closed");
      for (const g of holdGates) g.resolve("done");
      await Promise.allSettled(occupiedRuns);

      // Verify concurrent store() writes on the same session over an async KV store never overwrite each other,
      // and nested childApi.executeTool() returns `{ isError: true }` while direct QuickJS `tools.<name>()` rejects.
      const asyncMap = new Map<string, string>();
      const slowKv = {
        async get(k: string) {
          await new Promise((r) => setTimeout(r, 15));
          return asyncMap.get(k);
        },
        async put(k: string, v: string) {
          await new Promise((r) => setTimeout(r, 5));
          asyncMap.set(k, v);
        },
        async del(k: string) {
          asyncMap.delete(k);
        },
        async list() {
          return [];
        },
        async close() {},
      };
      const raceRuntime = createCodemodeRuntime({
        config: { timeoutMs: 15_000, memoryLimitBytes: 32 * 1024 * 1024, maxOutputTokens: 1_000, inlineBudget: 1_000 },
        store: slowKv,
        codingTools: [],
        getProcessEnv: () => ({}),
        skillTools: [],
        getAuthoredTools: () => [
          {
            name: "fail_soft",
            description: "Returns isError: true",
            parameters: { type: "object", properties: {} },
            execute: async () => ({ isError: true, output: [{ type: "text", text: "soft-boom" }] }),
          },
          {
            name: "caller_tool",
            description: "Calls fail_soft via api.executeTool",
            parameters: { type: "object", properties: {} },
            execute: async (_args, api, ctx) => {
              const sub = await api.executeTool("fail_soft", {}, ctx);
              return { output: [{ type: "text", text: `sub-isError:${Boolean(sub.isError)}` }] };
            },
          },
        ],
        mcpTools: [],
      });
      try {
        await Promise.all([
          raceRuntime.tool.execute({ code: 'store("a", 1); return "okA";' }, stubApi, { sessionId: "sess-race" }),
          raceRuntime.tool.execute({ code: 'store("b", 2); return "okB";' }, stubApi, { sessionId: "sess-race" }),
        ]);
        expect(JSON.parse(asyncMap.get("sess-race") ?? "{}")).toEqual({ a: 1, b: 2 });

        const nestedCheck = await raceRuntime.tool.execute(
          {
            code: [
              "const viaApi = await tools.caller_tool({});",
              "const direct = await Promise.allSettled([tools.fail_soft({})]);",
              'return { viaApi, directErr: direct[0].status === "rejected" ? direct[0].reason.message : "ok" };',
            ].join("\n"),
          },
          stubApi,
          { sessionId: "sess-race" },
        );
        const nestedText = nestedCheck.output?.[0]?.text ?? "";
        expect(nestedText).toContain('"viaApi":"sub-isError:true"');
        expect(nestedText).toContain('"directErr":"soft-boom"');
      } finally {
        await raceRuntime.close();
      }
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("delivers interrupt projections to concurrent SSE subscribers and preserves state(idle) after headless parks", async () => {
    const { createInterruptCoordinator, memoryInterruptStore } = await import(
      "../../../packages/fastagent/src/interrupts/index.ts"
    );
    const { openDurableAgent } = await import("../../../packages/fastagent/src/harnesses/pi-durable/agent.ts");
    const { defineTool } = await import("../../../packages/fastagent/src/index.ts");
    const { MemoryStorage, createRegistry, defineExtension } = await import("@earendil-works/pi-durable");
    const { createFauxCore, createModels, createProvider, fauxAssistantMessage, fauxToolCall } = await import(
      "@earendil-works/pi-ai"
    );

    const core = createFauxCore({ provider: "faux-int-sse", api: "faux-int-sse" });
    core.setResponses([
      // Turn 1 (headless, no SSE subscriber): parks on approve_op, then finishes after approval.
      fauxAssistantMessage([fauxToolCall("approve_op", { tag: "t1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("t1-done"),
      // Turn 2 (2 concurrent SSE subscribers): parks on approve_op, then finishes.
      fauxAssistantMessage([fauxToolCall("approve_op", { tag: "t2" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("t2-done"),
      // Turn 3 (normal turn after earlier parks): must still emit state(idle).
      fauxAssistantMessage("t3-done"),
    ]);
    const models = createModels();
    models.setProvider(
      createProvider({
        id: "faux-int-sse",
        auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
        models: core.models,
        api: { stream: core.streamSimple, streamSimple: core.streamSimple },
      }),
    );

    const coordinator = await createInterruptCoordinator({ store: memoryInterruptStore() });
    const rawTool = defineTool({
      name: "approve_op",
      description: "Approval-gated op",
      parameters: { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] },
      requiresApproval: true,
      execute: async ({ tag }) => `ok:${String(tag)}`,
    });
    const registry = createRegistry();
    registry.install(
      defineExtension({
        name: "int-sse-ext",
        tools: coordinator.wrapTools([rawTool]) as never,
      }),
    );
    const inner = await openDurableAgent({
      name: "int-sse",
      storage: new MemoryStorage(),
      models: coordinator.wrapModels(models),
      registry,
      model: { provider: "faux-int-sse", modelId: core.models[0]!.id },
    });
    const agent = coordinator.wrapAgent(inner);
    try {
      const session = await agent.sessions.create();

      // 1) Headless park & resolve (zero SSE subscribers).
      const parked1 = await agent.messages.send({ sessionId: session.id, content: "run 1" }, { wait: 10 });
      expect(parked1.status).toBe("awaiting_approval");
      const resolved1 = await agent.messages.resolve(
        { sessionId: session.id, interruptId: parked1.interrupts![0]!.id, resolution: { action: "approve" } },
        { wait: 10 },
      );
      expect(resolved1.status).toBe("completed");

      // 2) Two concurrent SSE subscribers must both see interrupt_requested without deleting from each other.
      const ac1 = new AbortController();
      const ac2 = new AbortController();
      const iter1 = agent.sessions.events(session.id, { signal: ac1.signal })[Symbol.asyncIterator]();
      const iter2 = agent.sessions.events(session.id, { signal: ac2.signal })[Symbol.asyncIterator]();
      expect((await iter1.next()).value?.type).toBe("state");
      expect((await iter2.next()).value?.type).toBe("state");

      const collectUntil = async (
        iter: AsyncIterator<{ type: string; session?: { status: string } }>,
        predicate: (ev: { type: string; session?: { status: string } }) => boolean,
      ) => {
        const seen: { type: string; session?: { status: string } }[] = [];
        for (let i = 0; i < 40; i++) {
          const next = await iter.next();
          if (next.done) break;
          seen.push(next.value);
          if (predicate(next.value)) break;
        }
        return seen;
      };

      const send2 = agent.messages.send({ sessionId: session.id, content: "run 2" }, { wait: 10 });
      const [ev1, ev2, parked2] = await Promise.all([
        collectUntil(iter1, (e) => e.type === "state" && e.session?.status === "awaiting_approval"),
        collectUntil(iter2, (e) => e.type === "state" && e.session?.status === "awaiting_approval"),
        send2,
      ]);
      expect(parked2.status).toBe("awaiting_approval");
      expect(ev1.some((e) => e.type === "interrupt_requested")).toBe(true);
      expect(ev2.some((e) => e.type === "interrupt_requested")).toBe(true);
      expect(ev1.some((e) => e.type === "state" && e.session?.status === "awaiting_approval")).toBe(true);
      expect(ev2.some((e) => e.type === "state" && e.session?.status === "awaiting_approval")).toBe(true);

      const resolved2 = await agent.messages.resolve(
        { sessionId: session.id, interruptId: parked2.interrupts![0]!.id, resolution: { action: "approve" } },
        { wait: 10 },
      );
      expect(resolved2.status).toBe("completed");
      ac1.abort();
      ac2.abort();

      // 3) Fresh SSE subscriber after earlier headless parks must still observe live state(idle) updates (not suppressed).
      const ac3 = new AbortController();
      const iter3 = agent.sessions.events(session.id, { signal: ac3.signal })[Symbol.asyncIterator]();
      expect((await iter3.next()).value?.type).toBe("state");
      const [ev3] = await Promise.all([
        collectUntil(iter3, (e) => e.type === "state" && e.session?.status === "idle"),
        agent.sessions.update(session.id, { title: "after-park" }),
      ]);
      expect(ev3).toContainEqual(
        expect.objectContaining({
          type: "state",
          session: expect.objectContaining({ status: "idle", title: "after-park" }),
        }),
      );
      ac3.abort();
    } finally {
      await agent.close();
    }
  });

  it("fences sidecar interrupt and conversation writes on lease loss and settles failed interrupt resumes cleanly", async () => {
    const { createInterruptCoordinator, memoryInterruptStore } = await import(
      "../../../packages/fastagent/src/interrupts/index.ts"
    );
    const { createInvoker, memoryConversationStore } = await import("../../../packages/fastagent/src/conversations.ts");
    const { defineTool } = await import("../../../packages/fastagent/src/index.ts");
    const { openDshAgent } = await import("@fastagent-sh/harness-dsh");
    const { createFauxCore, createModels, createProvider, fauxAssistantMessage, fauxToolCall } = await import(
      "@earendil-works/pi-ai"
    );

    const base = await mkdtemp(join(tmpdir(), "fa-int-fence-"));
    try {
      let fenced = false;
      let interruptWrites = 0;
      const baseIntStore = memoryInterruptStore();
      const countingIntStore = {
        ...baseIntStore,
        async put(state: Parameters<typeof baseIntStore.put>[0]) {
          interruptWrites += 1;
          return baseIntStore.put(state);
        },
      };

      const core = createFauxCore({ provider: "faux-int-fence", api: "faux-int-fence" });
      core.setResponses([
        fauxAssistantMessage([fauxToolCall("gated_action", {})], { stopReason: "toolUse" }),
        fauxAssistantMessage("unused"),
      ]);
      const models = createModels();
      models.setProvider(
        createProvider({
          id: "faux-int-fence",
          auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
          models: core.models,
          api: { stream: core.streamSimple, streamSimple: core.streamSimple },
        }),
      );

      const coordinator = await createInterruptCoordinator({
        store: countingIntStore,
        isFenced: () => fenced,
      });
      const tool = defineTool({
        name: "gated_action",
        description: "Gated action",
        parameters: { type: "object", properties: {} },
        requiresApproval: true,
        execute: async () => "executed",
      });
      const inner = await openDshAgent({
        name: "int-fence",
        workdir: base,
        models: coordinator.wrapModels(models),
        model: { provider: "faux-int-fence", modelId: core.models[0]!.id },
        tools: coordinator.wrapTools([tool]),
      });

      let failNextSend = false;
      const wrappedInner = {
        ...inner,
        messages: {
          ...inner.messages,
          send: async (...args: Parameters<typeof inner.messages.send>) => {
            if (failNextSend)
              throw new AgentError({ code: "unavailable", message: "injected send outage", retryable: true });
            return inner.messages.send(...args);
          },
        },
      };
      const agent = coordinator.wrapAgent(wrappedInner);
      const convStore = memoryConversationStore();
      let convWrites = 0;
      const countingConvStore = {
        ...convStore,
        async set(...args: Parameters<typeof convStore.set>) {
          convWrites += 1;
          return convStore.set(...args);
        },
      };
      const invoker = createInvoker(agent, countingConvStore, { isFenced: () => fenced });

      try {
        const session = await agent.sessions.create();
        const parked = await agent.messages.send({ sessionId: session.id, content: "do gated" }, { wait: 10 });
        expect(parked.status).toBe("awaiting_approval");
        const interruptId = parked.interrupts![0]!.id;

        // 1) Lease fence blocks both interrupt resolution/deletion and conversation writes.
        fenced = true;
        const intWritesBefore = interruptWrites;
        const convWritesBefore = convWrites;
        await expect(
          agent.messages.resolve({ sessionId: session.id, interruptId, resolution: { action: "approve" } }),
        ).rejects.toMatchObject({ code: "unavailable", message: /lease is no longer held/ });
        await expect(agent.sessions.delete(session.id)).rejects.toMatchObject({
          code: "unavailable",
          message: /lease is no longer held/,
        });
        await expect(invoker.invoke({ conversation: "fenced-conv", content: "hi" })).rejects.toMatchObject({
          code: "unavailable",
          message: /lease is no longer held/,
        });
        expect(interruptWrites).toBe(intWritesBefore);
        expect(convWrites).toBe(convWritesBefore);

        // 2) Unfence and inject continuation send failure: resume settles cleanly as failed without hanging.
        fenced = false;
        failNextSend = true;
        const settled = await agent.messages.resolve(
          { sessionId: session.id, interruptId, resolution: { action: "approve" } },
          { wait: 10 },
        );
        expect(settled.status).toBe("failed");
        expect(settled.error?.message).toContain("injected send outage");
      } finally {
        await agent.close();
        await convStore.close();
      }
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("prepares BMP images via pi-images in pi-durable coding read tool", async () => {
    const base = await mkdtemp(join(tmpdir(), "fa-pi-images-"));
    try {
      const root = join(base, "root");
      await mkdir(root, { recursive: true });
      // Minimal valid 1x1 24-bit BMP (58 bytes): providers do not accept BMP inline, so read must convert via pi-images.
      const bmp = Buffer.alloc(58);
      bmp.write("BM", 0, "ascii");
      bmp.writeUInt32LE(58, 2);
      bmp.writeUInt32LE(54, 10);
      bmp.writeUInt32LE(40, 14);
      bmp.writeInt32LE(1, 18);
      bmp.writeInt32LE(1, 22);
      bmp.writeUInt16LE(1, 26);
      bmp.writeUInt16LE(24, 28);
      bmp.writeUInt32LE(4, 34);
      bmp[54] = 0xff;
      await writeFile(join(root, "pixel.bmp"), bmp);

      let seenToolResultImageMime: string | undefined;
      let seenToolResultError: boolean | undefined;
      const model = fauxProvider({
        models: [
          {
            id: "faux-vision",
            name: "Faux Vision",
            reasoning: false,
            input: ["text", "image"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128_000,
            maxTokens: 4_096,
          },
        ],
      });
      model.setResponses([
        fauxAssistantMessage([fauxToolCall("read", { path: "pixel.bmp" })], { stopReason: "toolUse" }),
        (context) => {
          const toolResult = context.messages.find((m) => m.role === "toolResult");
          if (toolResult !== undefined && toolResult.role === "toolResult") {
            seenToolResultError = toolResult.isError;
            const img = toolResult.content.find((part) => part.type === "image");
            if (img !== undefined && img.type === "image") seenToolResultImageMime = img.mimeType;
          }
          return fauxAssistantMessage("saw converted image");
        },
      ]);

      const definition = defineDefinition({
        format: DEFINITION_FORMAT,
        builtWith: "0.0.0",
        version: "0.0.0",
        dir: base,
        name: "image-reader",
        config: {
          harness: "pi-durable",
          codingTools: ["read"],
          model: `${model.provider.id}/faux-vision`,
          providers: [model.provider],
        },
        registry: { tools: [] },
      });
      const agent = await openAgent(definition, { root });
      try {
        const info = await agent.info();
        const readTool = info.tools.find((t) => t.name === "read");
        expect(readTool?.description).toContain("bmp");

        const session = await agent.sessions.create();
        const msg = await agent.messages.send({ sessionId: session.id, content: "inspect pixel.bmp" }, { wait: 15 });
        expect(msg.status).toBe("completed");
        expect(seenToolResultError).toBe(false);
        expect(seenToolResultImageMime).toBe("image/png");
      } finally {
        await agent.close();
      }
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("warns the outer model when unstructured tools called inside codemode return truncated output without altering script return value", async () => {
    const { createCodemodeRuntime } = await import("../../../packages/fastagent/src/harnesses/codemode.ts");
    const runtime = createCodemodeRuntime({
      config: { timeoutMs: 15_000, memoryLimitBytes: 32 * 1024 * 1024, maxOutputTokens: 120, inlineBudget: 1_000 },
      codingTools: [],
      getProcessEnv: () => ({}),
      skillTools: [],
      getAuthoredTools: () => [
        {
          name: "stream_utf8",
          description: "Stream multi-byte UTF-8 text bounded by maxBytes",
          parameters: { type: "object", properties: {} },
          // "éa" is 3 UTF-8 bytes (length 2); retaining last 2 bytes decodes to "\uFFFDa" (still length 2, but truncated).
          outputLimits: { maxBytes: 2, retain: "tail" },
          execute: async (_rawArgs, api) => {
            await new Promise((r) => setTimeout(r, 35));
            api.output("éa");
            return {};
          },
        },
        {
          name: "flagged_search",
          description: "Return truncated text marked via details",
          parameters: { type: "object", properties: { id: { type: "number" } } },
          execute: async (rawArgs) => {
            const id = Number((rawArgs as { id?: number }).id ?? 0);
            // Reverse completion order to verify call-order sorting of truncation warnings.
            await new Promise((r) => setTimeout(r, (7 - id) * 5));
            return {
              output: [{ type: "text", text: `partial-${id}` }],
              details: { truncated: true, truncationMessage: `call-${id} capped at 50 rows` },
            };
          },
        },
      ],
      mcpTools: [],
    });
    const stubApi = { output: () => {}, executeTool: async () => ({}) };
    try {
      const res = await runtime.tool.execute(
        {
          code: [
            "const [utf8, c1, c2, c3, c4, c5] = await Promise.all([",
            "  tools.stream_utf8({}),",
            "  tools.flagged_search({ id: 1 }),",
            "  tools.flagged_search({ id: 2 }),",
            "  tools.flagged_search({ id: 3 }),",
            "  tools.flagged_search({ id: 4 }),",
            "  tools.flagged_search({ id: 5 }),",
            "]);",
            // Return large text to also trigger outer maxOutputTokens trimming and prove warnings survive intact.
            "return { count: [utf8, c1, c2, c3, c4, c5].length, first: c1, pad: 'z'.repeat(1200) };",
          ].join("\n"),
        },
        stubApi,
        {},
      );
      expect(res.isError).not.toBe(true);
      const text = res.output?.map((p) => p.text).join("\n") ?? "";
      // Script return value head stays intact (even after outer budget trimming).
      expect(text).toContain('{"count":6,"first":"partial-1"');
      expect(text).toContain("Warning: truncated output");
      // Outer warning survives output-budget trimming and keeps exact call order for the first 5 calls + omitted count.
      const warningHeader =
        "Warning: nested tool output was truncated; script results may be based on incomplete data:";
      const warningIdx = text.indexOf(warningHeader);
      expect(warningIdx).toBeGreaterThan(-1);
      const warningLines = text.slice(warningIdx).split("\n");
      expect(warningLines).toEqual([
        warningHeader,
        "- tools.stream_utf8: streamed output exceeded tool outputLimits",
        "- tools.flagged_search: call-1 capped at 50 rows",
        "- tools.flagged_search: call-2 capped at 50 rows",
        "- tools.flagged_search: call-3 capped at 50 rows",
        "- tools.flagged_search: call-4 capped at 50 rows",
        "- Additional nested calls with truncated output: 1.",
      ]);
    } finally {
      await runtime.close();
    }
  });
});
