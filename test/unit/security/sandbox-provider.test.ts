/**
 * Orthogonal `SandboxProvider` contract, async local OS probe caching, canonical protected-path confinement
 * across symlinked roots, cross-harness (`pi-durable` & `dsh`) workspace/read-only/off isolation, and
 * remote `SandboxProvider` conformance across both server harnesses.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { openAgent } from "@fastagent-sh/fastagent";
import { collectStageableFiles } from "@fastagent-sh/fastagent/harness";
import {
  parseSandboxSetting,
  parseSandboxSpec,
  resolveHarnessSelection,
} from "../../../packages/fastagent/src/harnesses/config.ts";
import { resolveSandboxProvider } from "../../../packages/fastagent/src/harnesses/sandbox-loader.ts";
import {
  SandboxError,
  createLocalSandboxProvider,
  isProtectedPath,
  resolveConfinedPath,
  type SpawnCommandFn,
} from "@fastagent-sh/fastagent/harness";
import {
  buildBwrapArgs,
  buildLandlockArgs,
  buildSeatbeltArgs,
  clearLocalSandboxProbeCacheForTest,
} from "../../../packages/fastagent/src/harnesses/sandbox-local.ts";
import { SandboxedExecutionEnv } from "../../../packages/fastagent/src/harnesses/pi-durable/execution-env.ts";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { openDshAgent } from "@fastagent-sh/harness-dsh";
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
      protectedPaths: [join(workdir, ".state"), join(workdir, ".fastagent")],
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
      // Non-existent protectedPaths under a symlinked parent (e.g. /var -> /private/var) still canonicalize cleanly.
      const canonicalWorkdir = realpathSync(workdir);
      expect(sbpl).toContain(`(subpath ${JSON.stringify(join(canonicalWorkdir, ".state"))})`);
      expect(sbpl).toContain(`(subpath ${JSON.stringify(join(canonicalWorkdir, ".fastagent"))})`);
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

  it("canonicalizes protectedPaths across symlinked parent directories whether or not the protected dir exists yet", () => {
    const parent = freshDir("fa-sbx-symlink-root-");
    const realWorkdir = join(parent, "real-work");
    const linkedWorkdir = join(parent, "linked-work");
    mkdirSync(realWorkdir, { recursive: true });
    symlinkSync(realWorkdir, linkedWorkdir);

    // Case 1: non-existent .fastagent under symlinked workdir in workspace mode.
    const confinedFastagent = resolveConfinedPath(linkedWorkdir, ".fastagent/evil.txt");
    expect(isProtectedPath(confinedFastagent, [join(linkedWorkdir, ".fastagent")])).toBe(true);

    // Case 2: existing .state under symlinked workdir accessed via uncanonicalized path in sandbox: "off" mode.
    mkdirSync(join(realWorkdir, ".state"), { recursive: true });
    expect(isProtectedPath(join(linkedWorkdir, ".state", "agent.sqlite"), [join(linkedWorkdir, ".state")])).toBe(true);

    // Seatbelt profile emits canonical realpath for both workdir and non-existent .fastagent.
    const sbpl = buildSeatbeltArgs({
      mode: "workspace",
      workdir: linkedWorkdir,
      protectedPaths: [join(linkedWorkdir, ".fastagent")],
    })[1]!;
    expect(sbpl).toContain(`(subpath ${JSON.stringify(join(realpathSync(realWorkdir), ".fastagent"))})`);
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

  it("parses unified sandbox specs/objects, rejects contradictory combinations, and formats pnpm/yarn install hints", async () => {
    expect(parseSandboxSpec("off")).toEqual({ mode: "off" });
    expect(parseSandboxSpec("workspace")).toEqual({ mode: "workspace" });
    expect(parseSandboxSpec("local")).toEqual({ mode: "workspace" });
    expect(parseSandboxSpec("local:workspace")).toEqual({ mode: "workspace" });
    expect(parseSandboxSpec("read-only")).toEqual({ mode: "read-only" });
    expect(parseSandboxSpec("local:read-only")).toEqual({ mode: "read-only" });
    expect(parseSandboxSpec("e2b")).toEqual({ mode: "workspace", providerName: "e2b" });
    expect(parseSandboxSpec("e2b:workspace")).toEqual({ mode: "workspace", providerName: "e2b" });
    expect(parseSandboxSpec("vercel:read-only")).toEqual({ mode: "read-only", providerName: "vercel" });

    expect(() => parseSandboxSpec("off:read-only")).toThrow(/invalid sandbox provider/);
    expect(() => parseSandboxSpec("e2b:off")).toThrow(/mode after ":" must be "workspace" or "read-only"/);
    expect(() => parseSandboxSpec("workspace:read-only")).toThrow(/invalid sandbox provider/);
    expect(() => parseSandboxSpec("Bad_Name")).toThrow(/invalid sandbox provider/);
    expect(() => parseSandboxSetting({ mode: "off" })).toThrow(/use sandbox: "off"/);
    expect(() => parseSandboxSetting({ provider: "local", options: { timeoutMs: 1000 } })).toThrow(
      /requires a named cloud sandbox provider/,
    );
    expect(() => parseSandboxSetting({ provider: createSandboxDouble(), options: { timeoutMs: 1000 } })).toThrow(
      /cannot be combined with a pre-built SandboxProvider instance/,
    );

    expect(parseSandboxSetting({ provider: "e2b", mode: "read-only", options: { template: "node-22" } })).toEqual({
      mode: "read-only",
      providerName: "e2b",
      providerOptions: { template: "node-22" },
    });

    // Single-slot precedence: CLI/env override cleanly replaces config.sandbox in both directions.
    expect(resolveHarnessSelection({ sandbox: "off" }, { sandbox: "e2b:read-only" }, {})).toMatchObject({
      harness: "pi-durable",
      sandbox: "read-only",
      sandboxProvider: "e2b",
    });
    expect(resolveHarnessSelection({ sandbox: "e2b" }, { sandbox: "off" }, {})).toEqual({
      harness: "pi-durable",
      sandbox: "off",
    });

    // Package-manager-aware missing package hint (pnpm project -> `pnpm add ...`)
    const pnpmDir = freshDir("fa-sandbox-pnpm-hint-");
    writeFileSync(join(pnpmDir, "package.json"), JSON.stringify({ name: "pnpm-agent", type: "module" }));
    writeFileSync(join(pnpmDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    await expect(
      resolveSandboxProvider("e2b", pnpmDir, undefined, () => {
        const err = new Error("missing") as NodeJS.ErrnoException;
        err.code = "ERR_MODULE_NOT_FOUND";
        throw err;
      }),
    ).rejects.toThrow(/pnpm add e2b/);
  });

  it('bare AAIF directories default to full codingTools and sandbox: "off" (auto-"workspace" when a SandboxProvider is passed)', async () => {
    const bareDir = makeAgentDir({ bare: true });
    const definition = await loadSourceDefinition(bareDir);
    expect(definition.config.codingTools).toBeUndefined();

    // Default openAgent() (no sandbox option) runs with sandbox: "off" so containers and
    // unsupported hosts start cleanly with all codingTools enabled.
    const root = freshDir("fa-bare-root-");
    const defaultAgent = await openAgent(definition, { root });
    try {
      const info = await defaultAgent.info();
      expect(info.tools.map((t) => t.name)).toEqual(["read", "write", "edit", "bash"]);
    } finally {
      await defaultAgent.close();
    }

    // Passing a custom/remote SandboxProvider directly to `sandbox` defaults to "workspace", stages skills/ even
    // when host root === definition.dir, and scopes ctx.secrets strictly to the provider's declared secretNames.
    let observedMode: string | undefined;
    let observedExtras: readonly string[] | undefined;
    let observedSecrets: Readonly<Record<string, string>> | undefined;
    const baseDouble = createRemoteSandboxDouble();
    const spyingProvider = {
      name: "spy-provider",
      secretNames: ["E2B_API_KEY"] as const,
      open: async (ctx: Parameters<typeof baseDouble.open>[0]) => {
        observedMode = ctx.mode;
        observedExtras = ctx.extraReadableRoots;
        observedSecrets = ctx.secrets;
        return baseDouble.open(ctx);
      },
    };
    const remoteDefaultAgent = await openAgent(definition, {
      root: bareDir,
      sandbox: spyingProvider,
      secrets: { E2B_API_KEY: "e2b-secret-val", OPENAI_API_KEY: "must-not-leak" },
    });
    try {
      expect(observedMode).toBe("workspace");
      expect(observedExtras).toEqual([join(bareDir, "skills")]);
      expect(observedSecrets).toEqual({ E2B_API_KEY: "e2b-secret-val" });
    } finally {
      await remoteDefaultAgent.close();
    }

    // Even when no matching secret is supplied in openAgent({ secrets: {} }), ctx.secrets stays defined as `{}`
    // so cloud providers fail closed rather than falling back to ambient host process.env.
    observedSecrets = undefined;
    const emptySecretsAgent = await openAgent(definition, {
      root: bareDir,
      sandbox: spyingProvider,
      secrets: {},
    });
    try {
      expect(observedSecrets).toEqual({});
    } finally {
      await emptySecretsAgent.close();
    }
  });

  it("closes owned sandboxSession if openDshAgent fails mid-startup", async () => {
    const workdir = freshDir("fa-dsh-rollback-");
    const closeSpy = vi.fn(async () => undefined);
    const baseDouble = createSandboxDouble();
    const trackedProvider = {
      name: "tracked-rollback",
      open: async (ctx: Parameters<typeof baseDouble.open>[0]) => {
        const inner = await baseDouble.open(ctx);
        return {
          ...inner,
          close: async () => {
            await closeSpy();
            await inner.close();
          },
        };
      },
    };
    const failingStore = {
      list: async () => [],
      listSessionMetas: async () => {
        throw new Error("corrupt storage during restore");
      },
      stat: async () => undefined,
      create: async () => {
        throw new Error("unused");
      },
      open: async () => {
        throw new Error("unused");
      },
      delete: async () => {},
      flush: async () => {},
    };

    await expect(
      openDshAgent({
        name: "rollback-check",
        workdir,
        codingTools: ["read"],
        sandboxProvider: trackedProvider,
        storage: failingStore as never,
      }),
    ).rejects.toThrow("corrupt storage during restore");
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it.each(["pi-durable", "dsh"] as const)(
    "%s enforces workspace & read-only confinement, protected .state/.fastagent, extraReadableRoots, and bash isolation through SandboxProvider",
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
        sandbox: { provider: createSandboxDouble(), mode: "workspace" },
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

        // Allowed write inside workspace, refused write to protected .state, non-existent .fastagent, & outside workspace
        expect(await sendTool("write", { path: "created.txt", content: "ok" })).toMatch(/^OK:/);
        expect(readFileSync(join(root, "created.txt"), "utf8")).toBe("ok");
        expect(await sendTool("write", { path: ".state/tamper.txt", content: "bad" })).toMatch(/^ERR:[\s\S]*protected/);
        expect(await sendTool("write", { path: ".fastagent/tamper.txt", content: "bad" })).toMatch(
          /^ERR:[\s\S]*protected/,
        );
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

      // Default sandbox: "off" still protects .state even under symlinked roots (e.g. macOS /var -> /private/var)
      const offAgent = await openAgent(definition, {
        root,
        harness,
        sandbox: "off",
      });
      try {
        const session = await offAgent.sessions.create();
        const sendTool = async (tool: string, args: Record<string, unknown>) =>
          (
            await offAgent.messages.send(
              { sessionId: session.id, content: JSON.stringify({ tool, args }) },
              { wait: 15 },
            )
          ).answer?.text ?? "";
        expect(await sendTool("write", { path: ".state/corrupt-off.txt", content: "bad" })).toMatch(
          /^ERR:[\s\S]*protected/,
        );
      } finally {
        await offAgent.close();
      }

      // Read-only mode blocks write/edit/bash mutations while allowing reads
      const roAgent = await openAgent(definition, {
        root,
        harness,
        sandbox: { provider: createSandboxDouble(), mode: "read-only" },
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

  it("refuses exec() on a closed local sandbox session with SandboxError('aborted')", async () => {
    const root = mkdtempSync(join(tmpdir(), "fa-sbx-closed-"));
    tempDirs.push(root);
    const provider = createLocalSandboxProvider({
      spawnCommand: async () => ({
        exitCode: 0,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        aborted: false,
      }),
    });
    const session = await provider.open({
      instanceName: "closed-test",
      workdir: root,
      mode: "off",
      requiresShell: true,
    });
    await session.close();
    await expect(session.exec({ command: "echo hi" })).rejects.toMatchObject({
      name: "SandboxError",
      code: "aborted",
      message: "Sandbox session is closed",
    });
  });

  it("excludes .env* secret files from collectStageableFiles while keeping .env.example and source files", async () => {
    const root = mkdtempSync(join(tmpdir(), "fa-sbx-stage-env-"));
    tempDirs.push(root);
    writeFileSync(join(root, ".env"), "SECRET=1\n");
    writeFileSync(join(root, ".env.local"), "SECRET=2\n");
    writeFileSync(join(root, "prod.env"), "SECRET=3\n");
    writeFileSync(join(root, ".env.example"), "SECRET=\n");
    writeFileSync(join(root, "index.ts"), "export const ok = true;\n");
    const staged = await collectStageableFiles(root, "/workspace");
    const remotePaths = staged.map((f) => f.remotePath).toSorted();
    expect(remotePaths).toEqual(["/workspace/.env.example", "/workspace/index.ts"]);
  });

  it("SandboxedExecutionEnv.flushDir enforces FileSystem directory and abort contracts", async () => {
    const root = mkdtempSync(join(tmpdir(), "fa-sbx-flushdir-"));
    tempDirs.push(root);
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "file.txt"), "hello");
    symlinkSync(join(root, "sub"), join(root, "sub-link"));
    symlinkSync(join(root, "file.txt"), join(root, "file-link"));
    const session = await createLocalSandboxProvider().open({
      instanceName: "flushdir-test",
      workdir: root,
      mode: "off",
      requiresShell: false,
    });
    try {
      const env = new SandboxedExecutionEnv({ session, cwd: root, processEnv: {} });
      const okDir = await env.flushDir("sub", BACKGROUND_CONTEXT);
      expect(okDir.ok).toBe(true);

      const okSymlinkDir = await env.flushDir("sub-link", BACKGROUND_CONTEXT);
      expect(okSymlinkDir.ok).toBe(true);

      const notDir = await env.flushDir("file.txt", BACKGROUND_CONTEXT);
      expect(notDir.ok).toBe(false);
      if (!notDir.ok) expect(notDir.error.code).toBe("not_directory");

      const notDirSymlink = await env.flushDir("file-link", BACKGROUND_CONTEXT);
      expect(notDirSymlink.ok).toBe(false);
      if (!notDirSymlink.ok) expect(notDirSymlink.error.code).toBe("not_directory");

      const missing = await env.flushDir("does-not-exist", BACKGROUND_CONTEXT);
      expect(missing.ok).toBe(false);
      if (!missing.ok) expect(missing.error.code).toBe("not_found");

      const abortedController = new AbortController();
      abortedController.abort();
      const aborted = await env.flushDir("sub", withAbortSignal(abortedController.signal, BACKGROUND_CONTEXT));
      expect(aborted.ok).toBe(false);
      if (!aborted.ok) expect(aborted.error.code).toBe("aborted");
    } finally {
      await session.close();
    }
  });
});

// Conformance across both server harnesses over remote SandboxProvider test doubles.
agentApiConformance(
  "pi-durable over remote SandboxProvider double",
  durableSubject(undefined, { sandbox: "workspace", sandboxProvider: createRemoteSandboxDouble() }),
);

agentApiConformance(
  "dsh over remote SandboxProvider double",
  dshSubject(undefined, { sandbox: "workspace", sandboxProvider: createRemoteSandboxDouble() }),
);
