import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentWorkspace, runInProcess, withRepoModules } from "../../doubles/cli-run.ts";
import { connectAuth } from "@fastagent-sh/client/auth";
import { openSource } from "../../harnesses/open-source.ts";
import { CODEX_MODEL } from "../../doubles/codex-model.ts";

// enterAgentEnv installs the proxy fetch, which swaps this process's fetch with no way back.
vi.mock("../../../packages/fastagent/src/proxy.ts", () => ({
  installProxyFetch: vi.fn(),
  closeProxyFetch: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("cli: login and models", () => {
  it("login OUTSIDE an agent announces the global credential — the scope switch is never silent", async () => {
    // Every other command refuses a non-agent dir; login has the one legitimate fallback (there is no
    // project credential to write). It must SAY so: the global file is not what dev/start in a real
    // agent would read, so a silent switch would strand the credential invisibly.
    const home = await mkdtemp(join(tmpdir(), "fa-login-global-home-"));
    const cwd = await mkdtemp(join(tmpdir(), "fa-login-global-"));
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
    const { code, stderr } = await runInProcess(["login", "no-such-provider"], cwd, env);
    expect(code).not.toBe(0);
    // The marker names itself, at both positions the lookup checks.
    expect(stderr).toMatch(/no agent here \(no fastagent\.config\.ts\)/);
    await expect(stat(join(cwd, ".secrets"))).rejects.toMatchObject({ code: "ENOENT" }); // nothing created in the non-agent dir

    // Standing INSIDE an agent is NOT "outside an agent" — findAgentDir refuses that position with
    // its own way out, and login must tell the same story as every other command instead of quietly
    // switching scope.
    const inside = join(cwd, "agent", "tools");
    await mkdir(inside, { recursive: true });
    await writeFile(join(cwd, "agent", "fastagent.config.ts"), "export default {};\n");
    await writeFile(join(inside, "AGENTS.md"), "# Scoped subdirectory notes\n");
    const nested = await runInProcess(["login", "no-such-provider"], inside, env);
    expect(nested.stderr).toMatch(/is inside the agent .* — run from/);
    expect(nested.stderr).not.toMatch(/logging in GLOBALLY/);
  });

  it("models in an agent lists its definition's providers, without the secrets a serve needs", async () => {
    // A declared secret not filled in yet stops dev and start; listing models must not need it.
    const dir = await agentWorkspace("fa-models-shape-", {
      "fastagent.config.ts":
        'import { fauxProvider } from "@earendil-works/pi-ai";\n' +
        "export default { providers: [{\n" +
        '  kind: "fastagent.needs", secrets: [{ name: "FA_TEST_GATEWAY_KEY", optional: false }],\n' +
        '  build: () => fauxProvider({ provider: "gw", models: [{ id: "m1" }] }).provider,\n' +
        "}] };\n",
    });
    await withRepoModules(dir);
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.FA_TEST_GATEWAY_KEY;
    const listed = await runInProcess(["-C", dir, "models", "gw/"], undefined, env);
    expect([listed.code, listed.stdout.trim()], listed.stderr).toEqual([0, "gw/m1"]);
    const json = await runInProcess(["models", "gw/", "--json"], dir, env);
    expect(JSON.parse(json.stdout)).toEqual([{ spec: "gw/m1", provider: "gw", id: "m1", name: "m1" }]);
  });

  it("without a terminal, a choice not given is answered with the choices and a command for each (exit 2)", async () => {
    // runInProcess() pipes stdio, as a coding agent's shell does.
    const cwd = await agentWorkspace("fa-login-agent-");
    const unnamed = await runInProcess(["login"], cwd);
    expect(unnamed.code).toBe(2);
    expect(unnamed.stderr).toMatch(/name the provider to sign in to \(one of .*openai-codex.*\)/);
    const both = await runInProcess(["login", "OpenAI", "--json"], cwd);
    expect(both.code).toBe(2);
    expect(JSON.parse(both.stdout)).toMatchObject({
      status: "need_choice",
      message: "OpenAI signs in with an account or an API key: pass --method account or --method api-key",
      choices: [
        {
          provider: "openai",
          method: "account",
          label: "Sign in with ChatGPT",
          command: "fastagent login openai --method account --json",
        },
        { provider: "openai", method: "api-key", command: "fastagent login openai --method api-key --json" },
      ],
      agent_next_steps: expect.stringContaining("Ask the user which"),
    });
    expect((await runInProcess(["login", "openai", "--method", "key"], cwd)).stderr).toMatch(
      /--method must be account or api-key/,
    );

    const apiKeyNeeded = await runInProcess(["login", "openai", "--method", "api-key", "--json"], cwd);
    expect(apiKeyNeeded.code).toBe(2);
    expect(JSON.parse(apiKeyNeeded.stdout)).toMatchObject({
      status: "need_user_action",
      provider: "openai",
      method: "api-key",
      variables: ["OPENAI_API_KEY"],
      value_file: join(await realpath(cwd), ".env"),
    });

    const accountPrompt = await runInProcess(["login", "openai-codex", "--method", "account", "--json"], cwd);
    expect(accountPrompt.code).toBe(2);
    expect(JSON.parse(accountPrompt.stdout)).toMatchObject({
      status: "need_user_action",
      provider: "openai-codex",
      method: "account",
      terminal_command: "fastagent login openai-codex --method account",
      check_command: "fastagent login openai-codex --check --json",
    });
    // The command it names answers: the sign-in is still to be done.
    const [command, ...args] = (JSON.parse(accountPrompt.stdout).check_command as string).split(" ");
    expect(command).toBe("fastagent");
    const checked = await runInProcess(args, cwd);
    expect([checked.code, JSON.parse(checked.stdout).status]).toEqual([1, "not_ready"]);
  });
});

const OAUTH = { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 3_600_000 };

async function agentHolding(stored: Record<string, unknown>): Promise<string> {
  const agent = join(await realpath(await mkdtemp(join(tmpdir(), "fa-auth-"))), "fastagent");
  await mkdir(join(agent, ".fastagent"), { recursive: true });
  await writeFile(join(agent, "fastagent.config.ts"), "export default {};\n");
  await writeFile(join(agent, ".fastagent", "auth.json"), JSON.stringify(stored));
  return agent;
}

describe("login --check: a provider's readiness, as pi's `auth check` answers a script", () => {
  it("ready, not_ready and invalid, exiting 0, 1 and 2", async () => {
    const agent = await agentHolding({
      "openai-codex": { ...OAUTH, refresh: "revoked", expires: 1 },
      "github-copilot": OAUTH,
    });
    const env = { ...process.env, ANTHROPIC_API_KEY: "sk-env", OPENAI_API_KEY: "" };
    const path = join(agent, ".fastagent", "auth.json");

    const missingTarget = await runInProcess(["login", "--check"], agent, env);
    expect(missingTarget.code).toBe(2);
    expect(missingTarget.stderr).toContain("login --check needs a provider id, or a provider/modelId");
    const signsIn = await runInProcess(["login", "anthropic", "--check", "--method", "api-key"], agent, env);
    expect(signsIn.code).toBe(2);
    expect(signsIn.stderr).toContain("--check signs nothing in: drop --method and --timeout");

    const ready = await runInProcess(["login", "anthropic", "--check"], agent, env);
    expect([ready.code, ready.stdout.trim()]).toEqual([0, "ready"]);

    const readyJson = await runInProcess(["login", "anthropic", "--check", "--json"], agent, env);
    expect(readyJson.code).toBe(0);
    expect(JSON.parse(readyJson.stdout)).toEqual({
      status: "ready",
      provider: "anthropic",
      authType: "api_key",
      source: "ANTHROPIC_API_KEY",
      path,
    });

    const oauth = await runInProcess(["login", "github-copilot", "--check", "--json"], agent, env);
    expect(oauth.code).toBe(0);
    expect(JSON.parse(oauth.stdout)).toMatchObject({ status: "ready", authType: "oauth", source: "OAuth" });

    const missing = await runInProcess(["login", "openai", "--check", "--json"], agent, env);
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.stdout)).toEqual({
      status: "not_ready",
      provider: "openai",
      reason: "credentials_not_configured",
      path,
    });

    const unknown = await runInProcess(["login", "nope", "--check", "--json"], agent, env);
    expect(unknown.code).toBe(1);
    expect(JSON.parse(unknown.stdout)).toEqual({
      status: "not_ready",
      provider: "nope",
      reason: "provider_not_found",
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response('{"error":"invalid_grant"}', { status: 401 })),
    );
    const refused = await runInProcess(["login", CODEX_MODEL, "--check", "--json"], agent, env);
    expect(refused.code).toBe(2);
    expect(JSON.parse(refused.stdout)).toMatchObject({
      status: "invalid",
      provider: "openai-codex",
      reason: "invalid_state",
      error: expect.stringContaining("401"),
    });
  });
});

describe("logout: removing what login stored, as pi's /logout does", () => {
  it("removes the provider named by its id or name, and refuses an omitted provider without a terminal", async () => {
    const agent = await agentHolding({ "openai-codex": OAUTH, anthropic: { type: "api_key", key: "sk" } });
    const unnamed = await runInProcess(["logout"], agent);
    expect(unnamed.code).toBe(2);
    expect(unnamed.stderr).toContain("name the provider to log out of:");

    const first = await runInProcess(["logout", "OpenAI Codex"], agent);
    const second = await runInProcess(["logout", "anthropic"], agent);
    expect(first.code, first.stderr).toBe(0);
    expect(second.code, second.stderr).toBe(0);
    expect(JSON.parse(await readFile(join(agent, ".fastagent", "auth.json"), "utf8"))).toEqual({});
    expect(`${first.stderr}${second.stderr}`).toBe(
      `[fastagent] logged out of OpenAI Codex — removed from ${join(agent, ".fastagent", "auth.json")}\n` +
        `[fastagent] removed the stored API key for Anthropic from ${join(agent, ".fastagent", "auth.json")}; ` +
        "environment variables are unchanged\n",
    );
  });
});

describe("cli: remote login / check / logout via --url", () => {
  it("reports need_user_action, checks readiness, and logs out a remote deployment over HTTP without local files", async () => {
    const dir = await agentWorkspace("fa-cli-remote-auth-", {
      "fastagent.config.ts": `import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
const faux = fauxProvider({ provider: "remote-prov", models: [{ id: "m1" }] });
faux.setResponses([fauxAssistantMessage("ok")]);
const provider = {
  ...faux.provider,
  name: "Remote Prov",
  auth: {
    apiKey: {
      name: "Remote Prov API key",
      login: async (interaction) => {
        const key = await interaction.prompt({ type: "secret", message: "API key" });
        return { type: "api_key", key };
      },
      resolve: async ({ credential }) =>
        credential?.type === "api_key" && credential.key
          ? { auth: { apiKey: credential.key }, source: "stored credential" }
          : undefined,
    },
  },
};
export default { model: "remote-prov/m1", providers: [provider] };
`,
    });
    const opened = await openSource(dir);
    const service = await opened.serve({ apiKeys: ["remote-secret"], remoteAuth: true });
    const port = await service.listen(0, "127.0.0.1");
    const url = `http://127.0.0.1:${port}`;
    const env = { ...process.env, FASTAGENT_API_KEY: "remote-secret" };
    try {
      // -g conflicts with --url
      const conflict = await runInProcess(["login", "-g", "--url", url], dir, env);
      expect(conflict.code).toBe(2);
      expect(conflict.stderr).toContain("cannot be combined with --url or --remote");

      // Non-interactive login returns structured need_user_action (exit 2)
      const action = await runInProcess(["login", "remote-prov", "--url", url, "--json"], dir, env);
      expect(action.code).toBe(2);
      expect(JSON.parse(action.stdout)).toMatchObject({
        status: "need_user_action",
        provider: "remote-prov",
        method: "api-key",
        remote: url,
        terminal_command: `fastagent login remote-prov --method api-key --url ${url}`,
        check_command: `fastagent login remote-prov --check --url ${url} --json`,
      });

      // --check refuses unknown modelId with exit 2 and reports unknown provider as not_ready (exit 1)
      const badModel = await runInProcess(["login", "remote-prov/typo", "--check", "--url", url], dir, env);
      expect(badModel.code).toBe(2);
      expect(badModel.stderr).toContain('unknown model "remote-prov/typo"');

      const missingProv = await runInProcess(["login", "nope", "--check", "--url", url, "--json"], dir, env);
      expect(missingProv.code).toBe(1);
      expect(JSON.parse(missingProv.stdout)).toMatchObject({
        status: "not_ready",
        reason: "provider_not_found",
      });

      // --check reports not_ready (exit 1) before login
      const before = await runInProcess(["login", "remote-prov", "--check", "--url", url, "--json"], dir, env);
      expect(before.code).toBe(1);
      expect(JSON.parse(before.stdout)).toMatchObject({
        status: "not_ready",
        provider: "remote-prov",
        reason: "credentials_not_configured",
      });

      // Complete login via Auth API
      const auth = connectAuth(url, { apiKey: "remote-secret" });
      const started = await auth.startLogin({ provider: "remote-prov", method: "api_key" });
      await auth.submitInput(started.flowId, { promptId: started.prompt!.id, value: "sk-remote" });

      // --check reports ready (exit 0) after login
      const after = await runInProcess(["login", "remote-prov", "--check", "--url", url, "--json"], dir, env);
      expect(after.code).toBe(0);
      expect(JSON.parse(after.stdout)).toMatchObject({
        status: "ready",
        provider: "remote-prov",
        authType: "api_key",
        stored: "api_key",
        remote: url,
      });

      // logout --url removes the stored durable credential
      const loggedOut = await runInProcess(["logout", "remote-prov", "--url", url], dir, env);
      expect(loggedOut.code, loggedOut.stderr).toBe(0);
      expect(loggedOut.stderr).toContain("removed the stored API key for Remote Prov");

      const afterLogout = await runInProcess(["login", "remote-prov", "--check", "--url", url, "--json"], dir, env);
      expect(afterLogout.code).toBe(1);
    } finally {
      await opened.close();
    }
  });
});
