import { describe, expect, it } from "vitest";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseSessionSnapshot } from "../../../packages/fastagent/src/cli/session-snapshot.ts";
import { agentWorkspace, runInProcess, withRepoModules } from "../../doubles/cli-run.ts";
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

describe("cli: session list/export and compare", () => {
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

    // Untouched directory: `session list --json` answers {"data":[]} without creating .fastagent on disk!
    const emptyList = await runInProcess(["session", "list", "--json"], dir, env);
    expect([emptyList.code, JSON.parse(emptyList.stdout)]).toEqual([0, { data: [] }]);
    await expect(stat(join(dir, ".fastagent"))).rejects.toMatchObject({ code: "ENOENT" });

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

  it("fastagent compare benchmarks multiple (harness x model) targets across prompts and JSONL suites with exit 0/1/2", async () => {
    const dir = await agentWorkspace("fa-compare-", {
      "fastagent.config.ts":
        'import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";\n' +
        'const fauxA = fauxProvider({ provider: "bench-a", models: [{ id: "fast" }] });\n' +
        'fauxA.setResponses(Array.from({ length: 10 }, () => fauxAssistantMessage("A:ok")));\n' +
        'const fauxB = fauxProvider({ provider: "bench-b", models: [{ id: "deep" }] });\n' +
        'fauxB.setResponses(Array.from({ length: 10 }, () => fauxAssistantMessage("B:ok")));\n' +
        'const fauxErr = fauxProvider({ provider: "bench-err", models: [{ id: "broken" }] });\n' +
        'fauxErr.setResponses(Array.from({ length: 10 }, () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "boom" })));\n' +
        "export default { codingTools: false, providers: [fauxA.provider, fauxB.provider, fauxErr.provider] };\n",
    });
    await withRepoModules(dir);
    const env = withoutModel();

    expect((await runInProcess(["compare", "-t", "bench-a/fast", "hi"], dir, env)).code).toBe(2);
    expect(
      (await runInProcess(["compare", "-t", "bench-a/fast", "-t", "pi-durable:bench-a/fast", "hi"], dir, env)).code,
    ).toBe(2);
    expect(
      (
        await runInProcess(
          ["compare", "-t", "bench-a/fast", "-t", "bench-b/deep", "--suite", "x.jsonl", "conflict"],
          dir,
          env,
        )
      ).code,
    ).toBe(2);

    const suitePath = join(dir, "tasks.jsonl");
    await writeFile(suitePath, '{"id":"dup","prompt":"one"}\n{"id":"dup","prompt":"two"}\n');
    const dupSuite = await runInProcess(
      ["compare", "--suite", suitePath, "-t", "bench-a/fast", "-t", "bench-b/deep"],
      dir,
      env,
    );
    expect(dupSuite.code).toBe(2);
    expect(dupSuite.stderr).toContain('duplicate case id "dup"');

    await writeFile(join(dir, ".gitignore"), "ignored-dataset.bin\n");
    await writeFile(join(dir, "ignored-dataset.bin"), "ignored-blob");
    await writeFile(join(dir, ".env"), "STRAY_DOTENV_SECRET=never-copy\n");

    await writeFile(
      suitePath,
      '{"id":"triage-1","prompt":"Summarize outage"}\n{"id":"triage-2","prompt":"Draft postmortem"}\n',
    );
    const snapDir = join(dir, "bench-snaps");

    const okRun = await runInProcess(
      [
        "compare",
        "--suite",
        suitePath,
        "-t",
        "pi-durable:bench-a/fast",
        "-t",
        "dsh:bench-b/deep",
        "--sandbox",
        "off",
        "--save-snapshots",
        snapDir,
        "--json",
      ],
      dir,
      env,
    );
    expect(okRun.code, okRun.stderr).toBe(0);
    const report = JSON.parse(okRun.stdout);
    expect(report.cases).toHaveLength(2);
    expect(report.targets).toEqual([
      { target: "pi-durable:bench-a/fast", harness: "pi-durable", sandbox: "off", model: "bench-a/fast" },
      { target: "dsh:bench-b/deep", harness: "dsh", sandbox: "off", model: "bench-b/deep" },
    ]);
    expect(report.results).toHaveLength(4);
    expect(report.results.every((r: { status: string }) => r.status === "completed")).toBe(true);
    expect(report.summary).toMatchObject([
      { target: "pi-durable:bench-a/fast", completed: 2, total: 2 },
      { target: "dsh:bench-b/deep", completed: 2, total: 2 },
    ]);
    for (const cell of report.results) {
      const saved = parseSessionSnapshot(JSON.parse(await readFile(cell.snapshotFile, "utf8")));
      expect(saved.entries.length).toBeGreaterThanOrEqual(2);
    }

    const failedRun = await runInProcess(
      ["compare", "-t", "bench-a/fast", "-t", "bench-err/broken", "check failure"],
      dir,
      env,
    );
    expect(failedRun.code).toBe(1);
    expect(failedRun.stdout).toContain("TARGET");
    expect(failedRun.stdout).toContain("pi-durable:bench-a/fast");
    expect(failedRun.stdout).toContain("pi-durable:bench-err/broken");
    expect(failedRun.stdout).toContain("failed");

    // (Harness x Sandbox x Model) per-target @sandbox specs benchmark distinct postures side-by-side.
    const matrixRun = await runInProcess(
      [
        "compare",
        "-t",
        "pi-durable@workspace:bench-a/fast",
        "-t",
        "pi-durable@read-only:bench-a/fast",
        "-t",
        "dsh@off:bench-b/deep",
        "-t",
        "@read-only:bench-b/deep",
        "evaluate sandbox matrix",
        "--json",
      ],
      dir,
      env,
    );
    expect(matrixRun.code, matrixRun.stderr).toBe(0);
    const matrixReport = JSON.parse(matrixRun.stdout);
    expect(matrixReport.targets).toEqual([
      {
        target: "pi-durable@workspace:bench-a/fast",
        harness: "pi-durable",
        sandbox: "workspace",
        model: "bench-a/fast",
      },
      {
        target: "pi-durable@read-only:bench-a/fast",
        harness: "pi-durable",
        sandbox: "read-only",
        model: "bench-a/fast",
      },
      { target: "dsh@off:bench-b/deep", harness: "dsh", sandbox: "off", model: "bench-b/deep" },
      {
        target: "pi-durable@read-only:bench-b/deep",
        harness: "pi-durable",
        sandbox: "read-only",
        model: "bench-b/deep",
      },
    ]);

    const invalidSandboxTarget = await runInProcess(
      ["compare", "-t", "pi-durable@bogus:bench-a/fast", "-t", "bench-b/deep", "hi"],
      dir,
      env,
    );
    expect(invalidSandboxTarget.code).toBe(2);
    expect(invalidSandboxTarget.stderr).toMatch(/unknown sandbox mode "bogus"/);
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
});
