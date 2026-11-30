/**
 * Orthogonal `SandboxProvider` contract, async local OS probe caching, cross-harness (`pi-durable` & `dsh`)
 * workspace/read-only security confinement, bare-directory defaults, and `@fastagent-sh/fastagent/opensandbox`
 * Lifecycle + Execd HTTP/SSE protocol verification.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import * as Redacted from "effect/Redacted";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { openAgent } from "@fastagent-sh/fastagent";
import {
  SandboxError,
  buildBwrapArgs,
  buildLandlockArgs,
  buildSeatbeltArgs,
  clearLocalSandboxProbeCacheForTest,
  createLocalSandboxProvider,
  type SpawnCommandFn,
} from "@fastagent-sh/fastagent/harness";
import { createOpenSandboxProvider } from "@fastagent-sh/fastagent/opensandbox";
import { loadSourceDefinition } from "../../../packages/fastagent/src/harnesses/assembly.ts";
import { besideAgent } from "../../doubles/cli-run.ts";
import { createRemoteSandboxDouble, createSandboxDouble } from "../../doubles/sandbox-double.ts";
import { agentApiConformance } from "../../harnesses/agent-api-conformance.ts";
import { dshSubject } from "../../harnesses/dsh-subject.ts";
import { durableSubject } from "../../harnesses/durable-subject.ts";

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  clearLocalSandboxProbeCacheForTest();
});

function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("local OS SandboxProvider: symmetric async probing and argv confinement", () => {
  it("probes macOS Seatbelt asynchronously and fails closed when sandbox-exec rejects the profile", async () => {
    const workdir = freshDir("fa-sbx-darwin-");
    const calls: Array<{ program: string; args: readonly string[] }> = [];
    const spawnOk: SpawnCommandFn = async (req) => {
      calls.push({ program: req.program, args: req.args });
      return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: "" };
    };
    const provider = createLocalSandboxProvider({ platform: "darwin", spawnCommand: spawnOk });
    const session = await provider.open({
      instanceName: "darwin-ok",
      workdir,
      mode: "workspace",
      protectedPaths: [join(workdir, ".state")],
      requiresShell: true,
    });
    try {
      expect(calls).toHaveLength(1);
      expect(calls[0]!.program).toBe("/usr/bin/sandbox-exec");
      expect(calls[0]!.args).toContain("-p");
      expect(calls[0]!.args.at(-1)).toBe("/usr/bin/true");

      await session.exec({ command: "echo ok", env: { FOO: "bar" } });
      expect(calls).toHaveLength(2);
      expect(calls[1]!.program).toBe("/usr/bin/sandbox-exec");
      const sbpl = calls[1]!.args[1]!;
      expect(sbpl).toContain("(deny file-write*)");
      expect(sbpl).toContain(`(subpath ${JSON.stringify(join(workdir, ".state"))})`);
    } finally {
      await session.close();
    }

    const spawnDeny: SpawnCommandFn = async () => ({
      exitCode: 71,
      signal: null,
      timedOut: false,
      aborted: false,
      stderr: "sandbox-exec: sandbox_apply: Operation not permitted\n",
    });
    const brokenDarwin = createLocalSandboxProvider({ platform: "darwin", spawnCommand: spawnDeny });
    await expect(
      brokenDarwin.open({
        instanceName: "darwin-nested-deny",
        workdir,
        mode: "read-only",
        requiresShell: true,
      }),
    ).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringMatching(/macOS Seatbelt.*sandbox_apply: Operation not permitted/),
    });
  });

  it("falls back cleanly across Linux bwrap -> landlock-run and classifies runner failures", async () => {
    const workdir = freshDir("fa-sbx-linux-");
    const probed: string[] = [];
    const fallbackSpawn: SpawnCommandFn = async (req) => {
      probed.push(req.program);
      if (req.program === "bwrap") {
        return { exitCode: 1, signal: null, timedOut: false, aborted: false, stderr: "bwrap: Operation not permitted" };
      }
      if (req.program === "landlock-run" && req.args.includes("--probe")) {
        return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: "" };
      }
      return {
        exitCode: 125,
        signal: null,
        timedOut: false,
        aborted: false,
        stderr: "landlock-run: restrict_self failed: 1\n",
      };
    };

    const provider = createLocalSandboxProvider({ platform: "linux", spawnCommand: fallbackSpawn });
    const session = await provider.open({
      instanceName: "linux-fallback",
      workdir,
      mode: "read-only",
      requiresShell: true,
    });
    try {
      expect(probed).toEqual(["bwrap", "landlock-run"]);
      await expect(session.exec({ command: "echo hi" })).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof SandboxError && err.code === "unavailable" && err.message.includes("SANDBOX_UNAVAILABLE"),
      );
    } finally {
      await session.close();
    }

    const bothMissing = createLocalSandboxProvider({
      platform: "linux",
      spawnCommand: async (req) => ({
        exitCode: null,
        signal: null,
        timedOut: false,
        aborted: false,
        stderr: "",
        spawnError: new Error(`spawn ${req.program} ENOENT`),
      }),
    });
    await expect(
      bothMissing.open({ instanceName: "linux-none", workdir, mode: "workspace", requiresShell: true }),
    ).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringMatching(/neither bwrap nor landlock-run is usable/),
    });

    // Verify pure profile builders include workspace / read-only / protected paths as expected.
    expect(buildSeatbeltArgs({ mode: "read-only", workdir })[1]).not.toContain(workdir);
    expect(buildBwrapArgs({ mode: "workspace", workdir })).toContain("--tmpfs");
    expect(buildBwrapArgs({ mode: "read-only", workdir })).not.toContain("--tmpfs");
    expect(buildLandlockArgs({ mode: "read-only", workdir })).toEqual(["--ro", "/", "--rw", "/dev/null"]);
    expect(buildLandlockArgs({ mode: "workspace", workdir })).toContain("--rw");
  });
});

describe("cross-harness orthogonal sandboxing (pi-durable & dsh)", () => {
  const makeAgentDir = (opts: {
    readonly codingTools?: unknown;
    readonly sandbox?: string;
    readonly bare?: boolean;
  }) => {
    const dir = freshDir("fa-ortho-agent-");
    mkdirSync(join(dir, "skills", "triage"), { recursive: true });
    writeFileSync(
      join(dir, "skills", "triage", "SKILL.md"),
      "---\nname: triage\ndescription: Triage alerts.\n---\nCheck logs first.\n",
    );
    writeFileSync(join(dir, "AGENTS.md"), "Follow security rules.\n");
    if (!opts.bare) {
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "ortho-agent", type: "module" }));
      writeFileSync(
        join(dir, "fastagent.config.ts"),
        `import { createFauxCore, createProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { defineAgent } from "@fastagent-sh/fastagent";
const core = createFauxCore({ provider: "ortho", api: "ortho" });
const stream = (...args) => {
  const last = args[1].messages.at(-1);
  if (last?.role === "toolResult") {
    const text = Array.isArray(last.content) ? (last.content[0]?.text ?? "") : String(last.content);
    core.appendResponses([fauxAssistantMessage((last.isError ? "ERR:" : "OK:") + text)]);
  } else {
    const raw = typeof last?.content === "string"
      ? last.content
      : Array.isArray(last?.content)
        ? last.content.map((p) => (p && typeof p === "object" && "text" in p ? p.text : "")).join("")
        : "";
    const parsed = JSON.parse(raw);
    core.appendResponses([fauxAssistantMessage([fauxToolCall(parsed.tool, parsed.args)], { stopReason: "toolUse" })]);
  }
  return core.streamSimple(...args);
};
export default defineAgent({
  model: "ortho/" + core.getModel().id,
  ${opts.sandbox === undefined ? "" : `sandbox: ${JSON.stringify(opts.sandbox)},`}
  ${opts.codingTools === undefined ? "" : `codingTools: ${JSON.stringify(opts.codingTools)},`}
  providers: [
    createProvider({
      id: "ortho",
      auth: { apiKey: { name: "ORTHO", resolve: async () => ({ auth: {} }) } },
      models: core.models,
      api: { stream, streamSimple: stream },
    }),
  ],
});
`,
      );
    }
    return dir;
  };

  it('bare AAIF directories default to full codingTools and sandbox: "off" (auto-"workspace" when sandboxProvider is injected)', async () => {
    const bareDir = makeAgentDir({ bare: true });
    const definition = await loadSourceDefinition(bareDir);
    expect(definition.config.codingTools).toBeUndefined();

    // Default openAgent() (no sandbox option, no sandboxProvider) runs with sandbox: "off" so containers and
    // unsupported hosts start cleanly with all codingTools enabled.
    const root = freshDir("fa-bare-root-");
    const defaultAgent = await openAgent(definition, { root });
    try {
      const info = await defaultAgent.info();
      expect(info.tools.map((t) => t.name)).toEqual(["read", "write", "edit", "bash"]);
    } finally {
      await defaultAgent.close();
    }

    // Passing a custom/remote sandboxProvider without an explicit sandbox defaults to "workspace" (enforcing confinement).
    let observedMode: string | undefined;
    const baseDouble = createSandboxDouble();
    const spyingProvider = {
      name: "spy-provider",
      open: async (ctx: Parameters<typeof baseDouble.open>[0]) => {
        observedMode = ctx.mode;
        return baseDouble.open(ctx);
      },
    };
    const remoteDefaultAgent = await openAgent(definition, {
      root,
      sandboxProvider: spyingProvider,
    });
    try {
      expect(observedMode).toBe("workspace");
    } finally {
      await remoteDefaultAgent.close();
    }
  });

  it.each(["pi-durable", "dsh"] as const)(
    "%s enforces workspace & read-only confinement, protected .state, extraReadableRoots, and bash isolation through SandboxProvider",
    async (harness) => {
      const agentDir = makeAgentDir({ codingTools: ["read", "write", "edit", "bash"] });
      const definition = await loadSourceDefinition(agentDir);
      const root = freshDir(`fa-ortho-${harness}-ws-`);
      writeFileSync(join(root, "note.txt"), "hello world\n");

      const outsideFile = besideAgent(root, "outside-secret.txt");
      tempDirs.push(join(outsideFile, ".."));
      writeFileSync(outsideFile, "TOP_SECRET_VALUE");
      symlinkSync(outsideFile, join(root, "symlink-escape.txt"));

      const wsAgent = await openAgent(definition, {
        root,
        harness,
        sandbox: "workspace",
        sandboxProvider: createSandboxDouble(),
      });
      try {
        const session = await wsAgent.sessions.create();
        const sendTool = async (tool: string, args: Record<string, unknown>) =>
          (
            await wsAgent.messages.send(
              { sessionId: session.id, content: JSON.stringify({ tool, args }) },
              { wait: 15 },
            )
          ).answer?.text ?? "";

        // Allowed read inside workspace & external definition skills/
        expect(await sendTool("read", { path: "note.txt" })).toContain("hello world");
        expect(await sendTool("read", { path: join(agentDir, "skills", "triage", "SKILL.md") })).toContain(
          "Check logs first.",
        );

        // Refused reads outside workspace & symlink escape
        expect(await sendTool("read", { path: outsideFile })).toMatch(/^ERR:[\s\S]*Path escapes workspace/);
        expect(await sendTool("read", { path: "symlink-escape.txt" })).toMatch(/^ERR:[\s\S]*Path escapes workspace/);
        expect(await sendTool("read", { path: join(agentDir, "AGENTS.md") })).toMatch(
          /^ERR:[\s\S]*Path escapes workspace/,
        );

        // Allowed write inside workspace, refused write to protected .state & outside workspace
        expect(await sendTool("write", { path: "created.txt", content: "ok" })).toMatch(/^OK:/);
        expect(readFileSync(join(root, "created.txt"), "utf8")).toBe("ok");
        expect(await sendTool("write", { path: ".state/tamper.txt", content: "bad" })).toMatch(/^ERR:[\s\S]*protected/);
        expect(await sendTool("write", { path: "../escaped.txt", content: "bad" })).toMatch(
          /^ERR:[\s\S]*Path escapes workspace/,
        );

        // Bash executes confined inside workspace and cannot write outside workspace
        expect(await sendTool("bash", { command: 'printf "from-sh" > sh.txt && cat sh.txt' })).toContain("from-sh");
        expect(readFileSync(join(root, "sh.txt"), "utf8")).toBe("from-sh");
        const bashEscapeTarget = besideAgent(root, "bash-escape.txt");
        expect(await sendTool("bash", { command: `printf "no" > "${bashEscapeTarget}"` })).toMatch(/^ERR:/);
        expect(existsSync(bashEscapeTarget)).toBe(false);
      } finally {
        await wsAgent.close();
      }

      // Read-only mode blocks write/edit/bash mutations while allowing reads
      const roAgent = await openAgent(definition, {
        root,
        harness,
        sandbox: "read-only",
        sandboxProvider: createSandboxDouble(),
      });
      try {
        const session = await roAgent.sessions.create();
        const sendTool = async (tool: string, args: Record<string, unknown>) =>
          (
            await roAgent.messages.send(
              { sessionId: session.id, content: JSON.stringify({ tool, args }) },
              { wait: 15 },
            )
          ).answer?.text ?? "";

        expect(await sendTool("read", { path: "note.txt" })).toContain("hello world");
        expect(await sendTool("write", { path: "blocked.txt", content: "no" })).toMatch(/^ERR:[\s\S]*read-only/);
        expect(existsSync(join(root, "blocked.txt"))).toBe(false);
        expect(await sendTool("bash", { command: 'printf "no" > ro-blocked.txt' })).toMatch(/^ERR:/);
        expect(existsSync(join(root, "ro-blocked.txt"))).toBe(false);
      } finally {
        await roAgent.close();
      }
    },
  );
});

describe("@fastagent-sh/fastagent/opensandbox: Lifecycle + Execd HTTP/SSE contract", () => {
  interface MockServerHandle {
    readonly lifecycleUrl: string;
    readonly execdUrl: string;
    readonly requests: Array<{
      readonly method: string;
      readonly url: string;
      readonly headers: Record<string, string | string[] | undefined>;
    }>;
    readonly files: Map<string, { readonly content: Uint8Array; readonly type: "file" | "directory" | "symlink" }>;
    readonly receivedCommandEnvs: Array<Record<string, string>>;
    readonly interruptedIds: string[];
    readonly lifecycleActions: string[];
    close(): Promise<void>;
  }

  async function startMockOpenSandboxServer(opts: {
    readonly apiKey: string;
    readonly accessToken: string;
    readonly startPaused?: boolean;
  }): Promise<MockServerHandle> {
    const requests: MockServerHandle["requests"] = [];
    const files = new Map<string, { readonly content: Uint8Array; readonly type: "file" | "directory" | "symlink" }>();
    files.set("/", { content: new Uint8Array(0), type: "directory" });
    files.set("/workspace", { content: new Uint8Array(0), type: "directory" });
    const receivedCommandEnvs: Array<Record<string, string>> = [];
    const interruptedIds: string[] = [];
    const lifecycleActions: string[] = [];
    let sandboxState = opts.startPaused ? "Paused" : "Pending";
    let pollCount = 0;

    const readBody = (req: IncomingMessage): Promise<Buffer> =>
      new Promise((resolveBody, rejectBody) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => resolveBody(Buffer.concat(chunks)));
        req.on("error", rejectBody);
      });

    const json = (res: ServerResponse, status: number, payload: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };

    const server = createServer(async (req, res) => {
      const fullUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      requests.push({ method: req.method ?? "GET", url: fullUrl.pathname + fullUrl.search, headers: req.headers });

      // Lifecycle API under /v1
      if (fullUrl.pathname.startsWith("/v1/")) {
        if (req.headers["open-sandbox-api-key"] !== opts.apiKey) {
          return json(res, 401, { code: "UNAUTHORIZED", message: "invalid api key" });
        }
        if (req.method === "POST" && fullUrl.pathname === "/v1/sandboxes") {
          lifecycleActions.push("create");
          return json(res, 202, { id: "sbx_test_01", status: { state: sandboxState } });
        }
        if (req.method === "GET" && fullUrl.pathname === "/v1/sandboxes/sbx_test_01") {
          pollCount++;
          if (sandboxState === "Pending" && pollCount >= 2) sandboxState = "Running";
          return json(res, 200, { id: "sbx_test_01", status: { state: sandboxState } });
        }
        if (req.method === "POST" && fullUrl.pathname === "/v1/sandboxes/sbx_test_01/resume") {
          lifecycleActions.push("resume");
          sandboxState = "Running";
          res.writeHead(202);
          return res.end();
        }
        if (req.method === "GET" && fullUrl.pathname === "/v1/sandboxes/sbx_test_01/endpoints/44772") {
          const addr = server.address();
          const port = typeof addr === "object" && addr ? addr.port : 0;
          return json(res, 200, {
            endpoint: `127.0.0.1:${port}/execd`,
            headers: { "X-Gateway-Route": "sbx_test_01" },
          });
        }
        if (req.method === "POST" && fullUrl.pathname === "/v1/sandboxes/sbx_test_01/renew-expiration") {
          lifecycleActions.push("renew");
          return json(res, 200, { expiresAt: new Date(Date.now() + 60_000).toISOString() });
        }
        if (req.method === "POST" && fullUrl.pathname === "/v1/sandboxes/sbx_test_01/pause") {
          lifecycleActions.push("pause");
          sandboxState = "Paused";
          res.writeHead(202);
          return res.end();
        }
        if (req.method === "DELETE" && fullUrl.pathname === "/v1/sandboxes/sbx_test_01") {
          lifecycleActions.push("delete");
          sandboxState = "Terminated";
          res.writeHead(204);
          return res.end();
        }
        return json(res, 404, { code: "NOT_FOUND", message: "not found" });
      }

      // Execd API under /execd
      if (fullUrl.pathname.startsWith("/execd")) {
        if (req.headers["x-execd-access-token"] !== opts.accessToken) {
          return json(res, 401, { code: "UNAUTHORIZED", message: "missing execd token" });
        }
        const sub = fullUrl.pathname.slice("/execd".length) || "/";
        if (req.method === "GET" && sub === "/ping") {
          res.writeHead(200);
          return res.end("ok");
        }
        if (req.method === "POST" && sub === "/directories") {
          const body = JSON.parse((await readBody(req)).toString("utf8")) as Record<string, unknown>;
          for (const dirPath of Object.keys(body)) {
            let cur = dirPath;
            while (cur && cur !== "/") {
              if (!files.has(cur)) files.set(cur, { content: new Uint8Array(0), type: "directory" });
              cur = posix.dirname(cur);
            }
          }
          res.writeHead(200);
          return res.end();
        }
        if (req.method === "POST" && sub === "/files/upload") {
          const raw = await readBody(req);
          const contentType = req.headers["content-type"] ?? "";
          const fakeReq = new Request("http://127.0.0.1/upload", {
            method: "POST",
            headers: { "content-type": contentType },
            body: raw,
          });
          const form = await fakeReq.formData();
          const metaEntry = form.get("metadata");
          const fileEntry = form.get("file");
          const metaText = typeof metaEntry === "string" ? metaEntry : await (metaEntry as Blob).text();
          const meta = JSON.parse(metaText) as { path: string };
          const bytes = new Uint8Array(await (fileEntry as Blob).arrayBuffer());
          let cur = posix.dirname(meta.path);
          while (cur && cur !== "/") {
            if (!files.has(cur)) files.set(cur, { content: new Uint8Array(0), type: "directory" });
            cur = posix.dirname(cur);
          }
          files.set(meta.path, { content: bytes, type: "file" });
          res.writeHead(200);
          return res.end();
        }
        if (req.method === "GET" && sub === "/files/info") {
          const path = fullUrl.searchParams.get("path") ?? "";
          const entry = files.get(path);
          if (!entry) return json(res, 404, { code: "NOT_FOUND", message: "missing" });
          return json(res, 200, {
            [path]: {
              path,
              type: entry.type,
              size: entry.content.byteLength,
              modified_at: "2026-01-01T00:00:00Z",
              created_at: "2026-01-01T00:00:00Z",
              owner: "root",
              group: "root",
              mode: 644,
            },
          });
        }
        if (req.method === "GET" && sub === "/files/download") {
          const path = fullUrl.searchParams.get("path") ?? "";
          const entry = files.get(path);
          if (!entry) return json(res, 404, { code: "NOT_FOUND", message: "missing" });
          const range = req.headers.range;
          if (typeof range === "string") {
            const match = /^bytes=(\d+)-(\d+)$/.exec(range);
            if (match) {
              const start = Number(match[1]);
              const end = Number(match[2]);
              const sliced = entry.content.subarray(start, end + 1);
              res.writeHead(206, { "content-type": "application/octet-stream" });
              return res.end(Buffer.from(sliced));
            }
          }
          res.writeHead(200, { "content-type": "application/octet-stream" });
          return res.end(Buffer.from(entry.content));
        }
        if (req.method === "GET" && sub === "/directories/list") {
          const dir = fullUrl.searchParams.get("path") ?? "";
          if (!files.has(dir)) return json(res, 404, { code: "NOT_FOUND", message: "missing" });
          const items = [...files.entries()]
            .filter(([p]) => p !== dir && posix.dirname(p) === dir)
            .map(([p, e]) => ({
              path: p,
              type: e.type,
              size: e.content.byteLength,
              modified_at: "2026-01-01T00:00:00Z",
              created_at: "2026-01-01T00:00:00Z",
              owner: "root",
              group: "root",
              mode: 644,
            }));
          return json(res, 200, items);
        }
        if (req.method === "POST" && sub === "/files/mv") {
          const items = JSON.parse((await readBody(req)).toString("utf8")) as Array<{ src: string; dest: string }>;
          for (const { src, dest } of items) {
            const existing = files.get(src);
            if (!existing) return json(res, 404, { code: "NOT_FOUND", message: "missing" });
            files.delete(src);
            files.set(dest, existing);
          }
          res.writeHead(200);
          return res.end();
        }
        if (req.method === "DELETE" && (sub === "/files" || sub === "/directories")) {
          const p = fullUrl.searchParams.get("path") ?? "";
          for (const key of [...files.keys()]) {
            if (key === p || key.startsWith(`${p}/`)) files.delete(key);
          }
          res.writeHead(200);
          return res.end();
        }
        if (req.method === "DELETE" && sub === "/command") {
          const id = fullUrl.searchParams.get("id") ?? "";
          interruptedIds.push(id);
          res.writeHead(200);
          return res.end();
        }
        if (req.method === "POST" && sub === "/command") {
          const payload = JSON.parse((await readBody(req)).toString("utf8")) as {
            command?: string;
            argv?: string[];
            envs?: Record<string, string>;
          };
          receivedCommandEnvs.push(payload.envs ?? {});
          res.writeHead(200, { "content-type": "text/event-stream" });
          const emit = (ev: unknown) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
          emit({ type: "init", text: "cmd-99" });

          const cmdText = payload.command ?? (payload.argv ?? []).join(" ");
          if (cmdText.includes("HANG_ABORT")) {
            // Keep open until client aborts.
            req.on("close", () => res.end());
            return;
          }
          if (cmdText.includes("TIMEOUT_CMD")) {
            emit({ type: "error", error: { ename: "CommandTimeout", evalue: "timed out" } });
            return res.end();
          }
          if (cmdText.includes("FAIL_EXIT_7")) {
            emit({ type: "stderr", text: "boom\n" });
            emit({ type: "error", error: { ename: "CommandExecError", evalue: "7", exit_code: 7 } });
            return res.end();
          }
          emit({ type: "stdout", text: `ran:${cmdText}|token=${payload.envs?.DECLARED_SECRET ?? ""}` });
          emit({ type: "execution_complete", exit_code: 0 });
          return res.end();
        }
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    return {
      lifecycleUrl: `http://127.0.0.1:${port}/v1`,
      execdUrl: `http://127.0.0.1:${port}/execd`,
      requests,
      files,
      receivedCommandEnvs,
      interruptedIds,
      lifecycleActions,
      close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
    };
  }

  it("provisions via Lifecycle API, stages extraReadableRoots, streams Execd SSE, refuses escapes/symlinks, interrupts on abort, and deletes on close", async () => {
    const mock = await startMockOpenSandboxServer({ apiKey: "osb-key-1", accessToken: "execd-tok-1" });
    const hostSkills = freshDir("fa-osb-skills-");
    mkdirSync(join(hostSkills, "runbook"), { recursive: true });
    writeFileSync(join(hostSkills, "runbook", "SKILL.md"), "---\nname: runbook\ndescription: Runbook.\n---\nStep 1.\n");

    const provider = createOpenSandboxProvider({
      lifecycleUrl: mock.lifecycleUrl,
      apiKey: Redacted.make("osb-key-1"),
      accessToken: () => Redacted.make("execd-tok-1"),
      pollIntervalMs: 5,
      create: {
        image: { uri: "ubuntu:24.04" },
        timeout: 600,
      },
    });

    const session = await provider.open({
      instanceName: "tenant-acme",
      workdir: "/host/never-used-directly",
      mode: "workspace",
      extraReadableRoots: [hostSkills],
      requiresShell: true,
    });

    try {
      expect(session.workdir).toBe("/workspace");
      expect(mock.lifecycleActions).toEqual(["create"]);

      // Upload, stat, full + ranged download, list, rename, remove.
      await session.writeBytes("src/app.txt", "0123456789");
      expect(new TextDecoder().decode(await session.readBytes("src/app.txt"))).toBe("0123456789");
      expect(new TextDecoder().decode(await session.readBytes("src/app.txt", { offset: 2, length: 4 }))).toBe("2345");
      expect((await session.listDir("src")).map((e) => e.name)).toEqual(["app.txt"]);
      await session.rename("src/app.txt", "src/renamed.txt");
      expect(await session.stat("src/app.txt")).toBeUndefined();
      expect((await session.stat("src/renamed.txt"))?.size).toBe(10);

      // Extra readable skill staged to remote read-only slot and readable via its host path.
      const stagedSkill = await session.readBytes(join(hostSkills, "runbook", "SKILL.md"));
      expect(new TextDecoder().decode(stagedSkill)).toContain("Step 1.");

      // Confined remote path escapes, protected paths, and remote symlinks are refused.
      await expect(session.readBytes("/etc/passwd")).rejects.toSatisfy(
        (err: unknown) => err instanceof SandboxError && err.code === "permission_denied",
      );
      await expect(session.writeBytes(".state/agent.sqlite", "tamper")).rejects.toSatisfy(
        (err: unknown) => err instanceof SandboxError && err.code === "permission_denied",
      );
      mock.files.set("/workspace/evil-link", { content: new Uint8Array(0), type: "symlink" });
      await expect(session.readBytes("evil-link")).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof SandboxError && err.code === "permission_denied" && err.message.includes("symbolic link"),
      );

      // SSE command execution forwards only explicit env (never host secrets), handles exit codes & timeouts.
      let stdout = "";
      const okRes = await session.exec({
        command: "hello",
        env: { DECLARED_SECRET: "safe-42" },
        onOutput: ({ stream, text }) => {
          if (stream === "stdout") stdout += text;
        },
      });
      expect(okRes.exitCode).toBe(0);
      expect(stdout).toBe("ran:hello|token=safe-42");
      expect(mock.receivedCommandEnvs.at(-1)).toEqual({ DECLARED_SECRET: "safe-42" });

      let stderr = "";
      const failRes = await session.exec({
        command: "FAIL_EXIT_7",
        onOutput: ({ stream, text }) => {
          if (stream === "stderr") stderr += text;
        },
      });
      expect(failRes.exitCode).toBe(7);
      expect(stderr).toBe("boom\n");

      await expect(session.exec({ command: "TIMEOUT_CMD", timeoutMs: 200 })).rejects.toSatisfy(
        (err: unknown) => err instanceof SandboxError && err.code === "timeout",
      );

      // AbortSignal sends DELETE /command?id=cmd-99 to interrupt the remote process.
      const abortCtrl = new AbortController();
      setTimeout(() => abortCtrl.abort(), 30);
      await expect(session.exec({ command: "HANG_ABORT", signal: abortCtrl.signal })).rejects.toSatisfy(
        (err: unknown) => err instanceof SandboxError && err.code === "aborted",
      );
      await vi.waitFor(() => expect(mock.interruptedIds).toContain("cmd-99"));

      await session.remove("src/renamed.txt");
      expect(await session.stat("src/renamed.txt")).toBeUndefined();
    } finally {
      await session.close();
      await mock.close();
    }
    expect(mock.lifecycleActions).toEqual(["create", "delete"]);
  });

  it('resumes a Paused existing sandbox and pauses instead of deleting when onClose: "pause"', async () => {
    const mock = await startMockOpenSandboxServer({
      apiKey: "osb-key-2",
      accessToken: "execd-tok-2",
      startPaused: true,
    });
    const provider = createOpenSandboxProvider({
      lifecycleUrl: mock.lifecycleUrl,
      apiKey: "osb-key-2",
      accessToken: "execd-tok-2",
      sandboxId: "sbx_test_01",
      pollIntervalMs: 5,
      onClose: "pause",
    });

    const session = await provider.open({
      instanceName: "resumed-tenant",
      workdir: "/ignored",
      mode: "read-only",
      requiresShell: false,
    });
    try {
      expect(mock.lifecycleActions).toEqual(["resume"]);
      await expect(session.writeBytes("denied.txt", "x")).rejects.toSatisfy(
        (err: unknown) => err instanceof SandboxError && err.code === "permission_denied",
      );
    } finally {
      await session.close();
      await mock.close();
    }
    // Attached existing sandboxes are not deleted/paused by close() unless provisioned by this session.
    expect(mock.lifecycleActions).toEqual(["resume"]);
  });

  it.each(["pi-durable", "dsh"] as const)(
    "runs %s openAgent end-to-end over @fastagent-sh/fastagent/opensandbox without host secret leakage",
    async (harness) => {
      const mock = await startMockOpenSandboxServer({ apiKey: "k", accessToken: "t" });
      const agentDir = freshDir(`fa-osb-e2e-${harness}-`);
      const root = freshDir(`fa-osb-e2e-root-${harness}-`);
      writeFileSync(join(agentDir, "package.json"), JSON.stringify({ name: "osb-e2e", type: "module" }));
      writeFileSync(join(agentDir, "SYSTEM.md"), "Remote sandbox agent.\n");
      writeFileSync(
        join(agentDir, "fastagent.config.ts"),
        `import { createFauxCore, createProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { defineAgent } from "@fastagent-sh/fastagent";
const core = createFauxCore({ provider: "osb", api: "osb" });
let step = 0;
const stream = (...args) => {
  const last = args[1].messages.at(-1);
  if (last?.role === "toolResult") {
    const text = Array.isArray(last.content) ? (last.content[0]?.text ?? "") : String(last.content);
    if (step === 1) {
      step = 2;
      core.appendResponses([fauxAssistantMessage([fauxToolCall("read", { path: "remote.txt" })], { stopReason: "toolUse" })]);
    } else if (step === 2) {
      step = 3;
      core.appendResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "check-env" })], { stopReason: "toolUse" })]);
    } else {
      core.appendResponses([fauxAssistantMessage("FINAL:" + text)]);
    }
  } else {
    step = 1;
    core.appendResponses([fauxAssistantMessage([fauxToolCall("write", { path: "remote.txt", content: "in-microvm" })], { stopReason: "toolUse" })]);
  }
  return core.streamSimple(...args);
};
export default defineAgent({
  model: "osb/" + core.getModel().id,
  codingTools: ["read", "write", "bash"],
  providers: [
    createProvider({
      id: "osb",
      auth: { apiKey: { name: "OSB", resolve: async () => ({ auth: {} }) } },
      models: core.models,
      api: { stream, streamSimple: stream },
    }),
  ],
});
`,
      );

      const definition = await loadSourceDefinition(agentDir);
      const agent = await openAgent(definition, {
        root,
        harness,
        sandbox: "workspace",
        secrets: { UNDECLARED_HOST_SECRET: "never-send-to-sandbox" },
        sandboxProvider: createOpenSandboxProvider({
          execdUrl: mock.execdUrl,
          accessToken: "t",
        }),
      });
      try {
        const session = await agent.sessions.create();
        const reply = await agent.messages.send({ sessionId: session.id, content: "run remote flow" }, { wait: 15 });
        expect(reply.status).toBe("completed");
        expect(reply.answer?.text).toContain("ran:check-env");
        expect(new TextDecoder().decode(mock.files.get("/workspace/remote.txt")!.content)).toBe("in-microvm");
        expect(existsSync(join(root, "remote.txt"))).toBe(false);
        expect(mock.receivedCommandEnvs.at(-1)?.UNDECLARED_HOST_SECRET).toBeUndefined();
      } finally {
        await agent.close();
        await mock.close();
      }
    },
  );
});

// Conformance across both server harnesses over local and remote SandboxProvider test doubles.
agentApiConformance(
  "pi-durable over remote SandboxProvider double",
  durableSubject(undefined, { sandbox: "workspace", sandboxProvider: createRemoteSandboxDouble() }),
);

agentApiConformance(
  "dsh over remote SandboxProvider double",
  dshSubject(undefined, { sandbox: "workspace", sandboxProvider: createRemoteSandboxDouble() }),
);
