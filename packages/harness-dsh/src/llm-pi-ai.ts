/**
 * DSH `LlmAdapter` backed directly by FastAgent's `@earendil-works/pi-ai` `Models` registry.
 * Preserves provider auth resolution (`AUTH` -> `auth_required`), streaming text/thinking/tool-call deltas,
 * reasoning effort mapping, image attachments, and exact per-call cost reporting.
 */
import {
  LlmAdapter,
  resolveRetryPolicy,
  LlmError,
  type ReasoningEffortId,
  ToolCallId,
  type ContentBlock,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type RequestMessage,
  type StreamChunk,
  type TokenUsage,
} from "@deepseek-ai/dsh-llm";
import type {
  AssistantMessage as PiAssistantMessage,
  Context as PiContext,
  ImageContent,
  JsonObject,
  Message as PiMessage,
  Models,
  TextContent,
  Tool as PiTool,
  ToolCall as PiToolCall,
  ToolResultMessage as PiToolResultMessage,
} from "@earendil-works/pi-ai";
import {
  classifyPiAiError,
  toPiThinkingLevel,
  type HarnessTelemetryContext,
  type HarnessTelemetrySpan,
} from "@fastagent-sh/fastagent/harness";
import type { DshHarnessOptions, DshStoredAttachment } from "./types.ts";

/** Inline image marker embedded in DSH user messages so adapters can supply raw bytes to pi-ai. */
export const IMAGE_REF_PREFIX = "__fastagent_image_ref__:";

export interface PiAiAdapterHooks {
  retry?: DshHarnessOptions["retry"];
  compactionInstructions?: (sessionId: string, provider: string, model: string) => string | undefined;
  canDispatch?: (sessionId: string) => boolean;
  instructions?: (sessionId: string) => string | undefined;
  /** Resolve a durable attachment ref for a session so image blocks reach pi-ai as base64. */
  resolveAttachment?: (sessionId: string, ref: string) => Promise<DshStoredAttachment | undefined>;
  /** Optional telemetry context for wrapping model calls in content-free spans. */
  telemetry?: HarnessTelemetryContext;
}

function extractText(content: string | readonly ContentBlock[]): string {
  if (typeof content === "string") return content;
  return content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

async function toPiMessages(
  messages: readonly RequestMessage[],
  system: string | undefined,
  sessionId: string | undefined,
  resolveAttachment: PiAiAdapterHooks["resolveAttachment"],
): Promise<PiMessage[]> {
  const out: PiMessage[] = [];
  if (system !== undefined && system.length > 0) {
    out.push({ role: "system", content: system, timestamp: Date.now() });
  }
  const toolNames = new Map<string, string>();
  for (const msg of messages) {
    if (msg.role === "system") {
      const text = extractText(msg.content);
      if (text.length > 0) {
        out.push({ role: "system", content: text, timestamp: Date.now() });
      }
      continue;
    }
    if (msg.role === "developer") {
      const text = extractText(msg.content);
      if (text.length > 0) {
        out.push({ role: "system", content: text, timestamp: Date.now() });
      }
      continue;
    }
    if (msg.role === "user") {
      if ("source" in msg && msg.source?.kind === "fastagent-recovery") continue;
      if (typeof msg.content === "string") {
        out.push({ role: "user", content: msg.content, timestamp: Date.now() });
        continue;
      }
      const parts: Array<TextContent | ImageContent> = [];
      for (const block of msg.content) {
        if (block.type !== "text") continue;
        if (block.text.startsWith(IMAGE_REF_PREFIX) && sessionId !== undefined && resolveAttachment !== undefined) {
          const ref = block.text.slice(IMAGE_REF_PREFIX.length);
          const attachment = await resolveAttachment(sessionId, ref);
          if (attachment !== undefined) {
            parts.push({
              type: "image",
              mimeType: attachment.mimeType,
              data: Buffer.from(attachment.data).toString("base64"),
            });
            continue;
          }
        }
        parts.push({ type: "text", text: block.text });
      }
      out.push({
        role: "user",
        content: parts.length === 1 && parts[0]?.type === "text" ? parts[0].text : parts,
        timestamp: Date.now(),
      });
      continue;
    }
    if (msg.role === "assistant") {
      const content: PiAssistantMessage["content"] = [];
      for (const block of msg.content) {
        if (block.type === "text") {
          content.push({ type: "text", text: block.text });
        } else if (block.type === "reasoning") {
          content.push({ type: "thinking", thinking: block.text });
        } else if (block.type === "tool-call") {
          toolNames.set(block.id, block.name);
          let parsedArgs: JsonObject = {};
          try {
            const parsed = JSON.parse(block.arguments || "{}");
            if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
              parsedArgs = parsed as JsonObject;
            }
          } catch {
            // Preserve empty args if malformed JSON was persisted.
          }
          content.push({
            type: "toolCall",
            id: block.id,
            name: block.name,
            arguments: parsedArgs,
          } satisfies PiToolCall);
        }
      }
      out.push({
        role: "assistant",
        content,
        api: "pi-ai",
        provider: msg.source.provider,
        model: msg.source.model,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: content.some((part) => part.type === "toolCall") ? "toolUse" : "stop",
        timestamp: Date.now(),
      });
      continue;
    }
    if (msg.role === "tool") {
      const toolCallId = msg.toolCallId;
      const text = extractText(msg.content);
      const toolResult: PiToolResultMessage = {
        role: "toolResult",
        toolCallId,
        toolName: toolNames.get(toolCallId) ?? "tool",
        content: [{ type: "text", text }],
        isError: msg.isError === true,
        timestamp: Date.now(),
      };
      out.push(toolResult);
    }
  }
  return out;
}

/**
 * Bridges a `@earendil-works/pi-ai` `Models` registry into DSH's `LlmRuntime`.
 */
export class PiAiModelsAdapter extends LlmAdapter {
  private readonly models: Models;
  private readonly hooks: PiAiAdapterHooks;

  constructor(models: Models, hooks: PiAiAdapterHooks = {}) {
    super();
    this.models = models;
    this.hooks = hooks;
  }

  override providerRetryPolicy() {
    const initialDelayMs = this.hooks.retry?.baseDelayMs ?? 1;
    return resolveRetryPolicy(
      {
        mode: "normal",
        maxRetries: this.hooks.retry?.maxRetries ?? 1,
        retryableCodes: ["RATE_LIMIT", "SERVER"],
        backoff: { initialDelayMs, maxDelayMs: Math.max(10000, initialDelayMs), jitterRatio: 0 },
      },
      "retry",
    );
  }

  override providerInfo(provider: string): LlmProviderInfo {
    const found = this.models.getProvider(provider);
    return {
      id: provider,
      name: found?.name ?? provider,
    };
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return this.models.getModels(provider).map((model) => ({
      provider: model.provider,
      id: model.id,
      name: model.name || model.id,
    }));
  }

  override async resolveModel(provider: string, modelId: string): Promise<LlmResolvedModelInfo> {
    const found = this.models.getModel(provider, modelId);
    return {
      provider,
      id: modelId,
      name: found?.name ?? modelId,
      ...(found?.contextWindow !== undefined ? { context: { contextWindow: found.contextWindow } } : {}),
      reasoning: {
        efforts: (["minimal", "low", "medium", "high", "xhigh", "max"] as const).map((id) => ({
          id: id as ReasoningEffortId,
          name: id,
        })),
      },
    };
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const model = this.models.getModel(options.provider, options.model);
    if (model === undefined) {
      throw new LlmError(`Model "${options.provider}/${options.model}" is not available`, "UNKNOWN_MODEL");
    }
    const auth = await this.models.getAuth(model);
    if (auth === undefined) {
      throw new LlmError(`Provider "${options.provider}" has no credential`, "AUTH", { status: 401 });
    }

    // Native prompt sections retain superseded text. Session overrides are replaceable per request.
    const instructions =
      options.sessionId === undefined || options.purpose === "compaction"
        ? undefined
        : this.hooks.instructions?.(options.sessionId);
    const piMessages = await toPiMessages(
      options.messages,
      [options.system, instructions].filter(Boolean).join("\n\n"),
      options.sessionId,
      this.hooks.resolveAttachment,
    );
    if (options.purpose === "compaction" && options.sessionId) {
      const focus = this.hooks.compactionInstructions?.(options.sessionId, options.provider, options.model);
      if (focus)
        piMessages.push({ role: "user", content: `Additional summary instructions: ${focus}`, timestamp: Date.now() });
    }
    const piTools: PiTool[] | undefined =
      options.purpose === "compaction"
        ? undefined
        : options.tools?.map((tool) => ({
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters as PiTool["parameters"],
          }));
    const context: PiContext = {
      messages: piMessages,
      ...(piTools !== undefined && piTools.length > 0 ? { tools: piTools } : {}),
    };

    let finishSpan: ((err?: unknown) => void) | undefined;
    let spanDone: Promise<void> | undefined;
    let stepSpan: HarnessTelemetrySpan | undefined;
    if (this.hooks.telemetry !== undefined) {
      const telemetry = this.hooks.telemetry;
      const spanReady = new Promise<HarnessTelemetrySpan | undefined>((resolveReady) => {
        spanDone = Promise.resolve()
          .then(() =>
            telemetry.startSpan(
              {
                name: "fastagent.dsh.step",
                attributes: {
                  harness: "dsh",
                  ...(options.sessionId !== undefined ? { "session.id": options.sessionId } : {}),
                },
              },
              (span) =>
                new Promise<void>((resolveSpan, rejectSpan) => {
                  finishSpan = (err) => (err === undefined ? resolveSpan() : rejectSpan(err));
                  resolveReady(span);
                }),
            ),
          )
          .catch(() => {})
          .finally(() => {
            resolveReady(undefined);
          });
      });
      stepSpan = await spanReady;
    }

    let streamError: unknown;
    let responseStatus: number | undefined;
    try {
      const reasoning = toPiThinkingLevel(options.reasoningEffort);
      options.signal?.throwIfAborted();
      if (options.sessionId && this.hooks.canDispatch?.(options.sessionId) === false)
        throw LlmError.fromFailure({ message: "Session is no longer writable", code: "DSH_CHECKPOINT_FAILED" });
      const eventStream = this.models.streamSimple(model, context, {
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
        ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
        ...(reasoning !== undefined ? { reasoning } : {}),
        ...(stepSpan !== undefined ? { telemetry: stepSpan as never } : {}),
        onResponse: (response) => {
          responseStatus = response.status;
        },
      });

      const toolCallIds = new Map<number, { id: ReturnType<typeof ToolCallId>; name: string }>();

      for await (const event of eventStream) {
        if (event.type === "done" || event.type === "error") {
          const u = (event.type === "done" ? event.message : event.error).usage;
          const usage: TokenUsage & { modelKey: string; cost?: number } = {
            modelKey: `${options.provider}/${options.model}`,
            inputTokens: u.input,
            outputTokens: u.output,
            ...(u.totalTokens > 0 && { totalTokens: u.totalTokens }),
            ...(u.cacheRead > 0 && { cacheReadTokens: u.cacheRead }),
            ...(u.cacheWrite > 0 && { cacheWriteTokens: u.cacheWrite }),
            ...(u.cost.total > 0 && { cost: u.cost.total }),
          };
          yield { type: "usage", usage };
        }
        switch (event.type) {
          case "text_start":
            yield { type: "block-start", index: event.contentIndex, blockType: "text" };
            break;
          case "text_delta":
            yield { type: "text-delta", index: event.contentIndex, text: event.delta };
            break;
          case "text_end":
            yield { type: "block-end", index: event.contentIndex, block: { type: "text", text: event.content } };
            break;
          case "thinking_start":
            yield { type: "block-start", index: event.contentIndex, blockType: "reasoning" };
            break;
          case "thinking_delta":
            yield { type: "reasoning-delta", index: event.contentIndex, text: event.delta };
            break;
          case "thinking_end":
            yield {
              type: "block-end",
              index: event.contentIndex,
              block: { type: "reasoning", text: event.content },
            };
            break;
          case "toolcall_start": {
            const part = event.partial.content[event.contentIndex];
            const rawId = part?.type === "toolCall" && part.id ? part.id : `call_${event.contentIndex}`;
            const name = part?.type === "toolCall" ? part.name : "";
            const callId = ToolCallId(rawId);
            toolCallIds.set(event.contentIndex, { id: callId, name });
            yield { type: "block-start", index: event.contentIndex, blockType: "tool-call" };
            if (name) {
              yield { type: "tool-call-delta", index: event.contentIndex, id: callId, name, argumentsDelta: "" };
            }
            break;
          }
          case "toolcall_delta": {
            const meta = toolCallIds.get(event.contentIndex);
            const part = event.partial.content[event.contentIndex];
            const callId =
              meta?.id ?? ToolCallId(part?.type === "toolCall" && part.id ? part.id : `call_${event.contentIndex}`);
            const name = meta?.name || (part?.type === "toolCall" ? part.name : undefined);
            if (meta === undefined && name !== undefined) toolCallIds.set(event.contentIndex, { id: callId, name });
            yield {
              type: "tool-call-delta",
              index: event.contentIndex,
              id: callId,
              ...(name !== undefined ? { name } : {}),
              argumentsDelta: event.delta,
            };
            break;
          }
          case "toolcall_end": {
            const callId = ToolCallId(event.toolCall.id);
            yield {
              type: "block-end",
              index: event.contentIndex,
              block: {
                type: "tool-call",
                id: callId,
                name: event.toolCall.name,
                arguments: JSON.stringify(event.toolCall.arguments ?? {}),
              },
            };
            break;
          }
          case "done": {
            const reason =
              event.reason === "toolUse"
                ? ({ kind: "tool-calls" } as const)
                : event.reason === "length"
                  ? ({ kind: "max-tokens" } as const)
                  : ({ kind: "stop" } as const);
            yield { type: "finish", reason };
            return;
          }
          case "error": {
            const errMessage = event.error.errorMessage || "Model call failed";
            if (event.reason === "aborted") {
              yield {
                type: "finish",
                reason: { kind: "aborted", failure: { message: errMessage, code: "ABORTED" } },
              };
              return;
            }
            const classified = classifyPiAiError(event.error, responseStatus);
            throw new LlmError(
              errMessage,
              classified.code,
              classified.status !== undefined ? { status: classified.status } : undefined,
            );
          }
        }
      }
    } catch (error) {
      streamError = error;
      throw error;
    } finally {
      finishSpan?.(streamError);
      await spanDone;
    }
  }
}
