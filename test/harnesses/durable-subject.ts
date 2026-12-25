/**
 * The Agent on pi-durable as a conformance subject (agent-api-conformance.ts): its storage (SQLite in a temporary
 * directory, by default), a scripted model and the tools the suite's messages ask for.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Message,
  type TranscriptContext,
  createFauxCore,
  createModels,
  createProvider,
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { type Storage, type ToolRegistration, createRegistry, defineExtension } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { createWorkTracker } from "../../packages/fastagent/src/busy.ts";
import type { SandboxMode, SandboxProvider, SandboxSession } from "../../packages/fastagent/src/harness.ts";
import { type DurableAgent, openDurableAgent } from "../../packages/fastagent/src/harnesses/pi-durable/agent.ts";
import { SandboxedExecutionEnv } from "../../packages/fastagent/src/harnesses/pi-durable/execution-env.ts";
import { type ToolResult, defineTool } from "../../packages/fastagent/src/harnesses/tool.ts";
import {
  type InterruptStore,
  createInterruptCoordinator,
  sqliteInterruptStore,
} from "../../packages/fastagent/src/interrupts/index.ts";
import { type AgentApiSubject, questionTool } from "./agent-api-conformance.ts";

const PROVIDER = "subject";

function lastUserText(messages: readonly Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== "user") continue;
    return typeof message.content === "string"
      ? message.content
      : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
  }
  return "";
}

/**
 * The system prompt the model is given: every system message's text, then its sections as the latest message that names
 * each one left it (a later message replaces a section by name, and `null` removes it). A session's instructions are a
 * section.
 */
function systemText(messages: readonly Message[]): string {
  const texts: string[] = [];
  const sections = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== "system") continue;
    texts.push(
      typeof message.content === "string" ? message.content : message.content.map((part) => part.text).join(""),
    );
    for (const [name, section] of Object.entries(message.sections ?? {})) {
      if (section === null) sections.delete(name);
      else sections.set(name, section);
    }
  }
  return [...texts, ...sections.values()].join("\n");
}

const STREAMED = new Set(["slow", "ponder"]);

const HITL_TOOLS = new Set(["approve_hold", "ask_input", "ask_pair", "ask_changed"]);

/** What the model does, chosen by the message it answers (agent-api-conformance.ts lists the words). */
function responder() {
  let flaked = false;
  return (context: TranscriptContext) => {
    const last = context.messages.at(-1);
    if (last?.role === "toolResult") {
      if (HITL_TOOLS.has(last.toolName)) {
        const out = last.content
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("\n")
          .trim();
        return fauxAssistantMessage(`answer: ${last.toolName}:${last.isError ? "error" : "ok"}:${out}`);
      }
      return fauxAssistantMessage(`answer: ${last.toolName}`);
    }
    const text = lastUserText(context.messages);
    if (text === "flaky" && !flaked) {
      flaked = true;
      return fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 the model is overloaded" });
    }
    if (text === "instructions") return fauxAssistantMessage(`instructions: ${systemText(context.messages)}`);
    return respond(text);
  };
}

function respond(text: string) {
  switch (text) {
    case "hold":
    case "mark":
    case "stubborn":
    case "effect":
    case "finish":
    case "stream":
    case "nested":
    case "ask_pair":
    case "ask_changed":
    case "ask_input":
      return fauxAssistantMessage([fauxToolCall(text, {})], { stopReason: "toolUse" });
    case "approve_hold":
      return fauxAssistantMessage([fauxToolCall("approve_hold", { target: "prod" })], { stopReason: "toolUse" });
    case "approve_pair":
      return fauxAssistantMessage(
        [fauxToolCall("approve_step", { step: "first" }), fauxToolCall("approve_step", { step: "second" })],
        { stopReason: "toolUse" },
      );
    case "fail":
      return fauxAssistantMessage("", { stopReason: "error", errorMessage: "The model refused the request" });
    case "long":
      return fauxAssistantMessage("cut short", { stopReason: "length" });
    case "slow":
      return fauxAssistantMessage(`answer: ${"slow ".repeat(32).trim()}`);
    case "ponder":
      return fauxAssistantMessage([fauxThinking("pondering ".repeat(15).trim()), fauxText("answer: ponder")]);
    default:
      return fauxAssistantMessage(`answer: ${text}`);
  }
}

/** A model provider whose `slow` and `ponder` answers stream a few tokens at a time, so they are seen being written. */
function subjectModels(signedOut: boolean) {
  const respond = responder();
  const fast = createFauxCore({ provider: PROVIDER, api: PROVIDER });
  const slow = createFauxCore({
    provider: PROVIDER,
    api: PROVIDER,
    tokensPerSecond: 110,
    tokenSize: { min: 2, max: 2 },
  });
  const stream = (...args: Parameters<typeof fast.streamSimple>) => {
    const core = STREAMED.has(lastUserText(args[1].messages)) && args[1].messages.at(-1)?.role === "user" ? slow : fast;
    core.appendResponses([respond]);
    return core.streamSimple(...args);
  };
  const models = createModels();
  models.setProvider(
    createProvider({
      id: PROVIDER,
      auth: { apiKey: { name: "Subject", resolve: async () => (signedOut ? undefined : { auth: {} }) } },
      models: fast.models,
      api: { stream, streamSimple: stream },
    }),
  );
  return { models, model: { provider: PROVIDER, modelId: fast.getModel().id } };
}

/** A storage that fails every call once `fail()` is called, as a lost disk would. */
function failable(storage: Storage): { storage: Storage; fail(): void } {
  let failed = false;
  const proxy = new Proxy(storage, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (failed && property !== "close") throw new Error("the disk is gone");
        return value.apply(target, args);
      };
    },
  });
  return { storage: proxy, fail: () => (failed = true) };
}

/** Where a subject keeps its sessions: a store of its own per directory, which a reopen of the directory finds again. */
export type SubjectStorage = (directory: string) => Promise<Storage>;

const sqliteIn: SubjectStorage = (directory) => openNodeSqliteStorage(join(directory, "agent.sqlite"));

export interface DurableSubjectOptions {
  readonly sandbox?: SandboxMode;
  readonly sandboxProvider?: SandboxProvider;
}

export function durableSubject(
  openStorage: SubjectStorage = sqliteIn,
  subjectOptions?: DurableSubjectOptions,
): AgentApiSubject {
  let directory = "";
  let current: DurableAgent | undefined;
  let currentInterruptStore: InterruptStore | undefined;
  let currentSandboxSession: SandboxSession | undefined;
  let fail: () => void = () => {};
  let held: (() => void)[] = [];
  let effects = 0;
  let signalled = 0;
  let signedOut = false;

  const emptyParams = { type: "object", properties: {} } as const;
  const holdTool = (name: string, description: string, before: () => void) =>
    defineTool({
      name,
      description,
      parameters: emptyParams,
      execute: (_args, _api, context) => {
        before();
        return new Promise<ToolResult>((resolve, reject) => {
          const release = () => resolve({ output: [{ type: "text", text: "held" }] });
          held.push(release);
          context.abortSignal?.addEventListener(
            "abort",
            () => {
              signalled++;
              held = held.filter((other) => other !== release);
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      },
    });

  const tools = (wrappedTools: readonly ToolRegistration[]) =>
    defineExtension({
      name: "subject",
      tools: [...wrappedTools],
    });
  const allTools = [
    holdTool("hold", "Waits until the test lets it go; stops when aborted", () => {}),
    holdTool("mark", "Has an effect the test counts, then waits like hold", () => {
      effects++;
    }),
    defineTool({
      name: "stubborn",
      description: "Waits until the test lets it go, whatever its abort signal says",
      parameters: emptyParams,
      execute: (_args, _api, context) =>
        new Promise<ToolResult>((resolve) => {
          held.push(() => resolve({ output: [{ type: "text", text: "done" }] }));
          context.abortSignal?.addEventListener("abort", () => signalled++, { once: true });
        }),
    }),
    defineTool({
      name: "effect",
      description: "Has an effect the test counts",
      parameters: emptyParams,
      execute: async () => {
        effects++;
        return { output: [{ type: "text", text: `effect ${effects}` }], details: { count: effects } };
      },
    }),
    defineTool({
      name: "stream",
      description: "Writes a few status lines while it runs, keeping only the tail of them",
      parameters: emptyParams,
      outputLimits: { maxBytes: 24, retain: "tail" },
      execute: async (_args, api) => {
        for (const line of ["one\n", "two\n", "three of the lines\n"]) {
          api.output(line);
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        return {};
      },
    }),
    defineTool({
      name: "nested",
      description: "Calls lookup, as a codemode script does",
      parameters: emptyParams,
      execute: async (_args, api, context) => {
        await api.executeTool("lookup", { city: "London" }, context);
        return { output: [{ type: "text", text: "looked up" }] };
      },
    }),
    defineTool({
      name: "lookup",
      description: "Looks a city up, slowly",
      parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } as const,
      execute: async (args) => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return { output: [{ type: "text", text: `found ${args.city}` }] };
      },
    }),
    defineTool({
      name: "finish",
      description: "Ends the run without another model call",
      parameters: emptyParams,
      execute: async () => ({ output: [{ type: "text", text: "finished" }], control: { terminate: true } }),
    }),
    defineTool({
      name: "approve_hold",
      description: "Gated tool requiring human approval before running and holding",
      parameters: { type: "object", properties: { target: { type: "string" } }, required: ["target"] } as const,
      requiresApproval: (args) => ({ summary: `Approve deploy to ${args.target}`, includeArgs: true }),
      execute: (args, _api, context) => {
        effects++;
        const n = effects;
        return new Promise<ToolResult>((resolve, reject) => {
          const release = () => resolve({ output: [{ type: "text", text: `deployed:${args.target}:${n}` }] });
          held.push(release);
          context.abortSignal?.addEventListener(
            "abort",
            () => {
              signalled++;
              held = held.filter((other) => other !== release);
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
      },
    }),
    defineTool({
      name: "approve_step",
      description: "Fast gated step used to verify multi-tool approval rounds",
      parameters: { type: "object", properties: { step: { type: "string" } }, required: ["step"] } as const,
      requiresApproval: (args) => `Approve step ${args.step}`,
      execute: async (args) => {
        effects++;
        return `step:${args.step}:${effects}`;
      },
    }),
    questionTool("ask_pair"),
    questionTool("ask_changed"),
    defineTool({
      name: "ask_input",
      description: "Requests structured target region input from the caller",
      parameters: emptyParams,
      execute: async (_args, api) => {
        const input = (await api.requestInput({
          prompt: "Choose deployment region",
          schema: {
            type: "object",
            properties: { region: { type: "string", enum: ["us-east-1", "eu-west-1"] } },
            required: ["region"],
            additionalProperties: false,
          } as const,
        })) as { region: string };
        effects++;
        return { output: [{ type: "text", text: `region:${input.region}:${effects}` }] };
      },
    }),
  ];

  const open = async (without: readonly string[] = []): Promise<DurableAgent> => {
    const { models, model } = subjectModels(signedOut);
    const work = createWorkTracker();
    currentInterruptStore = sqliteInterruptStore(join(directory, "interrupts.sqlite"));
    const coordinator = await createInterruptCoordinator({ store: currentInterruptStore, work });
    const filtered = allTools.filter((tool) => !without.includes(tool.name));
    const registry = createRegistry();
    if (subjectOptions?.sandboxProvider !== undefined) {
      registry.install(CodingTools);
      currentSandboxSession = await subjectOptions.sandboxProvider.open({
        instanceName: "subject",
        workdir: directory,
        mode: subjectOptions.sandbox ?? "workspace",
        requiresShell: true,
      });
    }
    const sandboxSession = currentSandboxSession;
    registry.install(tools(coordinator.wrapTools(filtered) as ToolRegistration[]));
    const storage = failable(await openStorage(directory));
    fail = storage.fail;
    const inner = await openDurableAgent({
      storage: storage.storage,
      models: coordinator.wrapModels(models),
      registry,
      name: "subject",
      agent: { name: "Subject Program", description: "A subject." },
      starters: ["Say hello", "What can you do?"],
      model,
      work,
      ...(sandboxSession === undefined
        ? {}
        : {
            env: ({ cwd }) =>
              new SandboxedExecutionEnv({
                session: sandboxSession,
                cwd: cwd ?? sandboxSession.workdir,
                processEnv: {},
              }),
          }),
      commands: () => [{ name: "greet", description: "Greets someone", expand: (args) => `hello ${args}` }],
      // A manual compaction of the suite's short sessions finds something to summarize only when little is kept.
      settings: {
        retry: { maxRetries: 1, baseDelayMs: 1 },
        compaction: { keepRecentTokens: 1 },
        progress: { partialIntervalMs: 25, outputIntervalMs: 15 },
      },
    });
    current = coordinator.wrapAgent(inner);
    return current;
  };

  return {
    async start(options) {
      await current?.close();
      await Promise.resolve(currentSandboxSession?.close()).catch(() => undefined);
      await currentInterruptStore?.close().catch(() => undefined);
      currentSandboxSession = undefined;
      currentInterruptStore = undefined;
      directory = mkdtempSync(join(tmpdir(), "fastagent-durable-"));
      held = [];
      effects = 0;
      signalled = 0;
      signedOut = options?.signedOut ?? false;
      return open();
    },
    async restart(options) {
      const previous = current;
      const previousSandbox = currentSandboxSession;
      const previousInterrupts = currentInterruptStore;
      current = undefined;
      currentSandboxSession = undefined;
      currentInterruptStore = undefined;
      // Closing interrupts running work without settling it, as a process that stops does.
      const closing = previous?.close();
      for (const release of held.splice(0)) release();
      await closing;
      await Promise.resolve(previousSandbox?.close()).catch(() => undefined);
      await previousInterrupts?.close().catch(() => undefined);
      return open(options?.removeTools);
    },
    release() {
      for (const release of held.splice(0)) release();
    },
    busy: () => current?.busy() ?? false,
    held: () => held.length,
    signalled: () => signalled,
    effects: () => effects,
    failStorage: () => fail(),
    async stop() {
      for (const release of held.splice(0)) release();
      await current?.close().catch(() => undefined);
      await Promise.resolve(currentSandboxSession?.close()).catch(() => undefined);
      await currentInterruptStore?.close().catch(() => undefined);
      current = undefined;
      currentSandboxSession = undefined;
      currentInterruptStore = undefined;
    },
  };
}
