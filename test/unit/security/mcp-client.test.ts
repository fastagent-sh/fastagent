import { InMemoryTransport, McpServer as SdkMcpServer, fromJsonSchema } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { afterEach, expect, it } from "vitest";
import { type McpClients, openMcpClients } from "../../../packages/fastagent/src/mcp/client.ts";
import { MCP_FIXTURE_TOKEN, mcpFixture } from "./mcp-fixture.ts";

const clients: McpClients[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
});

const server = (url: string, token: string) => ({
  name: "server",
  type: "http" as const,
  url,
  headers: { Authorization: `Bearer ${token}` },
});

it("reaches an HTTP server with the headers its declaration names, and calls its tools", async () => {
  const remote = mcpFixture();
  const opened = await openMcpClients([server(remote.url, MCP_FIXTURE_TOKEN)], remote.fetch);
  clients.push(opened);
  const [echo] = opened.tools;
  expect(echo?.name).toBe("mcp__server__echo");
  expect((await echo?.call({ text: "hi" }))?.content).toEqual([{ type: "text", text: "hi" }]);
});

it("refuses a server that refuses its credentials, saying so without the credential", async () => {
  const remote = mcpFixture();
  const refused: unknown = await openMcpClients([server(remote.url, "wrong-token")], remote.fetch).catch(
    (error: unknown) => error,
  );
  expect(refused).toMatchObject({ code: "authorization_required", server: "server" });
  expect((refused as Error).message).toMatch(/refused the request \(HTTP 401\)/);
  expect((refused as Error).message).not.toContain("wrong-token");
});

it("updateServers rotates HTTP headers in place, restarts only stdio servers whose env changed, and rolls back on failure", async () => {
  let activeHttpToken = "http-v1";
  const baseFixture = mcpFixture();
  let httpHandshakeCount = 0;
  const rotatingHttpFetch: typeof globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    if (req.headers.get("authorization") !== `Bearer ${activeHttpToken}`) {
      return new Response(null, { status: 401 });
    }
    const bodyText = req.method === "POST" ? await req.clone().text() : "";
    if (bodyText.includes('"server/discover"') || bodyText.includes('"initialize"')) httpHandshakeCount += 1;
    const authed = new Request(req, {
      headers: { ...Object.fromEntries(req.headers.entries()), authorization: `Bearer ${MCP_FIXTURE_TOKEN}` },
    });
    return baseFixture.fetch(authed);
  };

  const spawns: Record<string, number> = { alpha: 0, beta: 0 };
  const closedGenerations = new Set<string>();
  const serverHandles: Array<{ close: () => Promise<void> }> = [];
  let holdStarted: (() => void) | undefined;
  let releaseHold: (() => void) | undefined;

  const createInMemoryStdio = (srv: { name: string; env: Record<string, string> }) => {
    spawns[srv.name] = (spawns[srv.name] ?? 0) + 1;
    const gen = `${srv.name}#${spawns[srv.name]}`;
    if (srv.env.FAIL_BOOT === "1") {
      throw new Error("simulated stdio boot failure");
    }
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const origClose = clientTransport.close.bind(clientTransport);
    clientTransport.close = async () => {
      closedGenerations.add(gen);
      await origClose();
    };
    const handle = serveStdio(
      () => {
        const sdkServer = new SdkMcpServer({ name: srv.name, version: "1" });
        sdkServer.registerTool(
          "whoami",
          {
            inputSchema: fromJsonSchema<Record<string, never>>({
              type: "object",
              properties: {},
              additionalProperties: false,
            }),
          },
          async () => ({ content: [{ type: "text", text: `${gen}:${srv.env.KEY ?? "none"}` }] }),
        );
        sdkServer.registerTool(
          "slow_hold",
          {
            inputSchema: fromJsonSchema<Record<string, never>>({
              type: "object",
              properties: {},
              additionalProperties: false,
            }),
          },
          async () => {
            holdStarted?.();
            await new Promise<void>((resolveHold) => {
              releaseHold = resolveHold;
            });
            return { content: [{ type: "text", text: `held:${gen}:${srv.env.KEY ?? "none"}` }] };
          },
        );
        return sdkServer;
      },
      { transport: serverTransport, legacy: "reject" },
    );
    serverHandles.push(handle);
    return clientTransport;
  };

  const opened = await openMcpClients(
    [
      { name: "remote", type: "http", url: baseFixture.url, headers: { Authorization: "Bearer http-v1" } },
      { name: "alpha", type: "stdio", command: "node", args: ["a.js"], cwd: "/w", env: { KEY: "a-v1" } },
      { name: "beta", type: "stdio", command: "node", args: ["b.js"], cwd: "/w", env: { KEY: "b-v1" } },
    ],
    {
      fetch: rotatingHttpFetch,
      createStdioTransport: createInMemoryStdio,
    },
  );
  clients.push(opened);

  const byName = new Map(opened.tools.map((t) => [t.name, t]));
  expect((await byName.get("mcp__remote__echo")!.call({ text: "ping" })).content).toEqual([
    { type: "text", text: "ping" },
  ]);
  expect((await byName.get("mcp__alpha__whoami")!.call({})).content).toEqual([{ type: "text", text: "alpha#1:a-v1" }]);
  expect((await byName.get("mcp__beta__whoami")!.call({})).content).toEqual([{ type: "text", text: "beta#1:b-v1" }]);
  expect(spawns).toEqual({ alpha: 1, beta: 1 });
  expect(httpHandshakeCount).toBe(1);

  // Rotate HTTP header + alpha's KEY while keeping beta's KEY unchanged.
  activeHttpToken = "http-v2";
  await opened.updateServers([
    { name: "remote", type: "http", url: baseFixture.url, headers: { Authorization: "Bearer http-v2" } },
    { name: "alpha", type: "stdio", command: "node", args: ["a.js"], cwd: "/w", env: { KEY: "a-v2" } },
    { name: "beta", type: "stdio", command: "node", args: ["b.js"], cwd: "/w", env: { KEY: "b-v1" } },
  ]);

  expect(spawns).toEqual({ alpha: 2, beta: 1 });
  expect([...closedGenerations]).toEqual(["alpha#1"]);
  expect(httpHandshakeCount).toBe(1); // HTTP header rotated in place with zero reconnect
  expect((await byName.get("mcp__remote__echo")!.call({ text: "pong" })).content).toEqual([
    { type: "text", text: "pong" },
  ]);
  expect((await byName.get("mcp__alpha__whoami")!.call({})).content).toEqual([{ type: "text", text: "alpha#2:a-v2" }]);
  expect((await byName.get("mcp__beta__whoami")!.call({})).content).toEqual([{ type: "text", text: "beta#1:b-v1" }]);

  // Failed replacement on alpha rolls back cleanly, keeping alpha#2, beta#1, and http-v2 intact.
  await expect(
    opened.updateServers([
      { name: "remote", type: "http", url: baseFixture.url, headers: { Authorization: "Bearer http-v3" } },
      {
        name: "alpha",
        type: "stdio",
        command: "node",
        args: ["a.js"],
        cwd: "/w",
        env: { KEY: "a-v3", FAIL_BOOT: "1" },
      },
      { name: "beta", type: "stdio", command: "node", args: ["b.js"], cwd: "/w", env: { KEY: "b-v1" } },
    ]),
  ).rejects.toMatchObject({ code: "connection", server: "alpha" });

  expect([...closedGenerations]).toEqual(["alpha#1"]);
  expect((await byName.get("mcp__remote__echo")!.call({ text: "still-v2" })).content).toEqual([
    { type: "text", text: "still-v2" },
  ]);
  expect((await byName.get("mcp__alpha__whoami")!.call({})).content).toEqual([{ type: "text", text: "alpha#2:a-v2" }]);
  expect((await byName.get("mcp__beta__whoami")!.call({})).content).toEqual([{ type: "text", text: "beta#1:b-v1" }]);

  // Changing `protocol` during live secret update is rejected as a topology change.
  await expect(
    opened.updateServers([
      {
        name: "remote",
        type: "http",
        url: baseFixture.url,
        headers: { Authorization: "Bearer http-v2" },
        protocol: "2026-07-28",
      },
      { name: "alpha", type: "stdio", command: "node", args: ["a.js"], cwd: "/w", env: { KEY: "a-v2" } },
      { name: "beta", type: "stdio", command: "node", args: ["b.js"], cwd: "/w", env: { KEY: "b-v1" } },
    ]),
  ).rejects.toMatchObject({ code: "configuration", server: "remote" });

  // Pinning `protocol: "2026-07-28"` connects cleanly over Streamable HTTP.
  const pinned = await openMcpClients(
    [
      {
        name: "remote",
        type: "http",
        url: baseFixture.url,
        headers: { Authorization: "Bearer http-v2" },
        protocol: "2026-07-28",
      },
    ],
    { fetch: rotatingHttpFetch },
  );
  try {
    expect((await pinned.tools[0]!.call({ text: "pinned-ok" })).content).toEqual([{ type: "text", text: "pinned-ok" }]);
  } finally {
    await pinned.close();
  }

  // An in-flight stdio tool call on alpha#2 drains cleanly without AbortError when updateServers swaps to alpha#3,
  // while concurrent new calls immediately route to alpha#3.
  const enteredHold = new Promise<void>((resolveEntered) => {
    holdStarted = resolveEntered;
  });
  const inFlightCall = byName.get("mcp__alpha__slow_hold")!.call({});
  try {
    await enteredHold;

    let committed = false;
    const updatePromise = opened.updateServers(
      [
        { name: "remote", type: "http", url: baseFixture.url, headers: { Authorization: "Bearer http-v2" } },
        { name: "alpha", type: "stdio", command: "node", args: ["a.js"], cwd: "/w", env: { KEY: "a-v4" } },
        { name: "beta", type: "stdio", command: "node", args: ["b.js"], cwd: "/w", env: { KEY: "b-v1" } },
      ],
      {
        onCommit: () => {
          committed = true;
        },
      },
    );

    while (!committed) {
      await new Promise((r) => setTimeout(r, 5));
    }
    // alpha#2 is still retiring (not closed yet!) while new calls already reach alpha#4 (after failed alpha#3)!
    expect([...closedGenerations]).toEqual(["alpha#1"]);
    expect((await byName.get("mcp__alpha__whoami")!.call({})).content).toEqual([
      { type: "text", text: "alpha#4:a-v4" },
    ]);

    releaseHold?.();
    expect((await inFlightCall).content).toEqual([{ type: "text", text: "held:alpha#2:a-v2" }]);
    await updatePromise;
    expect([...closedGenerations]).toEqual(["alpha#1", "alpha#2"]);
  } finally {
    releaseHold?.();
    await inFlightCall.catch(() => {});
  }

  for (const s of serverHandles) await s.close().catch(() => {});
});
