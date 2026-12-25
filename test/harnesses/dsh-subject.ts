/**
 * The Agent on `@fastagent-sh/harness-dsh` as a conformance subject (`agent-api-conformance.ts`):
 * mirrors `durable-subject.ts` with the exact same scripted `@earendil-works/pi-ai` model, tools,
 * failure injection, and restartable storage.
 */
import { mkdtempSync, rmSync } from "node:fs";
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
import { defineTool } from "@fastagent-sh/fastagent";
import type { PortableTool, SandboxMode, SandboxProvider } from "@fastagent-sh/fastagent/harness";
import {
  type InterruptStore,
  createInterruptCoordinator,
  sqliteInterruptStore,
} from "../../packages/fastagent/src/interrupts/index.ts";
import { openDshAgent, openSqliteDshStore } from "@fastagent-sh/harness-dsh";
import type { DshAgent, DshEventStoreBackend, FastAgentToolApi } from "../../packages/harness-dsh/src/types.ts";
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

function systemText(messages: readonly Message[]): string {
  return messages
    .filter((message) => message.role === "system")
    .map((message) =>
      typeof message.content === "string" ? message.content : message.content.map((part) => part.text).join(""),
    )
    .join("\n");
}

const STREAMED = new Set(["slow", "ponder"]);

const HITL_TOOLS = new Set(["approve_hold", "ask_input", "ask_pair", "ask_changed"]);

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
    if (text.includes("CONTEXT CHECKPOINT COMPACTION") || text.startsWith("Additional summary instructions:"))
      return fauxAssistantMessage("one, two, three");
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

function subjectModels(signedOut: boolean) {
  const reply = responder();
  const fast = createFauxCore({ provider: PROVIDER, api: PROVIDER });
  const slow = createFauxCore({
    provider: PROVIDER,
    api: PROVIDER,
    tokensPerSecond: 110,
    tokenSize: { min: 2, max: 2 },
  });
  const stream = (...args: Parameters<typeof fast.streamSimple>) => {
    const core = STREAMED.has(lastUserText(args[1].messages)) && args[1].messages.at(-1)?.role === "user" ? slow : fast;
    core.appendResponses([reply]);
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

function failableBackend(inner: DshEventStoreBackend): { backend: DshEventStoreBackend; fail(): void } {
  let failed = false;
  const check = () => {
    if (failed) throw new Error("the disk is gone");
  };
  const wrapHandle = (handle: Awaited<ReturnType<DshEventStoreBackend["open"]>>) => ({
    ...handle,
    get closed() {
      return handle.closed;
    },
    read: async (offset?: number, length?: number) => {
      check();
      return handle.read(offset, length);
    },
    accept: async (...args: Parameters<typeof handle.accept>) => {
      check();
      return handle.accept(...args);
    },
    append: async (events: Parameters<typeof handle.append>[0]) => {
      check();
      return handle.append(events);
    },
    flush: async () => {
      check();
      return handle.flush();
    },
    close: () => handle.close(),
    [Symbol.asyncDispose]: () => handle[Symbol.asyncDispose](),
  });
  const backend: DshEventStoreBackend = {
    create: async (header, opts) => {
      check();
      return wrapHandle(await inner.create(header, opts));
    },
    open: async (id, access) => {
      check();
      return wrapHandle(await inner.open(id, access));
    },
    flush: async () => {
      check();
      return inner.flush();
    },
    stat: async (id) => {
      check();
      return inner.stat(id);
    },
    list: async () => {
      check();
      return inner.list();
    },
    getSessionMeta: async (id) => {
      check();
      return inner.getSessionMeta?.(id);
    },
    updateSessionMeta: async (id, change) => {
      check();
      return inner.updateSessionMeta(id, change);
    },
    putSessionMeta: async (session) => {
      check();
      return inner.putSessionMeta?.(session);
    },
    listSessionMetas: async () => {
      check();
      return (await inner.listSessionMetas?.()) ?? [];
    },
    getMessage: async (sessionId, messageId) => {
      check();
      return inner.getMessage?.(sessionId, messageId);
    },
    getMessageByKey: async (sessionId, key) => {
      check();
      return inner.getMessageByKey?.(sessionId, key);
    },
    settleMessages: async (id, rows) => {
      check();
      return inner.settleMessages(id, rows);
    },
    listMessages: async (sessionId) => {
      check();
      return (await inner.listMessages?.(sessionId)) ?? [];
    },
    putAttachment: async (attachment) => {
      check();
      return inner.putAttachment?.(attachment);
    },
    getAttachment: async (sessionId, ref) => {
      check();
      return inner.getAttachment?.(sessionId, ref);
    },
  };
  return { backend, fail: () => (failed = true) };
}

export type DshSubjectStore = (directory: string) => Promise<DshEventStoreBackend & { close(): Promise<void> }>;

const sqliteIn: DshSubjectStore = async (directory) => openSqliteDshStore(join(directory, "dsh.sqlite"));

export interface DshSubjectOptions {
  readonly sandbox?: SandboxMode;
  readonly sandboxProvider?: SandboxProvider;
}

export function dshSubject(openStore: DshSubjectStore = sqliteIn, subjectOptions?: DshSubjectOptions): AgentApiSubject {
  let directory = "";
  let current: DshAgent | undefined;
  let currentBackend: (DshEventStoreBackend & { close(): Promise<void> }) | undefined;
  let currentInterruptStore: InterruptStore | undefined;
  let fail: () => void = () => {};
  let held: (() => void)[] = [];
  let effects = 0;
  let signalled = 0;
  let signedOut = false;

  const holdTool = (name: string, description: string, before: () => void): PortableTool => ({
    name,
    description,
    parameters: { type: "object", properties: {} },
    execute: ((_args: Record<string, unknown>, _api: FastAgentToolApi, context: { abortSignal?: AbortSignal }) => {
      before();
      return new Promise((resolve, reject) => {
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
    }) as PortableTool["execute"],
  });

  const allTools: PortableTool[] = [
    holdTool("hold", "Waits until the test lets it go; stops when aborted", () => {}),
    holdTool("mark", "Has an effect the test counts, then waits like hold", () => {
      effects++;
    }),
    {
      name: "stubborn",
      description: "Waits until the test lets it go, whatever its abort signal says",
      parameters: { type: "object", properties: {} },
      execute: ((_args: Record<string, unknown>, _api: FastAgentToolApi, context: { abortSignal?: AbortSignal }) =>
        new Promise((resolve) => {
          held.push(() => resolve({ output: [{ type: "text", text: "done" }] }));
          context.abortSignal?.addEventListener("abort", () => signalled++, { once: true });
        })) as PortableTool["execute"],
    },
    {
      name: "effect",
      description: "Has an effect the test counts",
      parameters: { type: "object", properties: {} },
      execute: (async () => {
        effects++;
        return { output: [{ type: "text", text: `effect ${effects}` }], details: { count: effects } };
      }) as PortableTool["execute"],
    },
    {
      name: "stream",
      description: "Writes a few status lines while it runs, keeping only the tail of them",
      parameters: { type: "object", properties: {} },
      outputLimits: { maxBytes: 24, retain: "tail" },
      execute: (async (_args: Record<string, unknown>, api: FastAgentToolApi) => {
        for (const line of ["one\n", "two\n", "three of the lines\n"]) {
          api.output?.(line);
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        return {};
      }) as PortableTool["execute"],
    },
    {
      name: "nested",
      description: "Calls lookup, as a codemode script does",
      parameters: { type: "object", properties: {} },
      execute: (async (
        _args: Record<string, unknown>,
        api: FastAgentToolApi,
        context: { abortSignal?: AbortSignal },
      ) => {
        await api.executeTool?.("lookup", { city: "London" }, context);
        return { output: [{ type: "text", text: "looked up" }] };
      }) as PortableTool["execute"],
    },
    {
      name: "lookup",
      description: "Looks a city up, slowly",
      parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      execute: (async (args: { city: string }) => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return { output: [{ type: "text", text: `found ${args.city}` }] };
      }) as PortableTool["execute"],
    },
    {
      name: "finish",
      description: "Ends the run without another model call",
      parameters: { type: "object", properties: {} },
      execute: (async () => ({
        output: [{ type: "text", text: "finished" }],
        control: { terminate: true },
      })) as PortableTool["execute"],
    },
    defineTool({
      name: "approve_hold",
      description: "Gated tool requiring human approval before running and holding",
      parameters: { type: "object", properties: { target: { type: "string" } }, required: ["target"] } as const,
      requiresApproval: (args) => ({ summary: `Approve deploy to ${args.target}`, includeArgs: true }),
      execute: (args, _api, context) => {
        effects++;
        const n = effects;
        return new Promise((resolve, reject) => {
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
      parameters: { type: "object", properties: {} } as const,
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

  const open = async (without: readonly string[] = []): Promise<DshAgent> => {
    const { models, model } = subjectModels(signedOut);
    currentBackend = await openStore(directory);
    currentInterruptStore = sqliteInterruptStore(join(directory, "interrupts.sqlite"));
    const coordinator = await createInterruptCoordinator({ store: currentInterruptStore });
    const wrapped = failableBackend(currentBackend);
    fail = wrapped.fail;
    const inner = await openDshAgent({
      name: "subject",
      agent: { name: "Subject Program", description: "A subject." },
      starters: ["Say hello", "What can you do?"],
      workdir: directory,
      models: coordinator.wrapModels(models),
      model,
      tools: coordinator.wrapTools(allTools.filter((tool) => !without.includes(tool.name))),
      commands: () => [{ name: "greet", description: "Greets someone", expand: (args) => `hello ${args}` }],
      retry: { maxRetries: 1, baseDelayMs: 1 },
      ...(subjectOptions?.sandboxProvider === undefined
        ? { sandbox: "off" as const }
        : {
            codingTools: true,
            sandbox: subjectOptions.sandbox ?? "workspace",
            sandboxProvider: subjectOptions.sandboxProvider,
          }),
      storage: wrapped.backend,
    });
    current = coordinator.wrapAgent(inner);
    return current;
  };

  return {
    async start(options) {
      await current?.close();
      await currentBackend?.close().catch(() => undefined);
      await currentInterruptStore?.close().catch(() => undefined);
      currentBackend = undefined;
      currentInterruptStore = undefined;
      if (directory) rmSync(directory, { recursive: true, force: true });
      directory = mkdtempSync(join(tmpdir(), "fastagent-dsh-"));
      held = [];
      effects = 0;
      signalled = 0;
      signedOut = options?.signedOut ?? false;
      return open();
    },
    async restart(options) {
      const previous = current;
      const previousBackend = currentBackend;
      const previousInterrupts = currentInterruptStore;
      current = undefined;
      currentBackend = undefined;
      currentInterruptStore = undefined;
      const closing = previous?.close();
      for (const release of held.splice(0)) release();
      await closing;
      await previousBackend?.close().catch(() => undefined);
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
      await currentBackend?.close().catch(() => undefined);
      await currentInterruptStore?.close().catch(() => undefined);
      if (directory) rmSync(directory, { recursive: true, force: true });
      directory = "";
      current = undefined;
      currentBackend = undefined;
      currentInterruptStore = undefined;
    },
  };
}
