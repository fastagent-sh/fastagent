/**
 * Executes resolved durable interrupt items (approved / submitted / denied) after all pending interrupts on a
 * parked message settle, forwarding live tool progress and catching follow-up `ToolParkedSignal` pauses.
 */
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { type ContentPart, InterruptId, type Json, type SessionId } from "@fastagent-sh/client/agent-api";
import {
  type PortableTool,
  REQUEST_TOOL_INPUT,
  type ToolExecutionApi,
  type ToolExecutionContext,
  retainToolOutput,
} from "../harnesses/tool.ts";
import {
  isApprovalItem,
  type RewrittenToolResult,
  type StagedInterruptItem,
  type StoredInterruptItem,
} from "./store.ts";
import { EXECUTING_RESOLVED_TOOL, ToolParkedSignal, inputQuestion } from "./tool-wrapper.ts";

export type ReplayRoundOutcome =
  | { readonly kind: "aborted" }
  | { readonly kind: "reparked"; readonly parkedItem: StagedInterruptItem }
  | {
      readonly kind: "completed";
      readonly outcomes: readonly RewrittenToolResult[];
      readonly shouldTerminateImmediately: boolean;
    };

export async function replayResolvedTools(params: {
  readonly sessionId: SessionId;
  readonly items: readonly StoredInterruptItem[];
  readonly toolsByName: ReadonlyMap<string, PortableTool>;
  readonly signal: AbortSignal;
  readonly isClosed: () => boolean;
  readonly onProgress: (event: {
    readonly toolCallId: string;
    readonly text: string;
    readonly output?: string;
  }) => void;
}): Promise<ReplayRoundOutcome> {
  const { sessionId, items, toolsByName, signal, isClosed, onProgress } = params;
  const outcomes: RewrittenToolResult[] = [];
  let shouldTerminateImmediately = false;

  for (const item of items) {
    if (signal.aborted || isClosed()) return { kind: "aborted" };
    const { toolCallId, toolName } = item.interrupt;
    if (item.state.status === "denied") {
      const reasonSuffix = item.state.outcome.reason ? `: ${item.state.outcome.reason}` : ".";
      outcomes.push({
        toolCallId,
        toolName,
        isError: true,
        content: [{ type: "text", text: `Tool "${toolName}" was denied by the user${reasonSuffix}` }],
      });
      continue;
    }
    const tool = toolsByName.get(toolName);
    if (tool === undefined) {
      outcomes.push({
        toolCallId,
        toolName,
        isError: true,
        content: [{ type: "text", text: `Tool "${toolName}" is no longer registered on this agent.` }],
      });
      continue;
    }

    let streamedOutput = "";
    let lastLine = "";
    const execContext: ToolExecutionContext = { abortSignal: signal, sessionId, toolCallId };
    const answers =
      !isApprovalItem(item) && item.state.status === "submitted"
        ? [
            ...item.priorAnswers,
            {
              summary: item.interrupt.summary,
              ...(item.interrupt.inputSchema && { inputSchema: item.interrupt.inputSchema }),
              input: item.state.input,
            },
          ]
        : [];
    let cursor = 0;
    const handleRequestInput = async <
      TSchema extends Parameters<ToolExecutionApi["requestInput"]>[0]["schema"],
    >(reqOptions: {
      readonly prompt: string;
      readonly schema?: TSchema;
    }) => {
      const { question, validate } = inputQuestion(toolName, reqOptions.prompt, reqOptions.schema);
      const saved = answers[cursor];
      if (saved) {
        if (saved.summary !== question.summary || !isDeepStrictEqual(saved.inputSchema, question.inputSchema))
          throw new Error("The input question changed before the tool resumed.");
        cursor++;
        const input = structuredClone(saved.input);
        if (!validate) return input;
        const validated = await validate(input);
        if (!validated.ok) throw new Error("The saved input no longer passes validation.");
        return validated.value;
      }
      if (items.length !== 1) throw new Error("A parallel tool round cannot pause again for input.");
      throw new ToolParkedSignal({
        id: InterruptId.make(`int_${randomUUID()}`),
        kind: "input",
        toolCallId,
        toolName,
        ...question,
        priorAnswers: answers,
        rawArgs: item.rawArgs,
        createdAt: Date.now(),
      });
    };
    const execApi: ToolExecutionApi = {
      output(chunk: string) {
        streamedOutput = retainToolOutput(streamedOutput + chunk, tool.outputLimits);
        const lines = streamedOutput
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        const latest = lines.at(-1);
        if (latest !== undefined && latest !== lastLine) {
          lastLine = latest;
          onProgress({
            toolCallId,
            text: latest,
            ...(lines.length > 1 ? { output: streamedOutput.trimEnd() } : {}),
          });
        }
      },
      async executeTool(nestedName, nestedArgs, nestedCtx) {
        const target = toolsByName.get(nestedName);
        if (target === undefined) throw new Error(`Unknown tool: ${nestedName}`);
        const nestedResult = await target.execute(nestedArgs, execApi, {
          abortSignal: nestedCtx?.abortSignal ?? signal,
          sessionId: nestedCtx?.sessionId ?? sessionId,
        });
        return { ...(nestedResult.isError === undefined ? {} : { isError: nestedResult.isError }) };
      },
      requestInput: handleRequestInput as ToolExecutionApi["requestInput"],
    };
    Object.defineProperty(execApi, EXECUTING_RESOLVED_TOOL, { value: true, enumerable: false });
    Object.defineProperty(execApi, REQUEST_TOOL_INPUT, {
      enumerable: false,
      value: handleRequestInput,
    });

    try {
      const result = await tool.execute(item.rawArgs, execApi, execContext);
      if (cursor !== answers.length) throw new Error("The tool no longer asks all of its saved questions.");
      if (result.control?.terminate === true) shouldTerminateImmediately = true;
      const explicitParts: ContentPart[] = (result.output ?? []).map((p) => ({ type: "text", text: p.text }));
      const content: ContentPart[] =
        explicitParts.length > 0
          ? explicitParts
          : streamedOutput.trimEnd().length > 0
            ? [{ type: "text", text: streamedOutput.trimEnd() }]
            : [{ type: "text", text: "ok" }];
      outcomes.push({
        toolCallId,
        toolName,
        isError: result.isError === true,
        content,
        ...(result.details === undefined ? {} : { details: result.details as Json }),
      });
    } catch (error) {
      if (signal.aborted) return { kind: "aborted" };
      if (error instanceof ToolParkedSignal) {
        return { kind: "reparked", parkedItem: error.item };
      }
      outcomes.push({
        toolCallId,
        toolName,
        isError: true,
        content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
      });
    }
  }

  if (signal.aborted || isClosed()) return { kind: "aborted" };
  return { kind: "completed", outcomes, shouldTerminateImmediately };
}
