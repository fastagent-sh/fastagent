import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { buildProject } from "../../../packages/fastagent/src/harnesses/build.ts";
import { agentWorkspace, runInProcess } from "../../doubles/cli-run.ts";
import { made, project, FILES, listing } from "../../fixtures/build-fixtures.ts";

vi.mock("../../../packages/fastagent/src/definition/tsc.ts", () => import("../../doubles/tsc-double.ts"));

afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

describe("fastagent build", () => {
  it("writes dist/: the compiled code, its text and resources, and nothing of the machine's", async () => {
    const dir = project(FILES);
    const { dist } = await buildProject(dir);
    expect(listing(dist)).toEqual([
      "AGENTS.md",
      "LICENSE",
      "SYSTEM.md",
      "build.json",
      "fastagent.config.js",
      "index.d.ts",
      "index.js",
      "lib/shout.js",
      "package.json",
      "prompts/review.md",
      "skills/lookup/SKILL.md",
      "src/tools/lookup.js",
      "src/tools/lookup/data.json",
      "src/tools/lookup/note.txt",
    ]);
    expect(JSON.parse(readFileSync(join(dist, "package.json"), "utf8"))).toEqual({
      name: "@acme/support",
      version: "1.2.0",
      description: "Answers support questions.",
      type: "module",
      exports: { ".": { types: "./index.d.ts", default: "./index.js" } },
      dependencies: { lodash: "^4" },
      peerDependencies: { "@fastagent-sh/fastagent": "^0.29.0", "@earendil-works/pi-durable": "1.5.0" },
    });
  });

  it("refuses what a dev serve refuses, before writing anything", async () => {
    const dir = project({ "src/tools/bad.ts": "throw new Error('boom at import');\n" });
    await expect(buildProject(dir)).rejects.toThrow("src/tools/bad.ts: boom at import");
    expect(readdirSync(dir)).not.toContain("dist");
  });

  it("refuses an invalid static tool export and leaves the previous valid dist/ intact", async () => {
    const dir = project(FILES);
    const { dist } = await buildProject(dir);
    const previousEntry = readFileSync(join(dist, "index.js"), "utf8");
    const previousRecord = readFileSync(join(dist, "build.json"), "utf8");

    writeFileSync(join(dir, "src", "tools", "billing-note.ts"), "export default 42;\n");
    await expect(buildProject(dir)).rejects.toThrow(/src\/tools\/billing-note\.ts:.*must default-export a tool/);
    expect(readFileSync(join(dist, "index.js"), "utf8")).toBe(previousEntry);
    expect(readFileSync(join(dist, "build.json"), "utf8")).toBe(previousRecord);
    expect(listing(dist)).not.toContain("src/tools/billing-note.js");
  });

  it("builds a needs(...) tool factory without executing it or requiring its runtime secret", async () => {
    const dir = project({
      ...FILES,
      "src/tools/secret-tool.ts": `import { defineTool, needs } from "@fastagent-sh/fastagent";
export default needs(["BILLING_API_KEY"], ({ BILLING_API_KEY }) => {
  if (!BILLING_API_KEY.startsWith("sk_")) {
    throw new Error("malformed BILLING_API_KEY");
  }
  return defineTool({
    name: "secret_tool",
    description: "Uses a secret.",
    parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } as const,
    execute: async () => ({ output: [{ type: "text", text: "ok" }] }),
  });
});
`,
    });
    const prevKey = process.env.BILLING_API_KEY;
    delete process.env.BILLING_API_KEY;
    try {
      const { dist } = await buildProject(dir);
      expect(listing(dist)).toContain("src/tools/secret-tool.js");
    } finally {
      if (prevKey !== undefined) process.env.BILLING_API_KEY = prevKey;
    }
  });

  it("refuses invalid static provider exports before writing dist/", async () => {
    const badProvider = project({ "fastagent.config.ts": "export default { providers: [42] };\n" });
    await expect(buildProject(badProvider)).rejects.toThrow(
      /fastagent\.config\.ts providers\[0\]:.*must be a provider/,
    );
    expect(readdirSync(badProvider)).not.toContain("dist");
  });

  it("validates and materializes defineOpenAICompatibleProvider without requiring @earendil-works/pi-ai", async () => {
    const { defineOpenAICompatibleProvider } = await import("../../../packages/fastagent/src/index.ts");
    const { buildDefinition, loadSourceDefinition } = await import(
      "../../../packages/fastagent/src/harnesses/assembly.ts"
    );
    const { listModels, modelsOver } = await import("../../../packages/fastagent/src/harnesses/models/models.ts");
    const { InMemoryCredentialStore } = await import("@earendil-works/pi-ai");

    expect(() =>
      defineOpenAICompatibleProvider({ id: "", baseUrl: "http://127.0.0.1:8000/v1", models: [{ id: "m" }] }),
    ).toThrow(/id must be a non-empty string/);
    expect(() => defineOpenAICompatibleProvider({ id: "gw", baseUrl: "  ", models: [{ id: "m" }] })).toThrow(
      /baseUrl must be a non-empty string/,
    );
    expect(() => defineOpenAICompatibleProvider({ id: "gw", baseUrl: "http://127.0.0.1:8000/v1", models: [] })).toThrow(
      /models must contain at least one model/,
    );
    expect(() =>
      defineOpenAICompatibleProvider({
        id: "gw",
        baseUrl: "http://127.0.0.1:8000/v1",
        apiKey: "   ",
        models: [{ id: "m" }],
      }),
    ).toThrow(/apiKey must be a non-empty string when provided/);

    const { materializeOpenAICompatibleProvider } = await import(
      "../../../packages/fastagent/src/harnesses/models/models.ts"
    );
    // Unauthenticated local gateway (no apiKey, no Authorization header) supplies a placeholder key so pi-ai does not reject.
    const localSpec = defineOpenAICompatibleProvider({
      id: " ollama ",
      baseUrl: " http://127.0.0.1:11434/v1 ",
      models: [{ id: " llama3 " }],
    });
    expect(localSpec.id).toBe("ollama");
    expect(localSpec.baseUrl).toBe("http://127.0.0.1:11434/v1");
    expect(localSpec.models[0]?.id).toBe("llama3");
    const resolveInput = {
      ctx: { env: async () => undefined, fileExists: async () => false },
      signal: new AbortController().signal,
    };
    const localProvider = materializeOpenAICompatibleProvider(localSpec);
    const localAuth = await localProvider.auth.apiKey?.resolve(resolveInput);
    expect(localAuth).toEqual({ auth: { apiKey: "no-key" } });

    // Custom Authorization header without apiKey leaves auth empty so pi-ai uses the explicit header.
    const headerProvider = materializeOpenAICompatibleProvider(
      defineOpenAICompatibleProvider({
        id: "hdr",
        baseUrl: "http://127.0.0.1:8000/v1",
        headers: { Authorization: "Bearer custom-token" },
        models: [{ id: "m1" }],
      }),
    );
    const headerAuth = await headerProvider.auth.apiKey?.resolve(resolveInput);
    expect(headerAuth).toEqual({ auth: {} });

    const dir = project({
      ...FILES,
      "fastagent.config.ts":
        'import { defineAgent, defineOpenAICompatibleProvider, needs } from "@fastagent-sh/fastagent";\n' +
        "export default defineAgent({\n" +
        '  model: "mygw/deepseek-v3",\n' +
        "  providers: [\n" +
        '    needs(["MYGW_KEY"], ({ MYGW_KEY }) =>\n' +
        "      defineOpenAICompatibleProvider({\n" +
        '        id: "mygw",\n' +
        '        name: "My Gateway",\n' +
        '        baseUrl: "http://127.0.0.1:9999/v1",\n' +
        "        apiKey: MYGW_KEY,\n" +
        '        models: [{ id: "deepseek-v3", name: "DeepSeek V3", contextWindow: 65536, maxTokens: 8192 }],\n' +
        "      }),\n" +
        "    ),\n" +
        "  ],\n" +
        "});\n",
    });
    const { dist } = await buildProject(dir);
    expect(listing(dist)).toContain("index.js");

    const def = await loadSourceDefinition(dir);
    const built = buildDefinition(def, { MYGW_KEY: "gw-secret" });
    expect(built.providers.map((p) => p.id)).toEqual(["mygw"]);
    const models = await modelsOver(new InMemoryCredentialStore(), built.providers);
    expect(listModels(models)).toContain("mygw/deepseek-v3");
    expect(models.getModel("mygw", "deepseek-v3")?.contextWindow).toBe(65536);
  });

  it("places optional harness packages (@fastagent-sh/harness-dsh) in dist/ peerDependencies", async () => {
    const dir = project({
      ...FILES,
      "fastagent.config.ts": 'export default { model: "openai/gpt-5.5", harness: "dsh", sandbox: "read-only" };\n',
      "package.json": JSON.stringify({
        name: "@acme/sandboxed-agent",
        version: "1.0.0",
        type: "module",
        dependencies: {
          "@fastagent-sh/fastagent": "^0.35.0",
          "@fastagent-sh/harness-dsh": "^0.35.0",
          lodash: "^4",
        },
      }),
    });
    const { dist } = await buildProject(dir);
    expect(JSON.parse(readFileSync(join(dist, "package.json"), "utf8"))).toMatchObject({
      dependencies: { lodash: "^4" },
      peerDependencies: {
        "@fastagent-sh/fastagent": "^0.35.0",
        "@fastagent-sh/harness-dsh": "^0.35.0",
      },
    });
  });

  it("`fastagent build --json` compiles through the CLI entry and emits dist/", async () => {
    const dir = await agentWorkspace("fa-cli-build-");
    const built = await runInProcess(["-C", dir, "build", "--json"]);
    expect(built.code, built.stderr).toBe(0);
    expect(JSON.parse(built.stdout)).toMatchObject({
      dist: expect.stringMatching(/\/dist$/),
      name: expect.any(String),
      version: "0.0.0",
      warnings: [],
    });
  });

  it("compiles a bare AAIF open-standard directory (AGENTS.md + skills/ + .mcp.json, no fastagent.config.ts or package.json) into a valid ESM dist/", async () => {
    const { mkdirSync, mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { loadProjectBuild } = await import("../../../packages/fastagent/src/definition/built.ts");
    const parentDir = mkdtempSync(join(tmpdir(), "fa-bare-pkg-"));
    made.push(parentDir);
    const bareDir = join(parentDir, "_Incident_Responder");
    mkdirSync(bareDir, { recursive: true });
    writeFileSync(join(bareDir, "AGENTS.md"), "# Incident Responder\nAlways cite runbooks.\n");
    const skillDir = join(bareDir, "skills", "triage");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: triage\ndescription: Triage production alerts.\n---\nCheck metrics first.\n",
    );
    writeFileSync(
      join(bareDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          duang: {
            type: "http",
            url: "https://duang.example.com/mcp",
            headers: { Authorization: `Bearer \${DUANG_TOKEN}` },
          },
        },
      }),
    );

    const { dist, definition, warnings } = await buildProject(bareDir);
    expect(warnings).toEqual([]);
    expect(listing(dist)).toEqual([
      ".mcp.json",
      "AGENTS.md",
      "build.json",
      "index.d.ts",
      "index.js",
      "package.json",
      "skills/triage/SKILL.md",
    ]);
    expect(definition.inputs.secrets).toEqual([
      {
        name: "DUANG_TOKEN",
        optional: false,
        declaredIn: [".mcp.json mcpServers.duang"],
      },
    ]);
    const distPkg = JSON.parse(readFileSync(join(dist, "package.json"), "utf8"));
    expect(distPkg).toMatchObject({
      name: "incident_responder",
      type: "module",
      version: "0.0.0",
      exports: { ".": { types: "./index.d.ts", default: "./index.js" } },
      peerDependencies: { "@fastagent-sh/fastagent": expect.stringMatching(/^\^/) },
    });

    // Malformed AAIF SKILL.md (such as name mismatching its directory) surfaces in build warnings.
    const badSkillDir = join(bareDir, "skills", "mismatch");
    mkdirSync(badSkillDir, { recursive: true });
    writeFileSync(join(badSkillDir, "SKILL.md"), "---\nname: wrong-name\ndescription: Mismatched.\n---\nBody.\n");
    const rebuiltWithWarn = await buildProject(bareDir);
    expect(rebuiltWithWarn.warnings).toContain(
      'skills/mismatch/SKILL.md: "name" ("wrong-name") must match skill directory "mismatch"',
    );
    rmSync(badSkillDir, { recursive: true, force: true });
    await buildProject(bareDir);

    // Adding fastagent.config.ts after building a bare directory invalidates the build fingerprint.
    expect((await loadProjectBuild(bareDir, { checkSources: true })).name).toBe("_Incident_Responder");
    writeFileSync(join(bareDir, "fastagent.config.ts"), "export default { codingTools: false };\n");
    await expect(loadProjectBuild(bareDir, { checkSources: true })).rejects.toThrow(
      /was built from other sources.*run `fastagent build`/,
    );
  });
});
