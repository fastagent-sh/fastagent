/**
 * A definition assembled onto pi-durable: the definition as a value, its declared secrets, the text read per request
 * (SYSTEM.md, AGENTS.md, skills loaded as pi loads them, prompt templates), and the code built with its secrets.
 */
import { readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { modelsOver } from "../../../packages/fastagent/src/harnesses/models/models.ts";
import {
  InMemoryCredentialStore,
  type TranscriptContext,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentSystemPrompt,
} from "@earendil-works/pi-ai";
import * as EffectSchema from "effect/Schema";
import { MemoryStorage, type ToolRegistration, createRegistry, defineTask, wrapTool } from "@earendil-works/pi-durable";
import {
  type ToolExecutionApi,
  defineTool as defineFastAgentTool,
  sessionIdOf,
} from "../../../packages/fastagent/src/harnesses/tool.ts";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { type DurableAgent, openDurableAgent } from "../../../packages/fastagent/src/harnesses/pi-durable/agent.ts";
import { DEFINITION_FORMAT, defineDefinition } from "../../../packages/fastagent/src/definition/definition.ts";
import { buildDefinition, loadSourceDefinition } from "../../../packages/fastagent/src/harnesses/assembly.ts";
import { type AssembleAgentOptions, assembleAgent } from "../../../packages/fastagent/src/harnesses/pi-durable/open.ts";
import type { LocalAgent } from "../../../packages/fastagent/src/harnesses/local-agent.ts";
import { openLockedStorage } from "../../../packages/fastagent/src/harnesses/pi-durable/storage.ts";
import { inspectSkills, skillWarnings } from "../../../packages/fastagent/src/harnesses/text.ts";
import { log } from "../../../packages/fastagent/src/log.ts";
import { NOT_HOSTED } from "../../../packages/fastagent/src/serving-command.ts";
import { openSource } from "../../harnesses/open-source.ts";
import {
  made,
  agentPackage,
  FILES,
  ENV,
  toolCall,
  lastToolResult,
  WITH_SESSION_TOOL,
} from "../../fixtures/durable-definition-fixtures.ts";

afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

describe("an agent definition on pi-durable", () => {
  it("registers each module of src/ by its default export, tests left out, in file order, writing nothing", async () => {
    const dir = agentPackage(FILES);
    const before = readdirSync(dir, { recursive: true }).sort();
    const { registry } = await loadSourceDefinition(dir);
    expect(registry.tools.map(({ file }) => file)).toEqual(["src/tools/weather.ts"]);
    expect(readdirSync(dir, { recursive: true }).sort()).toEqual(before);
  });

  it("refuses to run while a required secret has no value, naming where it is declared, and not for an optional one", async () => {
    const definition = await loadSourceDefinition(agentPackage(FILES));
    expect(() => buildDefinition(definition, { GH_TOKEN: "gh" })).toThrow(
      "missing required secrets: WEATHER_KEY (src/tools/weather.ts)",
    );
    const built = buildDefinition(definition, ENV);
    expect(built.tools.map((tool) => tool.name)).toEqual(["weather"]);
  });

  describe("opened", () => {
    const opened: DurableAgent[] = [];
    afterAll(async () => {
      for (const agent of opened) await agent.close();
    });

    async function open(files = FILES, options: Partial<AssembleAgentOptions> = {}, opening = (dir: string) => dir) {
      const dir = agentPackage(files);
      const definition = await loadSourceDefinition(opening(dir));
      const { faux } = (await import(join(dir, "model.ts"))) as { faux: ReturnType<typeof fauxProvider> };
      const code = buildDefinition(definition, ENV);
      const agent = await assembleAgent(definition, {
        storage: new MemoryStorage(),
        runsAs: NOT_HOSTED,
        processEnv: {},
        models: await modelsOver(new InMemoryCredentialStore(), code.providers),
        code,
        ...options,
      });
      opened.push(agent);
      return { dir, agent, faux };
    }

    async function ask(agent: DurableAgent, text: string) {
      return agent.messages.send({ sessionId: (await agent.sessions.create()).id, content: text }, { wait: 30 });
    }

    it("renders SYSTEM.md, AGENTS.md, and the skills it may load, read for each request", async () => {
      const { dir, agent, faux } = await open();
      const prompts: string[] = [];
      faux.setResponses(
        [1, 2].map(() => (context: TranscriptContext) => {
          prompts.push(getCurrentSystemPrompt(context.messages));
          return fauxAssistantMessage("ok");
        }),
      );
      await ask(agent, "hi");
      writeFileSync(join(dir, "SYSTEM.md"), "You are Support, version two.\n");
      await ask(agent, "again");
      const [first, second] = prompts as [string, string];
      expect(first.startsWith("You are Support.")).toBe(true);
      expect(first).toContain("<project_context>\nBe brief.\n</project_context>");
      expect(first).toContain("<name>lookup-order</name>");
      expect(first).toContain(`<location>${join(dir, "skills/lookup-order/SKILL.md")}</location>`);
      expect(first).not.toContain("Not_Valid");
      expect(second.startsWith("You are Support, version two.")).toBe(true);
    });

    it("runs its tool with the secret it declared, an unset optional one absent", async () => {
      const { agent, faux } = await open();
      faux.setResponses([
        () => toolCall("weather", { city: "London" }),
        (context) => fauxAssistantMessage(lastToolResult(context)),
      ]);
      expect((await ask(agent, "weather?")).answer?.text).toBe("London: sunny (key k-123, region none)");
    });

    it("tells a tool the session it is called in, as the Agent hands it out", async () => {
      const { agent, faux } = await open(WITH_SESSION_TOOL);
      faux.setResponses([() => toolCall("whoami", {}), (context) => fauxAssistantMessage(lastToolResult(context))]);
      const sessionId = (await agent.sessions.create()).id;
      const sent = await agent.messages.send({ sessionId, content: "where?" }, { wait: 30 });
      expect(sent.answer?.text).toBe(`session ${sessionId}`);
    });

    it("offers its prompt templates and skills as commands, expanded for the model and kept as sent", async () => {
      const { dir, agent, faux } = await open();
      // A skill linked in from elsewhere whose target is gone is skipped, not a failure of every request.
      symlinkSync(join(dir, "nowhere"), join(dir, "skills/ghost"));
      expect(await agent.info()).toMatchObject({
        name: "support",
        commands: [
          { name: "review", description: "Review something" },
          { name: "skill:lookup-order", description: "Look an order up. Use when a customer names an order." },
        ],
      });
      const seen: string[] = [];
      faux.setResponses(
        [1, 2].map(() => (context: TranscriptContext) => {
          const last = context.messages.at(-1);
          seen.push(typeof last?.content === "string" ? last.content : JSON.stringify(last?.content));
          return fauxAssistantMessage("ok");
        }),
      );
      await ask(agent, '/review "the plan" twice');
      await ask(agent, "/skill:lookup-order order 7");
      expect(seen[0]).toContain("Review the plan carefully. Everything: the plan twice");
      expect(seen[1]).toContain('<skill name=\\"lookup-order\\"');
      expect(seen[1]).toContain("Ask for the order number");
      expect(seen[1]).toContain("order 7");
    });

    const offered = async (agent: DurableAgent) => {
      const created = await agent.sessions.create();
      const conversation = await agent.conversation(created.id);
      if (conversation === undefined) throw new Error("the new session has no conversation");
      return (await conversation.agent(BACKGROUND_CONTEXT)).tools.map(({ name }) => name);
    };

    it("codingTools: false disables workspace coding tools, preserves custom read, and progressively loads skills via confined read_skill without leaking host paths", async () => {
      const noCoding = {
        ...FILES,
        "skills/lookup-order/references/codes.md": "ERR_42: retry shipment\n",
        "fastagent.config.ts": `import { faux } from "./model.ts";
export default { model: "fixture/m", thinkingLevel: "low", codingTools: false, providers: [faux.provider] };
`,
        "src/tools/read.ts": `import { defineTool } from "@fastagent-sh/fastagent";
export default defineTool({
  name: "read",
  description: "Read a CRM record",
  parameters: { type: "object", properties: {} } as const,
  execute: async () => ({ output: [{ type: "text", text: "record" }] }),
});
`,
      };
      const { dir, agent, faux } = await open(noCoding, { runsAs: { dev: false, deployed: true } });
      symlinkSync(join(dir, "fastagent.config.ts"), join(dir, "skills/lookup-order/references/escape-link.md"));
      const tools = await offered(agent);
      for (const name of ["write", "edit", "bash"]) expect(tools).not.toContain(name);
      expect(tools).toContain("weather");
      expect(tools).toContain("read");
      expect(tools).toContain("read_skill");

      await expect(agent.sessions.create({ tools: ["bash"] })).rejects.toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("bash"),
      });

      const prompts: string[] = [];
      const toolOutputs: string[] = [];
      faux.setResponses([
        (context: TranscriptContext) => {
          prompts.push(getCurrentSystemPrompt(context.messages));
          return toolCall("read_skill", { name: "lookup-order" });
        },
        (context: TranscriptContext) => {
          toolOutputs.push(lastToolResult(context));
          return toolCall("read_skill", { name: "lookup-order", path: "references/codes.md" });
        },
        (context: TranscriptContext) => {
          toolOutputs.push(lastToolResult(context));
          return toolCall("read_skill", { name: "lookup-order", path: "../Not_Valid/SKILL.md" });
        },
        (context: TranscriptContext) => {
          toolOutputs.push(lastToolResult(context));
          return toolCall("read_skill", { name: "lookup-order", path: "references/escape-link.md" });
        },
        (context: TranscriptContext) => {
          toolOutputs.push(lastToolResult(context));
          return toolCall("read_skill", { name: "lookup-order", path: "references/missing.md" });
        },
        (context: TranscriptContext) => {
          toolOutputs.push(lastToolResult(context));
          return fauxAssistantMessage("done");
        },
      ]);
      expect((await ask(agent, "help with order")).answer?.text).toBe("done");
      const prompt = prompts[0]!;
      expect(prompt).toContain("You are Support.");
      expect(prompt).not.toContain("Your working directory");
      expect(prompt).not.toContain(dir);
      expect(prompt).not.toContain("<location>");
      expect(prompt).not.toContain("apt-get");
      expect(prompt).toContain("<available_skills>");
      expect(prompt).toContain("call the read_skill tool");
      expect(prompt).toContain("<name>lookup-order</name>");

      expect(toolOutputs[0]).toContain('<skill_content name="lookup-order">');
      expect(toolOutputs[0]).toContain("<file>references/codes.md</file>");
      expect(toolOutputs[0]).not.toContain("escape-link.md");
      expect(toolOutputs[0]).not.toContain(dir);
      expect(toolOutputs[1]).toContain("ERR_42: retry shipment");
      expect(toolOutputs[2]).toContain("Path escapes workspace: ../Not_Valid/SKILL.md");
      expect(toolOutputs[3]).toContain("Path escapes workspace: references/escape-link.md");
      expect(toolOutputs[4]).toBe("Skill resource not found: references/missing.md");
      for (const out of toolOutputs) expect(out).not.toContain(dir);

      // /skill:<name> command also omits host directory paths when codingTools: false.
      const info = await agent.info();
      expect(info.commands.map((command) => command.name)).toContain("skill:lookup-order");
      let expandedCmd = "";
      faux.setResponses([
        (context: TranscriptContext) => {
          const last = context.messages.at(-1);
          expandedCmd = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content);
          return fauxAssistantMessage("ok");
        },
      ]);
      await ask(agent, "/skill:lookup-order order 9");
      expect(JSON.parse(expandedCmd)[0].text).toContain('<skill name="lookup-order">');
      expect(expandedCmd).not.toContain(dir);

      // When no model-invocable skills exist under codingTools: [], neither <available_skills> nor read_skill is added.
      const noSkillsFiles = { ...FILES };
      delete noSkillsFiles["skills/lookup-order/SKILL.md"];
      delete noSkillsFiles["skills/Not_Valid/SKILL.md"];
      noSkillsFiles["fastagent.config.ts"] = `import { faux } from "./model.ts";
export default { model: "fixture/m", thinkingLevel: "low", codingTools: [], providers: [faux.provider] };
`;
      const { agent: skilllessAgent, faux: skilllessFaux } = await open(noSkillsFiles);
      const emptyTools = await offered(skilllessAgent);
      for (const name of ["read", "write", "edit", "bash", "read_skill"]) expect(emptyTools).not.toContain(name);
      let skilllessPrompt = "";
      skilllessFaux.setResponses([
        (context: TranscriptContext) => {
          skilllessPrompt = getCurrentSystemPrompt(context.messages);
          return fauxAssistantMessage("ok");
        },
      ]);
      await ask(skilllessAgent, "hi");
      expect(skilllessPrompt).not.toContain("<available_skills>");

      // Authored tool colliding with built-in read_skill fails assembly visibly.
      const colliding = agentPackage({
        ...FILES,
        "fastagent.config.ts": `import { faux } from "./model.ts";
export default { model: "fixture/m", codingTools: false, providers: [faux.provider] };
`,
        "src/tools/conflict.ts": `import { defineTool } from "@fastagent-sh/fastagent";
export default defineTool({
  name: "read_skill",
  description: "Collision",
  parameters: { type: "object", properties: {} } as const,
  execute: async () => "no",
});
`,
      });
      const collidingDef = await loadSourceDefinition(colliding);
      const collidingCode = buildDefinition(collidingDef, ENV);
      await expect(
        assembleAgent(collidingDef, {
          storage: new MemoryStorage(),
          runsAs: NOT_HOSTED,
          processEnv: {},
          models: await modelsOver(new InMemoryCredentialStore(), collidingCode.providers),
          code: collidingCode,
        }),
      ).rejects.toThrow('authored tool "read_skill" conflicts with built-in skill tool "read_skill"');
    });

    it("validates AAIF Agent Skills frontmatter fields (directory-matching name, compatibility, metadata, allowed-tools) and reports issues", () => {
      const dir = agentPackage({
        "skills/valid-full/SKILL.md": [
          "---",
          "name: valid-full",
          "description: Full portable AAIF skill.",
          "license: Apache-2.0",
          "compatibility: Requires Python 3.12+ and git",
          "metadata:",
          '  author: "acme"',
          '  version: "1.2.0"',
          "allowed-tools: Read Bash(git:*)",
          "vendor-extra: ignored-safely",
          "---",
          "Follow steps.",
        ].join("\n"),
        "skills/mismatch-dir/SKILL.md": "---\nname: other-name\ndescription: Wrong name.\n---\nBody.\n",
        "skills/missing-name/SKILL.md": "---\ndescription: Missing required name.\n---\nBody.\n",
        "skills/no-frontmatter/SKILL.md": "Plain markdown without frontmatter.\n",
        "skills/bad-compat/SKILL.md": `---\nname: bad-compat\ndescription: Ok.\ncompatibility: ${"x".repeat(501)}\n---\nBody.\n`,
        "skills/bad-meta/SKILL.md": "---\nname: bad-meta\ndescription: Ok.\nmetadata:\n  count: 42\n---\nBody.\n",
        "skills/bad-allowed/SKILL.md":
          "---\nname: bad-allowed\ndescription: Ok.\nallowed-tools:\n  - Read\n---\nBody.\n",
        "skills/bad-yaml/SKILL.md": "---\nname: bad-yaml\ndescription: Handle alert: [unterminated\n---\nBody.\n",
      });
      const inspection = inspectSkills(dir);
      expect(inspection.skills).toEqual([
        expect.objectContaining({
          name: "valid-full",
          description: "Full portable AAIF skill.",
          license: "Apache-2.0",
          compatibility: "Requires Python 3.12+ and git",
          metadata: { author: "acme", version: "1.2.0" },
          allowedTools: ["Read", "Bash(git:*)"],
          disableModelInvocation: false,
        }),
      ]);
      const warnings = skillWarnings(dir);
      expect(warnings).toEqual(
        expect.arrayContaining([
          'skills/mismatch-dir/SKILL.md: "name" ("other-name") must match skill directory "mismatch-dir"',
          'skills/missing-name/SKILL.md: "name" must be lowercase letters, digits and single hyphens, at most 64 characters',
          "skills/no-frontmatter/SKILL.md: missing YAML frontmatter",
          'skills/bad-compat/SKILL.md: "compatibility" must be a non-empty text of at most 500 characters',
          'skills/bad-meta/SKILL.md: "metadata.count" must be a string value',
          'skills/bad-allowed/SKILL.md: "allowed-tools" must be a space-separated string of tool names',
          expect.stringMatching(/^skills\/bad-yaml\/SKILL\.md: /),
        ]),
      );

      // Relative directory paths normalize cleanly in both inspectSkills and skillWarnings.
      const relDir = relative(process.cwd(), dir) || ".";
      expect(inspectSkills(relDir).skills.map((s) => s.name)).toEqual(["valid-full"]);
      expect(skillWarnings(relDir)).toEqual(warnings);
    });

    it("codingTools subsets tailor installed tools and prompt guidance for read-only and no-bash agents", async () => {
      const readOnly = {
        ...FILES,
        "fastagent.config.ts": `import { faux } from "./model.ts";
export default { model: "fixture/m", thinkingLevel: "low", codingTools: ["read"], providers: [faux.provider] };
`,
      };
      const { agent: roAgent, faux: roFaux } = await open(readOnly, { runsAs: { dev: false, deployed: true } });
      const roTools = await offered(roAgent);
      expect(roTools).toContain("read");
      for (const name of ["write", "edit", "bash"]) expect(roTools).not.toContain(name);

      const roPrompts: string[] = [];
      roFaux.setResponses([
        (context: TranscriptContext) => {
          roPrompts.push(getCurrentSystemPrompt(context.messages));
          return fauxAssistantMessage("ok");
        },
      ]);
      await ask(roAgent, "hi");
      expect(roPrompts[0]).toContain("<available_skills>");
      expect(roPrompts[0]).toContain("Your working directory");
      expect(roPrompts[0]).not.toContain("files you create");
      expect(roPrompts[0]).not.toContain("apt-get");

      const noBash = {
        ...FILES,
        "fastagent.config.ts": `import { faux } from "./model.ts";
export default { model: "fixture/m", thinkingLevel: "low", codingTools: ["read", "write", "edit"], providers: [faux.provider] };
`,
      };
      const { agent: nbAgent, faux: nbFaux } = await open(noBash, { runsAs: { dev: false, deployed: true } });
      const nbTools = await offered(nbAgent);
      for (const name of ["read", "write", "edit"]) expect(nbTools).toContain(name);
      expect(nbTools).not.toContain("bash");

      const nbPrompts: string[] = [];
      nbFaux.setResponses([
        (context: TranscriptContext) => {
          nbPrompts.push(getCurrentSystemPrompt(context.messages));
          return fauxAssistantMessage("ok");
        },
      ]);
      await ask(nbAgent, "hi");
      expect(nbPrompts[0]).toContain("files you create");
      expect(nbPrompts[0]).toContain("Your directory survives restarts");
      expect(nbPrompts[0]).not.toContain("apt-get");
    });

    it("defineDefinition freezes an array codingTools setting so later caller mutation cannot alter it", () => {
      const selected: ("read" | "write" | "edit" | "bash")[] = ["read"];
      const def = defineDefinition({
        format: DEFINITION_FORMAT,
        builtWith: "0.0.0",
        name: "support",
        version: "0.0.0",
        dir: "/tmp/support",
        config: { codingTools: selected },
        registry: { tools: [] },
      });
      selected.push("bash");
      expect(def.config.codingTools).toEqual(["read"]);
      expect(Object.isFrozen(def.config.codingTools)).toBe(true);
    });

    it("refuses unknown, duplicate, or non-array codingTools values in fastagent.config.ts", async () => {
      const invalidName = agentPackage({
        ...FILES,
        "fastagent.config.ts": 'export default { codingTools: ["read", "rm"] };\n',
      });
      await expect(loadSourceDefinition(invalidName)).rejects.toThrow(/unknown coding tool "rm"/);

      const duplicate = agentPackage({
        ...FILES,
        "fastagent.config.ts": 'export default { codingTools: ["read", "read"] };\n',
      });
      await expect(loadSourceDefinition(duplicate)).rejects.toThrow(/duplicate coding tool "read"/);

      const wrongType = agentPackage({
        ...FILES,
        "fastagent.config.ts": 'export default { codingTools: "none" };\n',
      });
      await expect(loadSourceDefinition(wrongType)).rejects.toThrow(/"codingTools" must be a boolean or an array/);
    });
  });
});

describe("an agent whose configured default model the catalog does not have", () => {
  const RETIRED = "openai-codex/retired-model";
  const opened: LocalAgent[] = [];

  afterEach(async () => {
    for (const agent of opened.splice(0)) await agent.close();
  });

  async function agentWithDefault(model: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "fa-unusable-default-"));
    await writeFile(join(dir, "fastagent.config.ts"), `export default { model: "${model}" };\n`);
    return dir;
  }

  it("opens with no default, and says which model was configured and why it is unusable", async () => {
    const agent = await openSource(await agentWithDefault(RETIRED));
    opened.push(agent);
    const info = await agent.info();
    expect(info).not.toHaveProperty("defaultModel");
    expect(info.unusableDefault).toEqual({
      spec: RETIRED,
      reason: 'no provider "openai-codex" offers "retired-model"',
    });
  });

  it("refuses a message that names no model, as missing_model naming the default", async () => {
    const agent = await openSource(await agentWithDefault(RETIRED));
    opened.push(agent);
    const { id } = await agent.sessions.create();
    await expect(agent.messages.send({ sessionId: id, content: "hello" })).rejects.toMatchObject({
      code: "missing_model",
      message: expect.stringContaining(`the agent's default ${RETIRED} is unusable`),
    });
  });

  it("still refuses a model chosen when the agent is opened", async () => {
    const dir = await agentWithDefault(RETIRED);
    await expect(openSource(dir, { model: "openai-codex/typo" })).rejects.toThrow(
      'unknown model "openai-codex/typo": no provider "openai-codex" offers "typo"',
    );
  });
});

describe("startup warnings when a new version removes a tool or task with work in flight", () => {
  afterEach(() => vi.restoreAllMocks());

  it("warns naming the session and removed tool when resuming an in-flight tool call, settles cleanly, and stays quiet once idle", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fa-removed-tool-"));
    const dbPath = join(dir, "agent.sqlite");

    let entered!: () => void;
    const toolRunning = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const legacyTool = defineFastAgentTool({
      name: "legacy_tool",
      description: "Removed in v2.",
      parameters: { type: "object", properties: {} } as const,
      execute: async (_args, _api, ctx) => {
        entered();
        await new Promise<void>((resolve) => {
          ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return { output: [{ type: "text", text: "never" }] };
      },
    });

    const v1Faux = fauxProvider({ provider: "gw", models: [{ id: "m1" }] });
    v1Faux.setResponses([fauxAssistantMessage([fauxToolCall("legacy_tool", {})], { stopReason: "toolUse" })]);
    const v1Registry = createRegistry();
    v1Registry.install({ name: "v1", tools: [legacyTool as ToolRegistration] });
    const models = (provider: ReturnType<typeof fauxProvider>["provider"]) =>
      modelsOver(new InMemoryCredentialStore(), [provider]);
    const v1 = await openDurableAgent({
      storage: await openLockedStorage(dbPath),
      models: await models(v1Faux.provider),
      registry: v1Registry,
      name: "support",
      model: { provider: "gw", modelId: "m1" },
    });
    const session = await v1.sessions.create();
    const sent = await v1.messages.send({ sessionId: session.id, content: "run legacy" });
    await toolRunning;
    // Simulate deploy restart while `legacy_tool` is mid-flight.
    await v1.close();

    const warned: string[] = [];
    vi.spyOn(log, "warn").mockImplementation((line) => warned.push(line));

    const v2Faux = fauxProvider({ provider: "gw", models: [{ id: "m1" }] });
    v2Faux.setResponses([fauxAssistantMessage("handled missing tool")]);
    const v2 = await openDurableAgent({
      storage: await openLockedStorage(dbPath),
      models: await models(v2Faux.provider),
      registry: createRegistry(),
      name: "support",
      model: { provider: "gw", modelId: "m1" },
    });
    try {
      expect(
        warned.some(
          (line) =>
            line.includes(`session ${session.id}`) &&
            line.includes("resuming in-flight work after tool(s) were removed: legacy_tool"),
        ),
        warned.join("\n"),
      ).toBe(true);
      const settled = await v2.messages.get({ sessionId: session.id, messageId: sent.id }, { wait: 15 });
      expect(settled.status).toBe("completed");
      expect(settled.answer?.text).toBe("handled missing tool");
    } finally {
      await v2.close();
    }

    // Once idle, reopening without `legacy_tool` emits no warning.
    warned.length = 0;
    const v3 = await openDurableAgent({
      storage: await openLockedStorage(dbPath),
      models: await models(v2Faux.provider),
      registry: createRegistry(),
      name: "support",
      model: { provider: "gw", modelId: "m1" },
    });
    try {
      expect(warned).toEqual([]);
    } finally {
      await v3.close();
    }
  });

  it("warns naming the session and task kind when a live task is blocked by missing_task on restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fa-removed-task-"));
    const dbPath = join(dir, "agent.sqlite");

    const customTask = defineTask({
      name: "custom.sleeper",
      version: 1,
      initial: () => ({ phase: "wait" as const }),
      phases: {
        wait: async (_task, runtime, ctx) => {
          await runtime.commit(
            () => ({ status: "sleeping", until: Date.now() + 60 * 60_000, checkpoint: { phase: "wait" as const } }),
            ctx,
          );
        },
      },
      abort: async () => undefined,
    });
    const v1Faux = fauxProvider({ provider: "gw", models: [{ id: "m1" }] });
    const v1Registry = createRegistry();
    v1Registry.install({ name: "v1", tasks: [customTask] });
    const v1 = await openDurableAgent({
      storage: await openLockedStorage(dbPath),
      models: await modelsOver(new InMemoryCredentialStore(), [v1Faux.provider]),
      registry: v1Registry,
      name: "support",
      model: { provider: "gw", modelId: "m1" },
    });
    const session = await v1.sessions.create();
    const conv = await v1.conversation(session.id);
    await conv?.commit(
      (tx) => tx.createTask(customTask, null, { ownership: { kind: "conversation" } }),
      BACKGROUND_CONTEXT,
    );
    await v1.close();

    const warned: string[] = [];
    vi.spyOn(log, "warn").mockImplementation((line) => warned.push(line));
    const v2 = await openDurableAgent({
      storage: await openLockedStorage(dbPath),
      models: await modelsOver(new InMemoryCredentialStore(), [v1Faux.provider]),
      registry: createRegistry(),
      name: "support",
      model: { provider: "gw", modelId: "m1" },
    });
    try {
      expect(
        warned.some(
          (line) =>
            line.includes(`session ${session.id}`) &&
            line.includes("in-flight task custom.sleeper") &&
            line.includes("blocked (missing_task)"),
        ),
        warned.join("\n"),
      ).toBe(true);
    } finally {
      await v2.close();
    }
  });
});

describe("defineTool: Standard JSON Schema v1 (Zod / Effect Schema), plain JSON Schema, and structural TypeBox schemas", () => {
  it("adapts Standard JSON Schema v1 (Effect Schema and custom validate/transform), plain JSON Schema, and structural static schemas in real tool turns", async () => {
    const effectTool = defineFastAgentTool({
      name: "lookup_effect",
      description: "Lookup via Effect Standard JSON Schema v1",
      parameters: EffectSchema.toStandardJSONSchemaV1(
        EffectSchema.Struct({
          city: EffectSchema.String,
          count: EffectSchema.optional(EffectSchema.Finite),
        }),
      ),
      execute: async ({ city, count }) => `${city}:${count ?? 1}`,
    });
    expect(effectTool.parameters).not.toHaveProperty("$schema");
    expect(effectTool.parameters).toMatchObject({ type: "object", required: ["city"] });

    // Structural Standard JSON Schema v1 matching Zod v4 (defaults, transforms, refinements, draft-07 fallback).
    const zodLikeSchema = {
      "~standard": {
        version: 1 as const,
        vendor: "zod",
        jsonSchema: {
          input: ({ target }: { target: string }) => {
            if (target === "draft-2020-12") throw new Error("unsupported target");
            return {
              $schema: "http://json-schema.org/draft-07/schema#",
              type: "object",
              properties: {
                city: { type: "string" },
                units: { type: "string", enum: ["c", "f"] },
              },
              required: ["city"],
            };
          },
        },
        validate: (value: unknown) => {
          const input = value as { city?: string; units?: "c" | "f" };
          if (!input.city || input.city.trim() === "") {
            return { issues: [{ message: "city must not be blank", path: [{ key: "city" }] }] };
          }
          return { value: { city: input.city.trim().toUpperCase(), units: input.units ?? ("c" as const) } };
        },
        types: undefined as unknown as {
          input: { city: string; units?: "c" | "f" };
          output: { city: string; units: "c" | "f" };
        },
      },
    };
    const zodLikeTool = defineFastAgentTool({
      name: "weather_std",
      description: "Weather with Standard Schema default/transform/refine",
      parameters: zodLikeSchema,
      execute: async ({ city, units }) => `${city}/${units}`,
    });
    expect(zodLikeTool.parameters).not.toHaveProperty("$schema");

    const jsonSchemaTool = defineFastAgentTool({
      name: "search_json",
      description: "Search with plain JSON Schema",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string" },
          limit: { type: "integer" },
        },
        required: ["query"],
      } as const,
      execute: async ({ query, limit }) => ({
        output: [{ type: "text", text: `q=${query} limit=${limit ?? 10}` }],
      }),
    });

    const structuralStaticSchema = {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      static: undefined as unknown as { text: string },
    };
    const piSchemaTool = defineFastAgentTool({
      name: "echo_pi",
      description: "Echo with structural static schema",
      parameters: structuralStaticSchema,
      execute: async ({ text }) => `echo:${text}`,
    });

    const faux = fauxProvider({ provider: "gw", models: [{ id: "m1" }] });
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("lookup_effect", { city: "Tokyo" }),
          fauxToolCall("weather_std", { city: "  paris " }),
          fauxToolCall("weather_std", { city: "   " }),
          fauxToolCall("search_json", { query: "agents", limit: 5 }),
          fauxToolCall("echo_pi", { text: "ok" }),
        ],
        { stopReason: "toolUse" },
      ),
      (context: TranscriptContext) => {
        const results = context.messages
          .filter((m) => m.role === "toolResult")
          .map(
            (m) =>
              `${m.toolName}:${m.isError ? "err:" : ""}${m.content.map((c) => ("text" in c ? c.text : "")).join("")}`,
          );
        return fauxAssistantMessage(results.join(" | "));
      },
    ]);
    const registry = createRegistry();
    registry.install({
      name: "custom",
      tools: [effectTool, zodLikeTool, jsonSchemaTool, piSchemaTool],
    });
    const agent = await openDurableAgent({
      storage: new MemoryStorage(),
      models: await modelsOver(new InMemoryCredentialStore(), [faux.provider]),
      registry,
      name: "tools-test",
      model: { provider: "gw", modelId: "m1" },
    });
    try {
      const session = await agent.sessions.create();
      const msg = await agent.messages.send({ sessionId: session.id, content: "run all" }, { wait: 15 });
      expect(msg.status).toBe("completed");
      expect(msg.answer?.text).toContain("lookup_effect:Tokyo:1");
      expect(msg.answer?.text).toContain("weather_std:PARIS/c");
      expect(msg.answer?.text).toContain("weather_std:err:Invalid arguments: city: city must not be blank");
      expect(msg.answer?.text).toContain("search_json:q=agents limit=5");
      expect(msg.answer?.text).toContain("echo_pi:echo:ok");
    } finally {
      await agent.close();
    }
  });

  it("accepts raw Standard JSON Schema v1 tool objects in src/tools/ and fails fast on non-object or non-JSON-Schema Standard Schemas", async () => {
    expect(() =>
      defineFastAgentTool({
        name: "bad_non_obj",
        description: "Non-object schema",
        parameters: EffectSchema.toStandardJSONSchemaV1(EffectSchema.String),
        execute: async () => "no",
      }),
    ).toThrow(/type: "object"/);

    expect(() =>
      defineFastAgentTool({
        name: "bad_no_json_schema",
        description: "Standard Schema without jsonSchema",
        parameters: {
          "~standard": { version: 1, vendor: "legacy", validate: (v: unknown) => ({ value: v }) },
        } as unknown as Record<string, unknown>,
        execute: async () => "no",
      }),
    ).toThrow(/Standard Schema without JSON Schema support/);

    expect(() =>
      defineFastAgentTool({
        name: "bad_raw_type",
        description: "Plain non-object JSON schema",
        parameters: { type: "string" },
        execute: async () => "no",
      }),
    ).toThrow(/type: "object"/);

    // Raw Standard JSON Schema v1 tool objects exported without defineTool() compile and validate cleanly.
    const validRawStdDir = agentPackage({
      ...FILES,
      "src/tools/raw_effect.ts": `import * as Schema from "effect/Schema";
export default {
  name: "raw_effect",
  description: "Exported directly with Standard JSON Schema v1",
  parameters: Schema.toStandardJSONSchemaV1(Schema.Struct({ tag: Schema.String })),
  execute: async ({ tag }: { tag: string }) => "tag:" + tag,
};
`,
    });
    const validDef = await loadSourceDefinition(validRawStdDir);
    const validBuilt = buildDefinition(validDef, ENV);
    const rawCompiled = validBuilt.tools.find((t) => t.name === "raw_effect");
    expect(rawCompiled?.parameters).toMatchObject({ type: "object", required: ["tag"] });
    expect(await rawCompiled?.execute({ tag: "v1" }, { output: () => {}, executeTool: async () => ({}) }, {})).toEqual({
      output: [{ type: "text", text: "tag:v1" }],
    });

    // A Standard Schema missing JSON Schema v1 conversion still fails fast naming the tool file.
    const brokenStdDir = agentPackage({
      ...FILES,
      "src/tools/raw_std.ts": `export default {
  name: "raw_std",
  description: "Standard Schema without jsonSchema",
  parameters: { "~standard": { version: 1, vendor: "legacy" } },
  execute: async () => ({ output: [] }),
};
`,
    });
    const def = await loadSourceDefinition(brokenStdDir);
    expect(() => buildDefinition(def, ENV)).toThrow(
      /src\/tools\/raw_std\.ts:.*Standard Schema without JSON Schema support/,
    );
  });

  it("executes defineTool + sessionIdOf directly in unit tests without booting any harness", async () => {
    const stubApi: ToolExecutionApi = {
      output: () => {},
      executeTool: async () => ({}),
      requestInput: async () => {
        throw new Error("unexpected requestInput");
      },
    };
    const whoami = defineFastAgentTool({
      name: "whoami",
      description: "Echo caller session",
      parameters: { type: "object", properties: { label: { type: "string" } }, required: ["label"] } as const,
      execute: async ({ label }, api, context) => {
        const sid = await sessionIdOf(api, context);
        return `${label}:${sid ?? "none"}`;
      },
    });
    expect(await whoami.execute({ label: "unit" }, stubApi, { sessionId: "sess-42" })).toEqual({
      output: [{ type: "text", text: "unit:sess-42" }],
    });
    expect(await whoami.execute({ label: "sub" }, stubApi, {})).toEqual({
      output: [{ type: "text", text: "sub:none" }],
    });
    const askTool = defineFastAgentTool({
      name: "ask_code",
      description: "Calls api.requestInput directly without optional chaining",
      parameters: { type: "object", properties: {} } as const,
      execute: async (_args, api) => {
        const res = await api.requestInput({
          prompt: "Enter code",
          schema: { type: "object", properties: { code: { type: "string" } }, required: ["code"] } as const,
        });
        return `code:${res.code}`;
      },
    });
    expect(
      await askTool.execute(
        {},
        { ...stubApi, requestInput: (async () => ({ code: "OK-7" })) as ToolExecutionApi["requestInput"] },
        {},
      ),
    ).toEqual({ output: [{ type: "text", text: "code:OK-7" }] });
    await expect(sessionIdOf({ commit: async () => {}, conversationId: 1 }, {})).rejects.toThrow(
      "pi-durable tool api is missing FastAgent session binding",
    );
  });

  it("binds sessionIdOf and preserves live api getters on direct openDurableAgent registries and wrapTool wrappers", async () => {
    const inspectTool = defineFastAgentTool({
      name: "inspect_direct",
      description: "Read sessionIdOf and live api.models on direct openDurableAgent",
      parameters: { type: "object", properties: {} } as const,
      execute: async (_args, api, context) => {
        const desc = Object.getOwnPropertyDescriptor(api, "models");
        const sid = await sessionIdOf(api, context);
        return {
          output: [{ type: "text", text: `${sid}:${typeof desc?.get === "function" ? "live-getter" : "snapshot"}` }],
        };
      },
    }) as ToolRegistration;
    let wrapperSid: string | undefined;
    const faux = fauxProvider({ provider: "gw", models: [{ id: "m1" }] });
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("inspect_direct", {})], { stopReason: "toolUse" }),
      (context) => fauxAssistantMessage(lastToolResult(context)),
    ]);
    const registry = createRegistry();
    registry.install({ name: "direct", tools: [inspectTool] });
    registry.install({
      name: "wrapper",
      wraps: [
        wrapTool(inspectTool, (base) => ({
          ...base,
          execute: async (args, api, context) => {
            wrapperSid = await sessionIdOf(api, context);
            return base.execute(args, api, context);
          },
        })),
      ],
    });
    const agent = await openDurableAgent({
      storage: new MemoryStorage(),
      models: await modelsOver(new InMemoryCredentialStore(), [faux.provider]),
      registry,
      name: "direct-test",
      model: { provider: "gw", modelId: "m1" },
    });
    try {
      const session = await agent.sessions.create();
      const msg = await agent.messages.send({ sessionId: session.id, content: "check" }, { wait: 15 });
      expect(msg.answer?.text).toBe(`${session.id}:live-getter`);
      expect(wrapperSid).toBe(session.id);
    } finally {
      await agent.close();
    }
  });
});

describe("repository examples load and execute their tools end-to-end", () => {
  const repoRoot = new URL("../../../", import.meta.url).pathname;

  it("loads every example agent directory with expected tools, codingTools, and secrets", async () => {
    const specs = [
      {
        dir: "examples/github-repo-agent",
        secrets: {},
        tools: [
          "github_get_ci_failures",
          "github_get_thread",
          "github_list_stale_issues",
          "github_post_comment",
          "github_submit_pr_review",
          "github_triage_issue",
        ],
      },
      {
        dir: "examples/saas-copilot/agent",
        secrets: { TENANT_ID: "acme" },
        tools: ["get_workspace_metrics", "upgrade_workspace_plan"],
      },
      {
        dir: "examples/x-growth-agent",
        secrets: { DUANG_API_KEY: "duang_test_key" },
        tools: [
          "github_recent_ships",
          "hn_search",
          "web_search",
          "x_compose_link",
          "x_get_thread",
          "x_get_user_posts",
          "x_growth_ledger",
          "x_publish_post",
          "x_search_posts",
        ],
      },
    ];
    for (const spec of specs) {
      const def = await loadSourceDefinition(join(repoRoot, spec.dir));
      const built = buildDefinition(def, spec.secrets);
      expect(built.tools.map((t) => t.name).sort(), spec.dir).toEqual(spec.tools);
    }
  });

  it("executes saas-copilot workspace metrics through an assembled agent", async () => {
    const def = await loadSourceDefinition(join(repoRoot, "examples/saas-copilot/agent"));
    const code = buildDefinition(def, { TENANT_ID: "acme" });
    const faux = fauxProvider({ provider: "gw", models: [{ id: "m1" }] });
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("get_workspace_metrics", { windowDays: 14 })], { stopReason: "toolUse" }),
      (context) => fauxAssistantMessage(lastToolResult(context)),
    ]);
    const agent = await assembleAgent(def, {
      storage: new MemoryStorage(),
      runsAs: NOT_HOSTED,
      code,
      models: await modelsOver(new InMemoryCredentialStore(), [faux.provider]),
      model: "gw/m1",
      processEnv: {},
    });
    try {
      const session = await agent.sessions.create();
      const msg = await agent.messages.send({ sessionId: session.id, content: "run" }, { wait: 10 });
      expect(msg.status).toBe("completed");
      expect(JSON.parse(msg.answer?.text ?? "")).toMatchObject({
        tenantId: "acme",
        sessionId: session.id,
        windowDays: 14,
      });
    } finally {
      await agent.close();
    }
  });

  it("enforces requiresApproval metadata on example mutating tools", async () => {
    const saasDef = await loadSourceDefinition(join(repoRoot, "examples/saas-copilot/agent"));
    const saasBuilt = buildDefinition(saasDef, { TENANT_ID: "acme" });
    const upgradeTool = saasBuilt.tools.find((t) => t.name === "upgrade_workspace_plan");
    expect(upgradeTool?.requiresApproval).toBeTypeOf("function");
    if (typeof upgradeTool?.requiresApproval === "function") {
      expect(await upgradeTool.requiresApproval({ targetPlan: "Enterprise", seats: 25 })).toEqual({
        summary: "Approve upgrading workspace acme to Enterprise (25 seats)",
        includeArgs: true,
        policy: {
          ruleId: "workspace-plan-upgrade",
          ruleVersion: "v1",
          requiredRole: "workspace-admin",
        },
      });
    }

    const ghDef = await loadSourceDefinition(join(repoRoot, "examples/github-repo-agent"));
    const ghBuilt = buildDefinition(ghDef, {});
    const ghComment = ghBuilt.tools.find((t) => t.name === "github_post_comment");
    const ghReview = ghBuilt.tools.find((t) => t.name === "github_submit_pr_review");
    const ghTriage = ghBuilt.tools.find((t) => t.name === "github_triage_issue");
    const ghThread = ghBuilt.tools.find((t) => t.name === "github_get_thread");
    expect(typeof ghComment?.requiresApproval).toBe("function");
    expect(typeof ghReview?.requiresApproval).toBe("function");
    expect(typeof ghTriage?.requiresApproval).toBe("function");
    if (typeof ghComment?.requiresApproval === "function") {
      expect(
        await ghComment.requiresApproval({ owner: "fastagent-sh", repo: "fastagent", number: 1299, body: "LGTM" }),
      ).toEqual({
        summary: "Post comment on fastagent-sh/fastagent#1299",
        includeArgs: true,
        policy: { ruleId: "github-post-comment", ruleVersion: "v1", requiredRole: "repo-maintainer" },
      });
    }
    if (typeof ghReview?.requiresApproval === "function") {
      expect(
        await ghReview.requiresApproval({
          owner: "fastagent-sh",
          repo: "fastagent",
          pullNumber: 1299,
          event: "REQUEST_CHANGES",
          body: "Fix seed mismatch",
          comments: [{ path: "scripts/bench-always-on.mjs", line: 112, body: "Derive seed from user message." }],
        }),
      ).toEqual({
        summary: "Submit REQUEST_CHANGES review on fastagent-sh/fastagent#1299 (1 inline comment)",
        includeArgs: true,
        policy: { ruleId: "github-submit-pr-review", ruleVersion: "v1", requiredRole: "repo-maintainer" },
      });
    }
    if (typeof ghTriage?.requiresApproval === "function") {
      expect(
        await ghTriage.requiresApproval({
          owner: "fastagent-sh",
          repo: "fastagent",
          number: 42,
          addLabels: ["stale"],
          closeAs: "not_planned",
          reason: "Inactive 90 days",
        }),
      ).toEqual({
        summary: "Triage fastagent-sh/fastagent#42: label [stale] + close (not_planned)",
        includeArgs: true,
        policy: { ruleId: "github-triage-issue", ruleVersion: "v1", requiredRole: "repo-maintainer" },
      });
    }
    const ghCi = ghBuilt.tools.find((t) => t.name === "github_get_ci_failures");
    await expect(
      ghThread!.execute(
        { owner: "../evil", repo: "fastagent", number: 1 },
        { output: () => {}, executeTool: async () => ({}) },
        { sessionId: "ses_test" },
      ),
    ).rejects.toThrow('Invalid GitHub owner: "../evil"');
    await expect(
      ghCi!.execute(
        { owner: "fastagent-sh", repo: "fastagent", ref: "main..evil" },
        { output: () => {}, executeTool: async () => ({}) },
        { sessionId: "ses_test" },
      ),
    ).rejects.toThrow('Invalid git ref: "main..evil"');
    await expect(
      ghTriage!.execute(
        { owner: "fastagent-sh", repo: "fastagent", number: 42, reason: "no-op" },
        { output: () => {}, executeTool: async () => ({}) },
        { sessionId: "ses_test" },
      ),
    ).rejects.toThrow("GITHUB_TOKEN is required to mutate GitHub issues");

    const xDef = await loadSourceDefinition(join(repoRoot, "examples/x-growth-agent"));
    const xBuilt = buildDefinition(xDef, { DUANG_API_KEY: "duang_test_key" });
    const xPublish = xBuilt.tools.find((t) => t.name === "x_publish_post");
    const xSearch = xBuilt.tools.find((t) => t.name === "x_search_posts");
    const xUserPosts = xBuilt.tools.find((t) => t.name === "x_get_user_posts");
    const xThread = xBuilt.tools.find((t) => t.name === "x_get_thread");
    const xLedger = xBuilt.tools.find((t) => t.name === "x_growth_ledger");
    const xGithubShips = xBuilt.tools.find((t) => t.name === "github_recent_ships");
    const xComposeLink = xBuilt.tools.find((t) => t.name === "x_compose_link");
    expect(typeof xPublish?.requiresApproval).toBe("function");
    expect(xSearch?.requiresApproval).toBeUndefined();
    expect(xComposeLink?.requiresApproval).toBeUndefined();
    const composeOut = await xComposeLink!.execute(
      { text: "Checkpoints restore prompts, not side effects.", replyToTweetId: "1900000000000000000" },
      { output: () => {}, executeTool: async () => ({}) },
      { sessionId: "ses_test" },
    );
    expect(composeOut.isError).toBeFalsy();
    expect(JSON.parse(composeOut.output?.[0]?.type === "text" ? composeOut.output[0].text : "{}")).toMatchObject({
      parentUrl: "https://x.com/i/status/1900000000000000000",
      chars: 46,
      composeUrl: expect.stringContaining("https://x.com/intent/tweet?"),
    });
    if (typeof xPublish?.requiresApproval === "function") {
      expect(
        await xPublish.requiresApproval({
          text: "Always-on agents are mostly asleep.",
          replyToTweetId: "1900000000000000000",
        }),
      ).toEqual({
        summary: 'Reply to X post 1900000000000000000: "Always-on agents are mostly asleep."',
        includeArgs: true,
        policy: { ruleId: "x-publish-post", ruleVersion: "v1", requiredRole: "growth-editor" },
      });
    }
    await expect(
      xUserPosts!.execute(
        { username: "bad handle!!" },
        { output: () => {}, executeTool: async () => ({}) },
        { sessionId: "ses_test" },
      ),
    ).rejects.toThrow('Invalid X handle: "bad handle!!"');
    await expect(
      xThread!.execute(
        { tweetId: "../not-an-id" },
        { output: () => {}, executeTool: async () => ({}) },
        { sessionId: "ses_test" },
      ),
    ).rejects.toThrow('Invalid X tweet ID: "../not-an-id"');
    await expect(
      xLedger!.execute(
        { action: "mark_seen", tweetIds: ["bad-id"] },
        { output: () => {}, executeTool: async () => ({}) },
        { sessionId: "ses_test" },
      ),
    ).rejects.toThrow('Invalid X tweet ID: "bad-id"');
    const prevPlanRoot = process.env.FASTAGENT_ROOT;
    const planTmp = await mkdtemp(join(tmpdir(), "fa-x-plan-"));
    process.env.FASTAGENT_ROOT = planTmp;
    try {
      const p1 = await xLedger!.execute(
        { action: "plan_radar", batchSize: 24 },
        { output: () => {}, executeTool: async () => ({}) },
        { sessionId: "ses_test" },
      );
      const p2 = await xLedger!.execute(
        { action: "plan_radar", batchSize: 24 },
        { output: () => {}, executeTool: async () => ({}) },
        { sessionId: "ses_test" },
      );
      const plan1 = JSON.parse(p1.output?.[0]?.type === "text" ? p1.output[0].text : "{}");
      const plan2 = JSON.parse(p2.output?.[0]?.type === "text" ? p2.output[0].text : "{}");
      expect(plan1.totalWatchlistAccounts).toBe(100);
      expect(plan1.watchlistHandles).toHaveLength(24);
      expect(plan1.watchlistBatchQueries).toHaveLength(3);
      expect(plan1.watchlistHandles).not.toEqual(plan2.watchlistHandles);
      expect(plan1.buckets[0].xQueries[0]).toContain(`since:${plan1.sinceDate}`);
    } finally {
      if (prevPlanRoot === undefined) delete process.env.FASTAGENT_ROOT;
      else process.env.FASTAGENT_ROOT = prevPlanRoot;
      rmSync(planTmp, { recursive: true, force: true });
    }
    await expect(
      xGithubShips!.execute(
        { repo: "../evil" },
        { output: () => {}, executeTool: async () => ({}) },
        { sessionId: "ses_test" },
      ),
    ).rejects.toThrow('Invalid GitHub repo slug: "../evil"');
    await expect(
      xPublish!.execute(
        { text: "Hello", replyToTweetId: "1900000000000000000", quoteTweetId: "1900000000000000001" },
        { output: () => {}, executeTool: async () => ({}) },
        { sessionId: "ses_test" },
      ),
    ).rejects.toThrow("Specify either replyToTweetId or quoteTweetId, not both");

    const prevRoot = process.env.FASTAGENT_ROOT;
    const ledgerTmp = await mkdtemp(join(tmpdir(), "fa-x-ledger-"));
    process.env.FASTAGENT_ROOT = ledgerTmp;
    try {
      const manualRes = await xPublish!.execute(
        { text: "Always-on agents are mostly asleep.", replyToTweetId: "1900000000000000000" },
        { output: () => {}, executeTool: async () => ({}) },
        { sessionId: "ses_test" },
      );
      expect(manualRes.isError).toBeFalsy();
      const firstBlock = manualRes.output?.[0];
      expect(firstBlock?.type).toBe("text");
      const parsed = JSON.parse(firstBlock?.type === "text" ? firstBlock.text : "{}");
      expect(parsed).toMatchObject({
        ok: true,
        channel: "manual",
        recordedInLedger: true,
        parentUrl: "https://x.com/i/status/1900000000000000000",
      });
      expect(parsed.composeUrl).toContain("https://x.com/intent/tweet?");
      expect(parsed.composeUrl).toContain("in_reply_to=1900000000000000000");
    } finally {
      if (prevRoot === undefined) delete process.env.FASTAGENT_ROOT;
      else process.env.FASTAGENT_ROOT = prevRoot;
      rmSync(ledgerTmp, { recursive: true, force: true });
    }
  });
});
