/**
 * The fastagent command registry: every command as data ({@link CommandSpec}) with a lazy-imported implementation, so
 * `fastagent <cmd>` pays only for the module graph that command actually uses.
 */
import { fastagentVersion } from "../version.ts";
import { closeProxyFetch } from "../proxy.ts";
import { applyChdir } from "./chdir.ts";
import { buildProgram, type CommandSpec, type FlagSpec, type ProgramOptions } from "./kernel.ts";
import { unsupportedRuntime } from "../runtime.ts";
import { failStartup, failUsage } from "./fail.ts";
import { ENV_FILE_FLAG, INSTANCE_FLAGS, instanceFlags } from "./instance.ts";

const MODEL: FlagSpec = {
  flags: "--model <provider/modelId>",
  description: "model override (--model > FASTAGENT_MODEL > config)",
};
const HARNESS_FLAGS: FlagSpec[] = [
  {
    flags: "--harness <name>",
    description: "runtime harness (default: pi-durable; e.g. dsh or @fastagent-sh/harness-<name>)",
  },
  {
    flags: "--sandbox <spec>",
    description: "sandbox: off, workspace, read-only, or <provider>[:workspace|read-only] (e.g. e2b, vercel:read-only)",
  },
  {
    flags: "--layer <path>",
    description: "context layer directory or JSON file (repeatable; overlaid in order after FASTAGENT_LAYERS)",
    repeatable: true,
  },
];
const harnessOptions = (f: Record<string, unknown>) => ({
  ...(typeof f.harness === "string" ? { harness: f.harness } : {}),
  ...(typeof f.sandbox === "string" ? { sandbox: f.sandbox } : {}),
  ...(Array.isArray(f.layer) && f.layer.length > 0 ? { layer: f.layer as string[] } : {}),
});
const JSON_FLAG: FlagSpec = { flags: "--json", description: "machine-readable JSON output" };
const NO_INPUT: FlagSpec = {
  flags: "--no-input",
  description: "never prompt — exit 2 when input is missing",
};
const PORT: FlagSpec = { flags: "--port <n>", description: "HTTP port" };
const BIND: FlagSpec = {
  flags: "--bind <addr>",
  description: "bind address (dev: 127.0.0.1; start: 0.0.0.0)",
};
const PROTOCOLS: FlagSpec = {
  flags: "--protocols <list>",
  description: "stateless protocol projections to mount: ui-stream, ag-ui, a2a, or all",
};
/** A served instance's Agent API, in place of the local one. */
const URL_FLAGS: FlagSpec[] = [
  { flags: "--url <base>", description: "a served instance's Agent API base URL" },
  { flags: "--remote <name>", description: "a named remote from ~/.config/fastagent/remotes.json" },
  { flags: "--key <key>", description: "API key for --url or an HTTP --remote" },
];
const urlOptions = (f: Record<string, unknown>) => ({
  ...(typeof f.url === "string" ? { url: f.url } : {}),
  ...(typeof f.remote === "string" ? { remote: f.remote } : {}),
  ...(typeof f.key === "string" ? { key: f.key } : {}),
});
const GLOBAL_AUTH: FlagSpec = {
  flags: "-g, --global",
  description: "use global ~/.fastagent/auth.json",
};

const init: CommandSpec = {
  name: "init",
  summary: "create or initialize an agent directory and install its dependencies",
  description:
    "Scaffold a new agent directory, adopt an existing directory holding SYSTEM.md/skills/tools, or safely resume a previous init.",
  args: [{ name: "[dir]", description: "agent directory to create or initialize (default: .)" }],
  flags: [{ flags: "--no-install", description: "scaffold everything but skip installing dependencies" }, NO_INPUT],
  examples: [
    { cmd: "fastagent init my-agent", note: "new agent directory" },
    { cmd: "fastagent init", note: "initialize or resume in the current directory" },
    { cmd: "fastagent init agents/support", note: "child directory inside an existing application" },
  ],
  run: async (args, f) =>
    (await import("./commands/init.ts")).runInit((args[0] as string | undefined) ?? ".", {
      install: f.install !== false,
    }),
};

const dev: CommandSpec = {
  name: "dev",
  summary: "serve the agent locally, restarting on code edits",
  description: "Open the agent and serve its Agent API; restarts worker on src/ or config edits.",
  keepAlive: true,
  flags: [
    PORT,
    BIND,
    MODEL,
    ...HARNESS_FLAGS,
    PROTOCOLS,
    { flags: "--no-watch", description: "serve once, no file-watching" },
    NO_INPUT,
    ...INSTANCE_FLAGS,
    ENV_FILE_FLAG,
  ],
  examples: [{ cmd: "fastagent dev" }, { cmd: "fastagent dev --sandbox read-only", note: "run with local OS sandbox" }],
  run: async (_args, f) =>
    (await import("./commands/dev.ts")).runDev(".", {
      ...(typeof f.port === "string" ? { port: f.port } : {}),
      ...(typeof f.bind === "string" ? { bind: f.bind } : {}),
      ...(typeof f.model === "string" ? { model: f.model } : {}),
      ...harnessOptions(f),
      ...(typeof f.protocols === "string" ? { protocols: f.protocols } : {}),
      watch: f.watch !== false,
      input: f.input !== false,
      instance: instanceFlags(f),
    }),
};

const info: CommandSpec = {
  name: "info",
  summary: "print what the directory builds into (or inspect a served remote), without serving",
  description:
    "Inspect model, tools, MCP servers, commands and secrets read-only, from the directory (never the instance's " +
    "storage, so it answers beside a running serve) or from a served deployment via --remote / --url.",
  flags: [JSON_FLAG, MODEL, ...HARNESS_FLAGS, ...URL_FLAGS, ...INSTANCE_FLAGS, ENV_FILE_FLAG],
  examples: [
    { cmd: "fastagent info" },
    { cmd: "fastagent info --json", note: "for CI" },
    { cmd: "fastagent info --remote prod", note: "inspect a deployed instance" },
  ],
  run: async (_args, f) =>
    (await import("./commands/info.ts")).runInfo(".", {
      json: f.json === true,
      ...(typeof f.model === "string" ? { model: f.model } : {}),
      ...harnessOptions(f),
      ...urlOptions(f),
      instance: instanceFlags(f),
    }),
};

const build: CommandSpec = {
  name: "build",
  summary: "compile the agent into dist/, the package an app or a host opens",
  description: "Type-check and compile the agent into dist/ with a generated index.js entry.",
  flags: [{ flags: "--no-check", description: "emit without type-checking (tsc --noCheck)" }, JSON_FLAG],
  examples: [{ cmd: "fastagent build" }, { cmd: "fastagent build --json", note: "for CI" }],
  run: async (_args, f) =>
    (await import("./commands/build.ts")).runBuild(".", {
      check: f.check !== false,
      json: f.json === true,
    }),
};

const invoke: CommandSpec = {
  name: "invoke",
  summary: "send ONE message to the agent and exit",
  description:
    "Send one message and stream its answer to stdout: through the local serve of the instance when one runs, to a " +
    "served --url, or else in this process.",
  args: [{ name: "[message]", description: "the message to send (omit or pass '-' to read from stdin)" }],
  flags: [
    MODEL,
    ...HARNESS_FLAGS,
    NO_INPUT,
    { flags: "--json", description: "print receipt and message events as JSON lines" },
    { flags: "--session <id>", description: "continue an existing session" },
    { flags: "--conversation <name>", description: "reuse or create a session named by caller key" },
    { flags: "--last", description: "continue the most recently updated session" },
    ...URL_FLAGS,
    ...INSTANCE_FLAGS,
    ENV_FILE_FLAG,
  ],
  examples: [
    { cmd: `fastagent invoke "summarize today's inbox"` },
    { cmd: `echo "summarize this" | fastagent invoke`, note: "from stdin" },
    { cmd: `fastagent invoke --last "follow up on that"`, note: "continue latest session" },
    { cmd: `fastagent invoke --session <id> "which number?"` },
    { cmd: `fastagent invoke --conversation daily-digest "/daily-digest"`, note: "named conversation" },
    { cmd: `fastagent invoke --url https://agent.example.com "hello"`, note: "a deployment" },
  ],
  run: async (args, f) =>
    (await import("./commands/invoke.ts")).runInvoke(args[0] as string | undefined, ".", {
      ...(typeof f.model === "string" ? { model: f.model } : {}),
      ...harnessOptions(f),
      input: f.input !== false,
      json: f.json === true,
      ...(typeof f.session === "string" ? { session: f.session } : {}),
      ...(typeof f.conversation === "string" ? { conversation: f.conversation } : {}),
      ...(f.last === true ? { last: true } : {}),
      ...urlOptions(f),
      instance: instanceFlags(f),
    }),
};

const models: CommandSpec = {
  name: "models",
  summary: 'list the available "provider/modelId" model specs',
  description: "List built-in and project-declared models.",
  args: [{ name: "[search]", description: "case-insensitive substring filter" }],
  flags: [{ flags: "-g, --global", description: "built-ins only, without the agent's providers" }, JSON_FLAG],
  examples: [
    { cmd: "fastagent models", note: "all specs" },
    { cmd: "fastagent models claude", note: "filter by provider or id" },
  ],
  run: async (args, f) =>
    (await import("./commands/models.ts")).runModels(args[0] as string | undefined, {
      global: f.global === true,
      json: f.json === true,
    }),
};

const start: CommandSpec = {
  name: "start",
  summary: "serve the built dist/ in production posture (no watching)",
  description: "Serve the compiled dist/ build; refuses a missing or stale build (`fastagent build`).",
  keepAlive: true,
  flags: [PORT, BIND, MODEL, ...HARNESS_FLAGS, PROTOCOLS, NO_INPUT, ...INSTANCE_FLAGS, ENV_FILE_FLAG],
  examples: [{ cmd: "fastagent start", note: "after fastagent build" }],
  run: async (_args, f) =>
    (await import("./commands/start.ts")).runStart(".", {
      ...(typeof f.port === "string" ? { port: f.port } : {}),
      ...(typeof f.bind === "string" ? { bind: f.bind } : {}),
      ...(typeof f.model === "string" ? { model: f.model } : {}),
      ...harnessOptions(f),
      ...(typeof f.protocols === "string" ? { protocols: f.protocols } : {}),
      input: f.input !== false,
      instance: instanceFlags(f),
    }),
};

const deploy: CommandSpec = {
  name: "deploy",
  summary: "prepare deployment files for a host (`init`), or verify the build context (`check`)",
  subcommands: [
    {
      name: "init",
      summary: "write container and platform files for a target (docker, compose, fly, railway)",
      description:
        "Writes Dockerfile and .dockerignore plus the target's declarative config (never overwrites user-owned " +
        "files), and prints the platform's own deploy commands. Never runs a remote deploy or installs packages " +
        "into the agent.",
      args: [
        {
          name: "<target>",
          description: "docker, compose, fly, or railway",
        },
      ],
      flags: [{ flags: "--force", description: "regenerate the container files fastagent generated" }],
      examples: [
        { cmd: "fastagent deploy init docker", note: "Dockerfile + .dockerignore for any host" },
        { cmd: "fastagent deploy init compose", note: "Dockerfile + compose.yml" },
        { cmd: "fastagent deploy init fly", note: "Dockerfile + fly.toml (scale-to-zero suspend, /data, /health)" },
        { cmd: "fastagent deploy init railway", note: "Dockerfile + Railway volume and deploy commands" },
      ],
      run: async (args, f) =>
        (await import("./commands/deploy.ts")).runDeployInit(args[0] as string, {
          force: f.force === true,
        }),
    },
    {
      name: "check",
      summary: "verify the definition loads and the build context leaks no local secrets or state",
      description:
        "Read-only pre-deploy gate for CI (`fastagent deploy check && fly deploy`): exits 0 when safe, 1 on a fatal " +
        "gate or secret/state leak.",
      flags: [JSON_FLAG],
      examples: [{ cmd: "fastagent deploy check" }, { cmd: "fastagent deploy check --json", note: "for CI" }],
      run: async (_args, f) => (await import("./commands/deploy.ts")).runDeployCheck({ json: f.json === true }),
    },
  ],
};

const login: CommandSpec = {
  name: "login",
  summary: "sign in to a model provider (account OAuth or API key), or check that one is ready",
  description:
    "Prompt interactively in a terminal, or return `need_choice`/`need_user_action` (exit 2) when non-interactive. " +
    "With --check, report whether the provider is ready instead: exit 0 ready, 1 not_ready, 2 invalid.",
  args: [{ name: "[provider]", description: "provider id or name; with --check a provider id or provider/modelId" }],
  flags: [
    GLOBAL_AUTH,
    { flags: "--check", description: "report readiness (ready, not_ready, invalid) without signing in" },
    { flags: "--method <how>", description: "account or api-key" },
    JSON_FLAG,
    { flags: "--timeout <seconds>", description: "interactive sign-in timeout" },
    NO_INPUT,
    ...URL_FLAGS,
    ENV_FILE_FLAG,
  ],
  examples: [
    { cmd: "fastagent login" },
    { cmd: "fastagent login openai", note: "ChatGPT or API key" },
    { cmd: "fastagent login openai-codex --url https://agent.example.com", note: "sign in on a deployment" },
    { cmd: "fastagent login openai/gpt-5.5 --check --json", note: "is the model's provider ready?" },
  ],
  run: async (args, f) => {
    const remote = urlOptions(f);
    const envFile = typeof f.envFile === "string" ? { envFile: f.envFile } : undefined;
    if (f.check === true) {
      if (f.method !== undefined || f.timeout !== undefined)
        failUsage("--check signs nothing in: drop --method and --timeout");
      return (await import("./commands/login-check.ts")).runLoginCheck(args[0] as string | undefined, {
        global: f.global === true,
        json: f.json === true,
        ...remote,
        ...(envFile === undefined ? {} : { instance: envFile }),
      });
    }
    return (await import("./commands/login.ts")).runLogin(args[0] as string | undefined, {
      global: f.global === true,
      input: f.input !== false,
      json: f.json === true,
      ...(f.method !== undefined ? { method: f.method as string } : {}),
      ...(f.timeout !== undefined ? { timeout: f.timeout as string } : {}),
      ...remote,
      ...(envFile === undefined ? {} : { instance: envFile }),
    });
  },
};

const logout: CommandSpec = {
  name: "logout",
  summary: "remove a provider's stored credential",
  args: [{ name: "[provider]", description: "provider id or name" }],
  flags: [GLOBAL_AUTH, NO_INPUT, ...URL_FLAGS, ENV_FILE_FLAG],
  examples: [
    { cmd: "fastagent logout" },
    { cmd: "fastagent logout openai-codex" },
    { cmd: "fastagent logout openai-codex --url https://agent.example.com", note: "remove on a deployment" },
  ],
  run: async (args, f) => {
    const envFile = typeof f.envFile === "string" ? { envFile: f.envFile } : undefined;
    return (await import("./commands/logout.ts")).runLogout(args[0] as string | undefined, {
      global: f.global === true,
      input: f.input !== false,
      ...urlOptions(f),
      ...(envFile === undefined ? {} : { instance: envFile }),
    });
  },
};

const remote: CommandSpec = {
  name: "remote",
  summary: "manage saved remote FastAgent endpoints (~/.config/fastagent/remotes.json)",
  subcommands: [
    {
      name: "list",
      summary: "list saved HTTP remotes",
      flags: [JSON_FLAG],
      examples: [{ cmd: "fastagent remote list" }, { cmd: "fastagent remote list --json" }],
      run: async (_args, f) => (await import("./commands/remote.ts")).runRemoteList({ json: f.json === true }),
    },
    {
      name: "add",
      summary: "save or update a named HTTP remote",
      args: [
        { name: "<name>", description: "remote name (e.g. prod)" },
        { name: "<url>", description: "Agent API base URL (https://...)" },
      ],
      flags: [
        { flags: "--key <key>", description: "API key or $ENV_VAR reference (prefer $ENV_VAR)" },
        { flags: "--session <id>", description: "default session id for this remote" },
        { flags: "--default", description: "make this the default remote" },
      ],
      examples: [
        { cmd: "fastagent remote add prod https://agent.example.com --key '$PROD_AGENT_KEY'", note: "env ref" },
      ],
      run: async (args, f) =>
        (await import("./commands/remote.ts")).runRemoteAdd(args[0] as string, args[1] as string, {
          ...(typeof f.key === "string" ? { key: f.key } : {}),
          ...(typeof f.session === "string" ? { session: f.session } : {}),
          default: f.default === true,
        }),
    },
    {
      name: "remove",
      summary: "remove a saved remote",
      args: [{ name: "<name>", description: "remote name" }],
      examples: [{ cmd: "fastagent remote remove prod" }],
      run: async (args) => (await import("./commands/remote.ts")).runRemoteRemove(args[0] as string),
    },
    {
      name: "default",
      summary: "set the default saved remote",
      args: [{ name: "<name>", description: "remote name" }],
      examples: [{ cmd: "fastagent remote default prod" }],
      run: async (args) => (await import("./commands/remote.ts")).runRemoteDefault(args[0] as string),
    },
  ],
};

const session: CommandSpec = {
  name: "session",
  summary: "list sessions or export a sanitized session snapshot",
  subcommands: [
    {
      name: "list",
      summary: "list sessions on a local instance or remote deployment",
      flags: [
        { flags: "--limit <n>", description: "maximum sessions to return (1-100)" },
        JSON_FLAG,
        ...HARNESS_FLAGS,
        ...URL_FLAGS,
        ...INSTANCE_FLAGS,
        ENV_FILE_FLAG,
      ],
      examples: [
        { cmd: "fastagent session list" },
        { cmd: "fastagent session list --remote prod --json", note: "from a deployment" },
      ],
      run: async (_args, f) =>
        (await import("./commands/session.ts")).runSessionList(".", {
          json: f.json === true,
          ...(typeof f.limit === "string" ? { limit: f.limit } : {}),
          ...harnessOptions(f),
          ...urlOptions(f),
          instance: instanceFlags(f),
        }),
    },
    {
      name: "export",
      summary: "export a credential-free session snapshot (entries + usage) as JSON",
      args: [{ name: "<sessionId>", description: "the session id to export" }],
      flags: [
        { flags: "-o, --output <file>", description: "write snapshot JSON to <file> instead of stdout" },
        ...HARNESS_FLAGS,
        ...URL_FLAGS,
        ...INSTANCE_FLAGS,
        ENV_FILE_FLAG,
      ],
      examples: [
        { cmd: "fastagent session export <sessionId> -o snapshot.json" },
        { cmd: "fastagent session export <sessionId> --remote prod -o prod-bug.json", note: "from a deployment" },
      ],
      run: async (args, f) =>
        (await import("./commands/session.ts")).runSessionExport(args[0] as string | undefined, ".", {
          ...(typeof f.output === "string" ? { output: f.output } : {}),
          ...harnessOptions(f),
          ...urlOptions(f),
          instance: instanceFlags(f),
        }),
    },
  ],
};

const WAIT_FLAG: FlagSpec = {
  flags: "--wait <seconds>",
  description: "seconds to wait for the resumed turn to settle (default: 30)",
};

const interrupt: CommandSpec = {
  name: "interrupt",
  summary: "list and resolve pending human-in-the-loop tool approvals or input requests",
  subcommands: [
    {
      name: "list",
      summary: "list pending approvals and structured-input interrupts",
      flags: [
        { flags: "--session <id>", description: "filter to a single session" },
        JSON_FLAG,
        ...HARNESS_FLAGS,
        ...URL_FLAGS,
        ...INSTANCE_FLAGS,
        ENV_FILE_FLAG,
      ],
      examples: [
        { cmd: "fastagent interrupt list" },
        { cmd: "fastagent interrupt list --remote prod --json", note: "from a deployment" },
      ],
      run: async (_args, f) =>
        (await import("./commands/interrupt.ts")).runInterruptList(".", {
          json: f.json === true,
          ...(typeof f.session === "string" ? { session: f.session } : {}),
          ...harnessOptions(f),
          ...urlOptions(f),
          instance: instanceFlags(f),
        }),
    },
    {
      name: "approve",
      summary: "approve a parked tool call and resume the turn",
      args: [{ name: "<interruptId>", description: "pending interrupt id" }],
      flags: [
        { flags: "--session <id>", description: "owning session id (required)" },
        WAIT_FLAG,
        JSON_FLAG,
        ...HARNESS_FLAGS,
        ...URL_FLAGS,
        ...INSTANCE_FLAGS,
        ENV_FILE_FLAG,
      ],
      examples: [{ cmd: "fastagent interrupt approve <interruptId> --session <sessionId>" }],
      run: async (args, f) =>
        (await import("./commands/interrupt.ts")).runInterruptApprove(args[0] as string | undefined, ".", {
          json: f.json === true,
          ...(typeof f.session === "string" ? { session: f.session } : {}),
          ...(typeof f.wait === "string" ? { wait: f.wait } : {}),
          ...harnessOptions(f),
          ...urlOptions(f),
          instance: instanceFlags(f),
        }),
    },
    {
      name: "deny",
      summary: "deny a parked tool call and resume the turn with the denial",
      args: [{ name: "<interruptId>", description: "pending interrupt id" }],
      flags: [
        { flags: "--session <id>", description: "owning session id (required)" },
        { flags: "--reason <text>", description: "optional denial reason shown to the model" },
        WAIT_FLAG,
        JSON_FLAG,
        ...HARNESS_FLAGS,
        ...URL_FLAGS,
        ...INSTANCE_FLAGS,
        ENV_FILE_FLAG,
      ],
      examples: [{ cmd: 'fastagent interrupt deny <interruptId> --session <sessionId> --reason "staging only"' }],
      run: async (args, f) =>
        (await import("./commands/interrupt.ts")).runInterruptDeny(args[0] as string | undefined, ".", {
          json: f.json === true,
          ...(typeof f.session === "string" ? { session: f.session } : {}),
          ...(typeof f.reason === "string" ? { reason: f.reason } : {}),
          ...(typeof f.wait === "string" ? { wait: f.wait } : {}),
          ...harnessOptions(f),
          ...urlOptions(f),
          instance: instanceFlags(f),
        }),
    },
    {
      name: "submit",
      summary: "submit structured JSON input for a parked tool request and resume the turn",
      args: [{ name: "<interruptId>", description: "pending interrupt id" }],
      flags: [
        { flags: "--session <id>", description: "owning session id (required)" },
        { flags: "--data <json>", description: 'JSON object payload, or "-" to read from stdin' },
        WAIT_FLAG,
        JSON_FLAG,
        ...HARNESS_FLAGS,
        ...URL_FLAGS,
        ...INSTANCE_FLAGS,
        ENV_FILE_FLAG,
      ],
      examples: [
        { cmd: `fastagent interrupt submit <interruptId> --session <sessionId> --data '{"env":"staging"}'` },
        { cmd: `echo '{"env":"staging"}' | fastagent interrupt submit <interruptId> --session <sessionId> --data -` },
      ],
      run: async (args, f) =>
        (await import("./commands/interrupt.ts")).runInterruptSubmit(args[0] as string | undefined, ".", {
          json: f.json === true,
          ...(typeof f.session === "string" ? { session: f.session } : {}),
          ...(typeof f.data === "string" ? { data: f.data } : {}),
          ...(typeof f.wait === "string" ? { wait: f.wait } : {}),
          ...harnessOptions(f),
          ...urlOptions(f),
          instance: instanceFlags(f),
        }),
    },
  ],
};

const specs: readonly CommandSpec[] = [
  init,
  login,
  logout,
  dev,
  invoke,
  interrupt,
  session,
  info,
  models,
  build,
  start,
  deploy,
  remote,
];

/** The production program assembly (specs + the top-level examples/docs). */
export function buildCliProgram(overrides: ProgramOptions = {}) {
  return buildProgram(specs, {
    examples: [
      { cmd: "fastagent init my-agent && cd my-agent", note: "scaffold an agent" },
      { cmd: "fastagent dev", note: "serve locally and iterate" },
      { cmd: "fastagent deploy init docker", note: "prepare a container for any host" },
    ],
    notes: "Docs: https://github.com/fastagent-sh/fastagent",
    afterRun: async (spec) => {
      if (spec.keepAlive !== true) await closeProxyFetch();
    },
    ...overrides,
  });
}

/** Parse and run one CLI invocation (`argv` = process.argv). */
export async function runCli(argv: readonly string[]): Promise<void> {
  const unsupported = unsupportedRuntime();
  if (unsupported !== undefined) failStartup(new Error(unsupported));
  const stripped = applyChdir(argv);
  await buildCliProgram({
    version: await fastagentVersion(),
  }).parseAsync(stripped);
}
