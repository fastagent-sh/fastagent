/**
 * The packages as a user gets them, end to end (AGENTS.md, "Tests"): the packed tarballs installed, an agent made
 * with `fastagent init`, asked a question with `fastagent invoke`, built with `fastagent build`, and the build opened
 * by an app through the package's own entry across both `pi-durable` and `dsh`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const tarballs = process.argv.slice(2).map((path) => resolve(path));
if (tarballs.length === 0) throw new Error("usage: node test/smoke/e2e/packed.ts <each tarball npm pack wrote>...");

const work = mkdtempSync(join(tmpdir(), "fa-e2e-"));
const env = { ...process.env, HOME: join(work, "home") };
const sh = (command: string, args: string[], cwd: string): string => {
  console.error(`$ ${command} ${args.join(" ")}`);
  return execFileSync(command, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
};
const expectEqual = (what: string, actual: unknown, expected: unknown) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
};

const tools = join(work, "tools");
sh("mkdir", ["-p", tools], work);
sh("npm", ["init", "-y"], tools);
sh("npm", ["install", "--no-audit", "--no-fund", ...tarballs], tools);

const serverTarballs = tarballs.filter((t) => !t.includes("create-fastagent-"));
const agent = join(work, "agent");
sh(join(tools, "node_modules", ".bin", "create-fastagent"), [agent, "--no-install"], work);
sh("npm", ["install", "--no-audit", "--no-fund", ...serverTarballs], agent);
writeFileSync(
  join(agent, "fastagent.config.ts"),
  `import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { AgentConfig } from "@fastagent-sh/fastagent";

const faux = fauxProvider({ provider: "e2e", models: [{ id: "m" }] });
faux.setResponses(Array.from({ length: 10 }, () => fauxAssistantMessage("pong")));

export default { model: "e2e/m", providers: [faux.provider] } satisfies AgentConfig;
`,
);
const fastagent = join(agent, "node_modules", ".bin", "fastagent");
expectEqual(
  "bundled local docs exist in installed @fastagent-sh/fastagent",
  existsSync(join(agent, "node_modules", "@fastagent-sh", "fastagent", "docs", "ai-start.md")),
  true,
);

expectEqual("invoke's answer", sh(fastagent, ["invoke", "ping", "--no-input"], agent).trim(), "pong");
expectEqual(
  "invoke's answer on harness: dsh",
  sh(fastagent, ["invoke", "ping", "--harness", "dsh", "--sandbox", "off", "--no-input"], agent).trim(),
  "pong",
);

sh(fastagent, ["build"], agent);

const app = join(agent, "app.mjs");
writeFileSync(
  app,
  `import { openAgent } from "@fastagent-sh/fastagent";
import { createE2bSandboxProvider } from "@fastagent-sh/fastagent/sandboxes/e2b";
import { createVercelSandboxProvider } from "@fastagent-sh/fastagent/sandboxes/vercel";
import { createModalSandboxProvider } from "@fastagent-sh/fastagent/sandboxes/modal";
import { createOpenSandboxProvider } from "@fastagent-sh/fastagent/sandboxes/opensandbox";
import { createCloudflareSandboxProvider, cloudflareSandboxWorkerHandler } from "@fastagent-sh/fastagent/sandboxes/cloudflare";
import { agentCoreHandler } from "@fastagent-sh/fastagent/agentcore";
import { connectAgentCore, connectAgentCoreAuth } from "@fastagent-sh/client/agentcore";
import definition from ${JSON.stringify(join(agent, "dist", "index.js"))};

const runOnce = async (opts) => {
  const instance = await openAgent(definition, opts);
  try {
    const { id } = await instance.sessions.create();
    const message = await instance.messages.send({ sessionId: id, content: "ping" }, { wait: 30 });
    return { status: message.status, text: message.answer?.text };
  } finally {
    await instance.close();
  }
};
const pi = await runOnce({ root: ${JSON.stringify(join(work, "instance"))} });
const dsh = await runOnce({ root: ${JSON.stringify(join(work, "instance"))}, harness: "dsh", sandbox: "off" });
const subpaths = {
  e2b: createE2bSandboxProvider().name,
  vercel: createVercelSandboxProvider().name,
  modal: createModalSandboxProvider().name,
  opensandbox: createOpenSandboxProvider().name,
  cloudflare: createCloudflareSandboxProvider().name,
  cloudflareGateway: typeof cloudflareSandboxWorkerHandler === "function",
  agentCoreServer: typeof agentCoreHandler === "function",
  agentCoreClient: typeof connectAgentCore === "function" && typeof connectAgentCoreAuth === "function",
};
console.log(JSON.stringify({ pi, dsh, subpaths }));
`,
);
expectEqual(
  "the build, opened by an app on both harnesses with cloud subpaths",
  JSON.parse(sh(process.execPath, [app], agent)),
  {
    pi: { status: "completed", text: "pong" },
    dsh: { status: "completed", text: "pong" },
    subpaths: {
      e2b: "e2b",
      vercel: "vercel-sandbox",
      modal: "modal",
      opensandbox: "opensandbox",
      cloudflare: "cloudflare",
      cloudflareGateway: true,
      agentCoreServer: true,
      agentCoreClient: true,
    },
  },
);

// Verify Rolldown-bundled OAuth flows load lazily from dist/ without network access (regression guard).
const fakeJwtPayload = Buffer.from(
  JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_smoke" } }),
).toString("base64url");
const oauthAuthDir = join(work, "home", ".fastagent");
mkdirSync(oauthAuthDir, { recursive: true });
writeFileSync(
  join(oauthAuthDir, "auth.json"),
  JSON.stringify({
    anthropic: { type: "oauth", access: "sk-ant-oat01-smoke", refresh: "r-smoke", expires: Date.now() + 3_600_000 },
    "openai-codex": {
      type: "oauth",
      access: `eyJhbGciOiJub25lIn0.${fakeJwtPayload}.sig`,
      refresh: "r-smoke",
      expires: Date.now() + 3_600_000,
    },
  }),
);
for (const provider of ["anthropic", "openai-codex"] as const) {
  const check = JSON.parse(sh(fastagent, ["login", provider, "--check", "--json"], agent)) as {
    status: string;
    provider: string;
    authType: string;
  };
  expectEqual(
    `packed OAuth check for ${provider}`,
    {
      status: check.status,
      provider: check.provider,
      authType: check.authType,
    },
    {
      status: "ready",
      provider,
      authType: "oauth",
    },
  );
}

console.error("end to end: the packed package installs, answers, builds, and its build answers in an app");
