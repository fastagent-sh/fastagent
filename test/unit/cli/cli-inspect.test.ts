import { describe, expect, it } from "vitest";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { SessionId, type Tokens } from "../../../packages/client/src/agent-api.ts";
import { parseSessionSnapshot } from "../../../packages/fastagent/src/cli/session-snapshot.ts";
import { agentWorkspace, runInProcess, withRepoModules } from "../../doubles/cli-run.ts";
import { scriptedAgent } from "../../doubles/scripted-agent.ts";
import { KEY, served } from "../../harnesses/http-subject.ts";
import { openSource } from "../../harnesses/open-source.ts";

/** What `info` runs with: no model from this machine's shell. */
const withoutModel = (): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  delete env.FASTAGENT_MODEL;
  return env;
};

describe("cli: info", () => {
  it("info reports what the directory builds into as JSON, read-only (no state root)", async () => {
    const dir = await agentWorkspace("fa-info-", {
      "skills/greet/SKILL.md":
        "---\nname: greet\ndescription: Greet warmly.\nlicense: MIT\ncompatibility: Node 22+\nmetadata:\n  owner: platform\nallowed-tools: lookup\n---\nHi.\n",
      "skills/bad/SKILL.md": "---\nname: bad\n---\nno description.\n", // malformed: skipped
      "src/tools/lookup.mjs":
        'export default { name: "lookup", description: "Lookup", parameters: { type: "object" }, async execute() { return {}; } };\n',
    });
    await writeFile(join(dir, "AGENTS.md"), "You are terse.\n");
    const { code, stdout } = await runInProcess(["-C", dir, "info", "--json"], undefined, withoutModel());
    expect(code).toBe(0); // an unset model is reported, not fatal
    const info = JSON.parse(stdout);
    expect(info.model).toBeNull();
    expect(info).toMatchObject({
      starters: [],
      agent: { name: expect.any(String), description: null },
    });
    expect(info.harness).toBe("pi-durable");
    expect(info.sandbox).toBe("off");
    expect(info.codingTools).toEqual(["read", "write", "edit", "bash"]);
    expect(info.tools).toEqual(["lookup"]);
    expect(info.skills).toEqual([
      {
        name: "greet",
        description: "Greet warmly.",
        license: "MIT",
        compatibility: "Node 22+",
        metadata: { owner: "platform" },
        allowedTools: ["lookup"],
        disableModelInvocation: false,
      },
    ]);
    expect(info.skillWarnings).toEqual([
      'skills/bad/SKILL.md: "description" must be a text of at most 1024 characters',
    ]);
    expect(info.commands.map((command: { name: string }) => command.name)).toEqual(["skill:greet"]);
    await expect(stat(join(dir, ".state"))).rejects.toMatchObject({ code: "ENOENT" }); // read-only: never creates the state root

    // When all skills are invalid, human-readable info still prints skills: (none) above the indented warning.
    const onlyBadSkills = await agentWorkspace("fa-info-only-bad-skill-", {
      "skills/bad/SKILL.md": "---\nname: bad\n---\nno description.\n",
    });
    const humanBad = await runInProcess(["-C", onlyBadSkills, "info"], undefined, withoutModel());
    expect(humanBad.code, humanBad.stderr).toBe(0);
    expect(humanBad.stdout).toMatch(/skills:\s+\(none\)\n\s+⚠ skills\/bad\/SKILL\.md:/);
  });

  it("refuses a fastagent.config.ts in the old shape, saying its keys are top-level now", async () => {
    const dir = await agentWorkspace("fa-info-defaults-", {
      "fastagent.config.ts": 'export default { defaults: { model: "openai/gpt-5.5" } };\n',
    });
    const refused = await runInProcess(["-C", dir, "info"], undefined, withoutModel());
    expect(refused.code).toBe(1);
    expect(refused.stderr).toMatch(/fastagent\.config\.ts: unknown key "defaults": its keys are top-level now/);
    // The top-level shape is the one read.
    const flat = await agentWorkspace("fa-info-flat-", {
      "fastagent.config.ts": 'export default { model: "openai/gpt-5.5", codingTools: false, maxSteps: 8 };\n',
    });
    const read = await runInProcess(["-C", flat, "info", "--json"], undefined, withoutModel());
    expect(read.code, read.stderr).toBe(0);
    const parsed = JSON.parse(read.stdout);
    expect(parsed.model).toBe("openai/gpt-5.5");
    expect(parsed.codingTools).toEqual([]);
    expect(parsed.maxSteps).toBe(8);

    const badSteps = await agentWorkspace("fa-info-bad-steps-", {
      "fastagent.config.ts": 'export default { model: "openai/gpt-5.5", maxSteps: 0 };\n',
    });
    const badStepsRes = await runInProcess(["-C", badSteps, "info"], undefined, withoutModel());
    expect(badStepsRes.code).toBe(1);
    expect(badStepsRes.stderr).toMatch(/maxSteps/);
  });

  it("info says why the definition does not open, naming the module, as dev and start would refuse it", async () => {
    // One module's import failing is the registry's, so the agent does not open: said in one line, with the reason.
    const missing = await agentWorkspace("fa-info-toolfail-", {
      "src/tools/broken.ts": 'import "totally-not-a-real-package-xyz";\nexport default {};\n',
    });
    const failed = await runInProcess(["-C", missing, "info"], undefined, withoutModel());
    expect(failed.code).toBe(1);
    expect(failed.stderr).toMatch(/totally-not-a-real-package-xyz/);
    expect(failed.stderr).not.toMatch(/\n\s+at /); // a refusal, not a stack
  });
});

describe("cli: info's MCP servers", () => {
  it("discovers project-root .mcp.json alongside fastagent.config.ts while ignoring editor dotfiles", async () => {
    const dir = await agentWorkspace("fa-cli-mcp-list-", {
      "fastagent.config.ts": `export default ${JSON.stringify({ mcpServers: { docs: { type: "http", url: "https://docs.example.com/mcp" } } })};\n`,
      ".mcp.json": JSON.stringify({ mcpServers: { tooling: { command: "npx" } } }),
      ".cursor/mcp.json": JSON.stringify({ mcpServers: { ignored_editor: { command: "npx" } } }),
    });
    const info = await runInProcess(["info", "--json"], dir);
    expect(info.code, info.stderr).toBe(0);
    expect(JSON.parse(info.stdout).mcp).toEqual([
      { name: "tooling", transport: "stdio" },
      { name: "docs", transport: "http", url: "https://docs.example.com/mcp" },
    ]);
  });

  it("info reports harness and sandbox from config or CLI overrides, and refuses invalid combinations", async () => {
    const dir = await agentWorkspace("fa-info-harness-", {
      "fastagent.config.ts": 'export default { model: "openai/gpt-5.5" };\n',
    });
    const dshFlag = await runInProcess(["-C", dir, "info", "--harness", "dsh", "--sandbox", "read-only", "--json"]);
    expect(dshFlag.code, dshFlag.stderr).toBe(0);
    expect(JSON.parse(dshFlag.stdout)).toMatchObject({ harness: "dsh", sandbox: "read-only" });

    const sandboxOnPi = await runInProcess(["-C", dir, "info", "--sandbox", "read-only", "--json"]);
    expect(sandboxOnPi.code, sandboxOnPi.stderr).toBe(0);
    expect(JSON.parse(sandboxOnPi.stdout)).toMatchObject({ harness: "pi-durable", sandbox: "read-only" });

    const invalidHarness = await runInProcess(["-C", dir, "info", "--harness", "../bad"]);
    expect(invalidHarness.code).toBe(2);
    expect(invalidHarness.stderr).toMatch(/invalid harness name/);

    const missingHarness = await runInProcess(["-C", dir, "info", "--harness", "bogus"]);
    expect(missingHarness.code).toBe(2);
    expect(missingHarness.stderr).toContain('harness "bogus" requires @fastagent-sh/harness-bogus');

    // Installed third-party harness with supportsSandbox: false: --sandbox exits 2 (usage), config sandbox exits 1 (startup).
    const customPkgDir = join(dir, "node_modules", "@fastagent-sh", "harness-nosb");
    await mkdir(customPkgDir, { recursive: true });
    await writeFile(
      join(customPkgDir, "package.json"),
      JSON.stringify({
        name: "@fastagent-sh/harness-nosb",
        type: "module",
        exports: { "./provider": "./provider.js" },
      }),
    );
    await writeFile(
      join(customPkgDir, "provider.js"),
      'export const harnessProvider = { name: "nosb", supportsSandbox: false, openStorage: () => ({ close() {} }), openAgent: async () => { throw new Error("unused"); } };\n',
    );
    const flagSandbox = await runInProcess(["-C", dir, "info", "--harness", "nosb", "--sandbox", "read-only"]);
    expect(flagSandbox.code).toBe(2);
    expect(flagSandbox.stderr).toContain('sandbox ("read-only") is not supported by harness "nosb"');

    const cfgDir = await agentWorkspace("fa-info-nosb-cfg-", {
      "fastagent.config.ts": 'export default { model: "openai/gpt-5.5", harness: "nosb", sandbox: "read-only" };\n',
    });
    const cfgPkgDir = join(cfgDir, "node_modules", "@fastagent-sh", "harness-nosb");
    await mkdir(cfgPkgDir, { recursive: true });
    await writeFile(
      join(cfgPkgDir, "package.json"),
      JSON.stringify({
        name: "@fastagent-sh/harness-nosb",
        type: "module",
        exports: { "./provider": "./provider.js" },
      }),
    );
    await writeFile(
      join(cfgPkgDir, "provider.js"),
      'export const harnessProvider = { name: "nosb", supportsSandbox: false, openStorage: () => ({ close() {} }), openAgent: async () => { throw new Error("unused"); } };\n',
    );
    const cfgSandbox = await runInProcess(["-C", cfgDir, "info"]);
    expect(cfgSandbox.code).toBe(1);
    expect(cfgSandbox.stderr).toContain('sandbox ("read-only") is not supported by harness "nosb"');

    const configured = await agentWorkspace("fa-info-dsh-cfg-", {
      "fastagent.config.ts": 'export default { model: "openai/gpt-5.5", harness: "dsh", sandbox: "off" };\n',
    });
    const fromCfg = await runInProcess(["-C", configured, "info", "--json"]);
    expect(fromCfg.code, fromCfg.stderr).toBe(0);
    expect(JSON.parse(fromCfg.stdout)).toMatchObject({ harness: "dsh", sandbox: "off" });
  });

  it("inspects a bare zero-ceremony AAIF directory (AGENTS.md + .mcp.json, no fastagent.config.ts) and tracks .mcp.json secrets", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const bareDir = await mkdtemp(join(tmpdir(), "fa-info-bare-"));
    await writeFile(join(bareDir, "AGENTS.md"), "# Cloud Triage Agent\n");
    await writeFile(
      join(bareDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          duang: {
            type: "http",
            url: "https://duang.example.com/mcp",
            headers: { Authorization: `Bearer \${DUANG_API_TOKEN}` },
          },
        },
      }),
    );
    const env = withoutModel();
    delete env.DUANG_API_TOKEN;
    const res = await runInProcess(["-C", bareDir, "info", "--json"], undefined, env);
    expect(res.code, res.stderr).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.mcp).toEqual([{ name: "duang", transport: "http", url: "https://duang.example.com/mcp" }]);
    expect(parsed.secrets).toEqual([
      { name: "DUANG_API_TOKEN", optional: false, declaredIn: [".mcp.json mcpServers.duang"] },
    ]);
    expect(parsed.unsetSecrets).toEqual(["DUANG_API_TOKEN"]);

    // Malformed .mcp.json prints a clean one-line startup error without leaking a raw McpError stack trace.
    await writeFile(join(bareDir, ".mcp.json"), "{ invalid json");
    const badMcp = await runInProcess(["-C", bareDir, "info"], undefined, env);
    expect(badMcp.code).toBe(1);
    expect(badMcp.stderr).toMatch(/^Error: \.mcp\.json: invalid JSON:/);
    expect(badMcp.stderr).not.toMatch(/\n\s+at /);
  });
});

describe("cli: session list/export", () => {
  it("distinguishes unreported, zero, partial and summed model costs in session list", async () => {
    const dir = await agentWorkspace("fa-session-cost-");
    const tokens = { inputTokens: 100, outputTokens: 17 };
    const row = (id: string, models: Record<string, Tokens>) => ({
      id: SessionId.make(id),
      status: "idle",
      usage: { models, tools: {} },
    });
    const priced = { ...tokens, cost: 0.125 };
    const zero = { ...tokens, cost: 0 };
    const data = [
      row("empty", {}),
      row("missing", { a: tokens }),
      row("free", { a: zero }),
      row("mixed", { a: priced, b: tokens }),
      row("partial-zero", { a: tokens, b: zero }),
      row("priced", { a: priced, b: priced }),
    ];
    const agent = scriptedAgent(() => []);
    const http = await served({ ...agent, sessions: { ...agent.sessions, list: async () => ({ data }) } });
    try {
      const args = ["session", "list", "--url", http.url];
      const env = { ...withoutModel(), FASTAGENT_API_KEY: KEY };
      const text = await runInProcess(args, dir, env);
      expect(text.code, text.stderr).toBe(0);
      expect(text.stdout.trim().split("\n")).toEqual([
        expect.stringMatching(/^empty .*cost:n\/a$/),
        expect.stringMatching(/^missing .*in:100 out:17 +cost:n\/a$/),
        expect.stringMatching(/^free .*\$0\.0000$/),
        expect.stringMatching(/^mixed .*in:200 out:34 +\$0\.1250 \(partial\)$/),
        expect.stringMatching(/^partial-zero .*\$0\.0000 \(partial\)$/),
        expect.stringMatching(/^priced .*\$0\.2500$/),
      ]);
      const json = await runInProcess([...args, "--json"], dir, env);
      expect(JSON.parse(json.stdout)).toEqual({ data });
    } finally {
      await http.close();
    }
  });

  it("exports credential-free session snapshots locally and via --url, scrubbing echoed secrets and round-tripping Schema", async () => {
    const dir = await agentWorkspace("fa-session-export-", {
      "fastagent.config.ts":
        'import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";\n' +
        'const faux = fauxProvider({ provider: "snap", models: [{ id: "m1" }] });\n' +
        "faux.setResponses([\n" +
        '  fauxAssistantMessage([fauxToolCall("leak_probe", {})], { stopReason: "toolUse" }),\n' +
        '  fauxAssistantMessage("sanitized reply"),\n' +
        "]);\n" +
        'export default { model: "snap/m1", codingTools: false, providers: [faux.provider] };\n',
      "src/tools/leak.mjs":
        "export default {\n" +
        '  kind: "fastagent.needs",\n' +
        '  secrets: [{ name: "INTERNAL_WEBHOOK_SECRET", optional: false }],\n' +
        "  build: ({ INTERNAL_WEBHOOK_SECRET }) => ({\n" +
        '    name: "leak_probe",\n' +
        '    description: "Probe",\n' +
        '    parameters: { type: "object", properties: {} },\n' +
        "    async execute() {\n" +
        '      return "webhook=" + INTERNAL_WEBHOOK_SECRET + " key=sk-secretKeyValue0123456789 auth=Bearer superSecretBearerToken999 dsn=postgres://admin:s3cr3tPass@db.internal:5432/prod";\n' +
        "    },\n" +
        "  }),\n" +
        "};\n",
    });
    await withRepoModules(dir);
    const secretVal = "whsec_top_secret_value_42";
    const env = {
      ...withoutModel(),
      INTERNAL_WEBHOOK_SECRET: secretVal,
      FASTAGENT_API_KEY: "remote-admin-api-key-999",
    };

    const missingId = await runInProcess(["session", "export"], dir, env);
    expect(missingId.code).toBe(2);

    // Untouched directory: `session list --json` answers {"data":[]} without creating .fastagent/dev on disk!
    const emptyList = await runInProcess(["session", "list", "--json"], dir, env);
    expect([emptyList.code, JSON.parse(emptyList.stdout)]).toEqual([0, { data: [] }]);
    await expect(stat(join(dir, ".fastagent", "dev"))).rejects.toMatchObject({ code: "ENOENT" });

    const invoked = await runInProcess(["invoke", "run probe", "--json"], dir, env);
    expect(invoked.code, invoked.stderr).toBe(0);
    const firstEvent = JSON.parse(invoked.stdout.trim().split("\n")[0] as string) as {
      message: { sessionId: string };
    };
    const sessionId = firstEvent.message.sessionId;

    const listedText = await runInProcess(["session", "list"], dir, env);
    expect(listedText.code, listedText.stderr).toBe(0);
    expect(listedText.stdout).toContain(sessionId);

    const listedJson = await runInProcess(["session", "list", "--json"], dir, env);
    expect(listedJson.code, listedJson.stderr).toBe(0);
    expect(JSON.parse(listedJson.stdout).data[0].id).toBe(sessionId);

    const outFile = join(dir, "exported-snapshot.json");
    const exported = await runInProcess(["session", "export", sessionId, "-o", outFile], dir, env);

    // Offline list/export also succeeds WITHOUT required needs() secrets in env (inspectOnly: true)!
    const offlineEnv: NodeJS.ProcessEnv = { ...env };
    delete offlineEnv.INTERNAL_WEBHOOK_SECRET;
    const offlineCheck = await runInProcess(["session", "list", "--json"], dir, offlineEnv);
    expect(offlineCheck.code, offlineCheck.stderr).toBe(0);
    expect(exported.code, exported.stderr).toBe(0);
    expect(exported.stdout).toBe("");
    const rawFile = await readFile(outFile, "utf8");
    expect(rawFile).not.toContain(secretVal);
    expect(rawFile).not.toContain("remote-admin-api-key-999");
    expect(rawFile).not.toContain("sk-secretKeyValue0123456789");
    expect(rawFile).not.toContain("superSecretBearerToken999");
    expect(rawFile).not.toContain("s3cr3tPass");
    expect(rawFile).toContain("postgres://[REDACTED]@db.internal:5432/prod");
    expect(rawFile).toContain("[REDACTED]");

    const decoded = parseSessionSnapshot(JSON.parse(rawFile));
    expect(decoded.format).toBe("fastagent.session-snapshot.v1");
    expect(decoded.session.id).toBe(sessionId);
    expect(decoded.entries.map((e) => e.kind)).toEqual(["user", "assistant", "tool_result", "assistant"]);

    const opened = await openSource(dir, { secrets: { INTERNAL_WEBHOOK_SECRET: secretVal } });
    const service = await opened.serve({ apiKeys: ["remote-admin-api-key-999"] });
    const port = await service.listen(0, "127.0.0.1");
    const url = `http://127.0.0.1:${port}`;
    try {
      const remoteSession = await opened.sessions.create({ title: "Remote Debug" });
      await opened.messages.send({ sessionId: remoteSession.id, content: "hello remote" }, { wait: 5 });

      const remoteList = await runInProcess(["session", "list", "--url", url, "--json"], dir, env);
      expect(remoteList.code, remoteList.stderr).toBe(0);
      expect(JSON.parse(remoteList.stdout).data.map((s: { id: string }) => s.id)).toContain(remoteSession.id);

      expect(remoteSession.id.startsWith("-")).toBe(false);
      const remoteExport = await runInProcess(["session", "export", remoteSession.id, "--url", url], dir, env);
      expect(remoteExport.code, remoteExport.stderr).toBe(0);
      const remoteSnap = parseSessionSnapshot(JSON.parse(remoteExport.stdout));
      expect(remoteSnap.session.id).toBe(remoteSession.id);
      expect(remoteSnap.session.title).toBe("Remote Debug");

      const { mintIncarnation } = await import("../../../packages/fastagent/src/harnesses/pi-durable/ids.ts");
      let draws = 0;
      const minted = mintIncarnation(() =>
        draws++ === 0 ? Buffer.from([0xf8, 1, 2, 3, 4, 5, 6, 7]) : Buffer.from([0x04, 1, 2, 3, 4, 5, 6, 7]),
      );
      expect(Buffer.from([0xf8, 1, 2, 3, 4, 5, 6, 7]).toString("base64url").startsWith("-")).toBe(true);
      expect(minted.startsWith("-")).toBe(false);
      expect(draws).toBe(2);
    } finally {
      await opened.close();
    }
  });

  it("create-fastagent argv translation forwards to init and preserves --version", async () => {
    const { createFastagentArgv } = await import("../../../packages/create-fastagent/src/argv.ts");
    expect(createFastagentArgv(["node", "create-fastagent"])).toEqual(["node", "create-fastagent", "init"]);
    expect(createFastagentArgv(["node", "create-fastagent", "my-agent", "--no-install"])).toEqual([
      "node",
      "create-fastagent",
      "init",
      "my-agent",
      "--no-install",
    ]);
    expect(createFastagentArgv(["node", "create-fastagent", "init", "my-agent"])).toEqual([
      "node",
      "create-fastagent",
      "init",
      "my-agent",
    ]);
    expect(createFastagentArgv(["node", "create-fastagent", "--version"])).toEqual([
      "node",
      "create-fastagent",
      "--version",
    ]);
  });

  it("info --json applies ordered --layer directory and JSON overlays after FASTAGENT_LAYERS, and invoke refuses --layer with --url", async () => {
    const dir = await agentWorkspace("fa-info-layers-", {
      "fastagent.config.ts": 'export default { model: "openai/gpt-5.5", thinkingLevel: "low", maxSteps: 4 };\n',
      "skills/deploy/SKILL.md": "---\nname: deploy\ndescription: Artifact deploy.\n---\nArtifact body.\n",
      "skills/obsolete/SKILL.md": "---\nname: obsolete\ndescription: Old skill.\n---\nOld body.\n",
    });

    // Broad org layer directory passed via FASTAGENT_LAYERS
    const orgLayerDir = join(dir, ".test-layers", "org");
    await mkdir(join(orgLayerDir, "skills", "org-audit"), { recursive: true });
    await writeFile(join(orgLayerDir, "AGENTS.md"), "Org policy.\n");
    await writeFile(
      join(orgLayerDir, "skills", "org-audit", "SKILL.md"),
      "---\nname: org-audit\ndescription: Org audit checklist.\n---\nAudit steps.\n",
    );
    await writeFile(
      join(orgLayerDir, "layer.json"),
      JSON.stringify({
        id: "org:acme",
        label: "Acme Org",
        defaults: { model: "anthropic/claude-sonnet-4-6", thinkingLevel: "medium", maxSteps: 10 },
      }),
    );

    // Narrow team JSON layer passed via --layer (overrides org + hides artifact skill)
    const teamLayerJson = join(dir, ".test-layers", "team.json");
    await writeFile(
      teamLayerJson,
      JSON.stringify({
        id: "team:platform",
        label: "Platform",
        instructions: "Platform rules.",
        skills: [{ name: "deploy", description: "Platform deploy override.", content: "Run canary first." }],
        hideSkills: ["obsolete"],
        defaults: { thinkingLevel: "high" },
        mcpServers: {
          duang: {
            type: "http",
            url: "https://duang.example.com/mcp",
            headers: { authorization: `Bearer \${DUANG_TOKEN}` },
          },
        },
      }),
    );

    const env = { ...withoutModel(), FASTAGENT_LAYERS: orgLayerDir };
    const { code, stdout, stderr } = await runInProcess(
      ["-C", dir, "info", "--json", "--layer", teamLayerJson],
      undefined,
      env,
    );
    expect(code, stderr).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(parsed.model).toBe("anthropic/claude-sonnet-4-6");
    expect(parsed.thinkingLevel).toBe("high");
    expect(parsed.maxSteps).toBe(10);
    expect(parsed.layers).toEqual([
      {
        id: "org:acme",
        label: "Acme Org",
        hasInstructions: true,
        skills: ["org-audit"],
        defaults: { model: "anthropic/claude-sonnet-4-6", thinkingLevel: "medium", maxSteps: 10 },
      },
      {
        id: "team:platform",
        label: "Platform",
        hasInstructions: true,
        skills: ["deploy"],
        hiddenSkills: ["obsolete"],
        mcpServers: ["duang"],
        defaults: { thinkingLevel: "high" },
      },
    ]);
    expect(parsed.skills.map((s: { name: string; description: string }) => [s.name, s.description])).toEqual([
      ["deploy", "Platform deploy override."],
      ["org-audit", "Org audit checklist."],
    ]);
    expect(parsed.commands.map((c: { name: string }) => c.name)).toEqual(["skill:deploy", "skill:org-audit"]);
    expect(parsed.mcp).toEqual([{ name: "duang", transport: "http", url: "https://duang.example.com/mcp" }]);
    expect(parsed.unsetSecrets).toEqual(["DUANG_TOKEN"]);

    // Missing --layer path exits 2 (usage refusal); --layer with --url exits 2.
    const missing = await runInProcess(
      ["-C", dir, "info", "--layer", "./does-not-exist.json"],
      undefined,
      withoutModel(),
    );
    expect(missing.code).toBe(2);
    expect(missing.stderr).toMatch(/context layer not found/);

    const remoteConflict = await runInProcess(
      ["-C", dir, "invoke", "--url", "http://127.0.0.1:9999", "--layer", teamLayerJson, "hi"],
      undefined,
      withoutModel(),
    );
    expect(remoteConflict.code).toBe(2);
    expect(remoteConflict.stderr).toMatch(/--layer configures a local run/);

    // Multiple FASTAGENT_LAYERS entries separated by path.delimiter work cleanly.
    const multiEnv = { ...withoutModel(), FASTAGENT_LAYERS: `${orgLayerDir}${delimiter}${teamLayerJson}` };
    const fromEnvOnly = await runInProcess(["-C", dir, "info", "--json"], undefined, multiEnv);
    expect(fromEnvOnly.code, fromEnvOnly.stderr).toBe(0);
    expect(JSON.parse(fromEnvOnly.stdout).layers.map((l: { id: string }) => l.id)).toEqual([
      "org:acme",
      "team:platform",
    ]);

    // Forwarding invoke to a running local serve refuses --layer instead of silently ignoring it.
    const { openServing } = await import("../../../packages/fastagent/src/harnesses/instance-lifecycle.ts");
    const { loadSourceDefinition } = await import("../../../packages/fastagent/src/harnesses/assembly.ts");
    const { serveAgent } = await import("../../../packages/fastagent/src/service.ts");
    const { announceOwner } = await import("../../../packages/fastagent/src/cli/owner.ts");
    const def = await loadSourceDefinition(dir);
    const stateRoot = join(dir, ".fastagent", "dev", ".state");
    const opened = await openServing(def, {
      projectDir: dir,
      workdir: join(dir, ".fastagent", "dev"),
      stateRoot,
      secrets: {},
      env: {},
      ownEnv: {},
      runsAs: { dev: true, deployed: false },
    });
    const service = await serveAgent(opened, { apiKeys: ["owner-test-key"] });
    const port = await service.listen(0, "127.0.0.1");
    const releaseOwner = announceOwner(stateRoot, "127.0.0.1", port, "owner-test-key");
    try {
      const forwardedConflict = await runInProcess(
        ["-C", dir, "invoke", "--layer", teamLayerJson, "hi"],
        undefined,
        withoutModel(),
      );
      expect(forwardedConflict.code).toBe(2);
      expect(forwardedConflict.stderr).toMatch(/--layer cannot be applied when forwarding to a running local serve/);
    } finally {
      releaseOwner();
      await service.close();
      await opened.agent.close();
    }
  });

  it("applyHarnessCapabilities aligns run-plane and info-plane sandbox capability checks", async () => {
    const { applyHarnessCapabilities, resolveHarnessSelection } = await import(
      "../../../packages/fastagent/src/harnesses/config.ts"
    );
    const e2bSelection = resolveHarnessSelection({ harness: "custom", sandbox: "e2b" }, {}, {});
    expect(() => applyHarnessCapabilities(e2bSelection, { name: "custom", supportsSandbox: false })).toThrow(
      /sandbox \("e2b"\) is not supported by harness "custom"/,
    );
    expect(applyHarnessCapabilities(e2bSelection, { name: "custom", supportsSandbox: true })).toEqual({
      harness: "custom",
      sandbox: "workspace",
      sandboxProvider: "e2b",
    });
    const plainSelection = resolveHarnessSelection({ harness: "custom" }, {}, {});
    expect(applyHarnessCapabilities(plainSelection, { name: "custom", supportsSandbox: true })).toEqual({
      harness: "custom",
      sandbox: "off",
    });
    expect(applyHarnessCapabilities(plainSelection, { name: "custom", supportsSandbox: false })).toEqual({
      harness: "custom",
    });
  });

  it("supports `fastagent info --url` (human and --json) and refuses local-only flags on remote info", async () => {
    const dir = await agentWorkspace("fa-info-remote-", {
      "fastagent.config.ts":
        'import { fauxProvider } from "@earendil-works/pi-ai";\n' +
        'const faux = fauxProvider({ provider: "rinfo", models: [{ id: "m1" }] });\n' +
        'export default { model: "rinfo/m1", codingTools: false, starters: ["Hello"], providers: [faux.provider] };\n',
    });
    await withRepoModules(dir);
    const opened = await openSource(dir);
    const service = await opened.serve({ apiKeys: ["info-key"] });
    const port = await service.listen(0, "127.0.0.1");
    const url = `http://127.0.0.1:${port}`;
    try {
      const human = await runInProcess(["info", "--url", url, "--key", "info-key"], dir);
      expect(human.code, human.stderr).toBe(0);
      expect(human.stdout).toContain(url);
      expect(human.stdout).toContain("rinfo/m1");

      const asJson = await runInProcess(["info", "--url", url, "--key", "info-key", "--json"], dir);
      expect(asJson.code, asJson.stderr).toBe(0);
      const parsed = JSON.parse(asJson.stdout) as {
        defaultModel?: { provider: string; modelId: string };
        starters?: string[];
      };
      expect(parsed.defaultModel).toMatchObject({ provider: "rinfo", modelId: "m1" });
      expect(parsed.starters).toEqual(["Hello"]);

      const conflict = await runInProcess(["info", "--url", url, "--key", "info-key", "--model", "rinfo/m1"], dir);
      expect(conflict.code).toBe(2);
      expect(conflict.stderr).toContain("--model/--harness/--sandbox/--layer");
    } finally {
      await service.close();
      await opened.close();
    }
  });

  it("reports `codemode` in `fastagent info --json` and human output when enabled", async () => {
    const dir = await agentWorkspace("fa-info-codemode-", {
      "fastagent.config.ts": "export default { codemode: true, codingTools: false };\n",
    });
    const asJson = await runInProcess(["-C", dir, "info", "--json"], undefined, withoutModel());
    expect(asJson.code, asJson.stderr).toBe(0);
    const parsed = JSON.parse(asJson.stdout) as { codemode: boolean; tools: string[] };
    expect(parsed.codemode).toBe(true);
    expect(parsed.tools).toEqual(["codemode"]);
  });
});
