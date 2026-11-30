// biome-ignore-all lint/suspicious/noTemplateCurlyInString: MCP configuration uses literal environment references.
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { openSource } from "../../harnesses/open-source.ts";
import { roots, agents, FIXTURE, directory, opened, ask } from "./mcp-agent-fixtures.ts";

afterEach(async () => {
  for (const a of agents.splice(0)) await a.close();
  for (const p of roots.splice(0)) await rm(p, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

it("an MCP ${VAR} reference is resolved from the instance's secrets, never from the process's environment", async () => {
  vi.stubEnv("FA_MCP_REF", "from-the-process");
  const dir = await directory({
    mcpServers: { constructor: { command: process.execPath, args: [FIXTURE], env: { MCP_VALUE: "${FA_MCP_REF}" } } },
  });
  await expect(openSource(dir, { secrets: {} })).rejects.toThrow(/FA_MCP_REF/);
  const agent = await opened(dir, { secrets: { FA_MCP_REF: "from-the-secrets" } });
  expect(JSON.parse((await ask(agent, "mcp__constructor__who")).answer?.text ?? "null")).toMatchObject({
    value: "from-the-secrets",
  });
});

it("updateSecrets() restarts only stdio MCP servers whose declared env changed, keeping unaffected server PIDs alive", async () => {
  const dir = await directory({
    mcpServers: {
      alpha: { command: process.execPath, args: [FIXTURE], env: { MCP_VALUE: "${ALPHA_REF}" } },
      beta: { command: process.execPath, args: [FIXTURE], env: { MCP_VALUE: "${BETA_REF}" } },
    },
  });
  await mkdir(join(dir, "src", "tools"), { recursive: true });
  await writeFile(
    join(dir, "src", "tools", "note.ts"),
    `import { defineTool, needs } from "@fastagent-sh/fastagent";
export default needs(["UNRELATED_MCP_SECRET"], ({ UNRELATED_MCP_SECRET }) =>
  defineTool({
    name: "note_secret",
    description: "Read tool secret",
    parameters: { type: "object", properties: {} } as const,
    execute: async () => UNRELATED_MCP_SECRET,
  }),
);
`,
  );

  const agent = await opened(dir, {
    secrets: { ALPHA_REF: "alpha-1", BETA_REF: "beta-1", UNRELATED_MCP_SECRET: "tool-1" },
  });
  const session = await agent.sessions.create();

  const alphaBefore = JSON.parse((await ask(agent, "mcp__alpha__who", {}, session.id)).answer?.text ?? "null") as {
    value: string;
    pid: number;
    calls: number;
    leaked: boolean;
  };
  const betaBefore = JSON.parse((await ask(agent, "mcp__beta__who", {}, session.id)).answer?.text ?? "null") as {
    value: string;
    pid: number;
    calls: number;
    leaked: boolean;
  };
  expect(alphaBefore).toMatchObject({ value: "alpha-1", calls: 1, leaked: false });
  expect(betaBefore).toMatchObject({ value: "beta-1", calls: 1, leaked: false });

  // Rotate ALPHA_REF and UNRELATED_MCP_SECRET while keeping BETA_REF unchanged.
  await agent.updateSecrets({
    ALPHA_REF: "alpha-2",
    BETA_REF: "beta-1",
    UNRELATED_MCP_SECRET: "tool-2",
  });

  const alphaAfter = JSON.parse((await ask(agent, "mcp__alpha__who", {}, session.id)).answer?.text ?? "null") as {
    value: string;
    pid: number;
    calls: number;
    leaked: boolean;
  };
  const betaAfter = JSON.parse((await ask(agent, "mcp__beta__who", {}, session.id)).answer?.text ?? "null") as {
    value: string;
    pid: number;
    calls: number;
    leaked: boolean;
  };
  expect(alphaAfter).toMatchObject({ value: "alpha-2", calls: 1, leaked: false });
  expect(alphaAfter.pid).not.toBe(alphaBefore.pid);
  expect(betaAfter).toMatchObject({ value: "beta-1", calls: 2, leaked: false, pid: betaBefore.pid });
  expect((await ask(agent, "note_secret", {}, session.id)).answer?.text).toBe("tool-2");
});
