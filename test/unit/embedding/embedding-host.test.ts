/**
 * An instance a host opens of its own, beside `fastagent dev`'s: its root, its model credentials from the secrets it
 * is given, and its model lists.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessProvider } from "@fastagent-sh/fastagent/harness";
import { MessageId, SessionId } from "@fastagent-sh/client/agent-api";
import { openAgent } from "../../../packages/fastagent/src/index.ts";
import { loadSourceDefinition } from "../../../packages/fastagent/src/harnesses/assembly.ts";
import { openSqliteKvStore } from "../../../packages/fastagent/src/storage/kv.ts";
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
});
