/**
 * Tool bridge from FastAgent's harness-neutral `defineTool` (JSON Schema / Standard Schema v1) into DSH's
 * `@deepseek-ai/dsh-tools` registration contract (`output: { schema, render, presentationMeta }`).
 */
import type { ToolDefinition as DshRuntimeToolDefinition, ToolRunContext } from "@deepseek-ai/dsh-tools";
import { retainToolOutput, type HarnessTelemetryContext, type PortableTool } from "@fastagent-sh/fastagent/harness";
import type { FastAgentToolApi } from "./types.ts";

type DshPresentationMeta = ReturnType<NonNullable<DshRuntimeToolDefinition["output"]["presentationMeta"]>>;

const TOOL_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    text: { type: "string" },
    isError: { type: "boolean" },
  },
  required: ["text"],
  additionalProperties: true,
};

interface ToolProgressEvent {
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly text: string;
  readonly output?: string;
}

export interface ToolBridgeRuntime {
  readonly toolsByName: ReadonlyMap<string, PortableTool>;
  readonly canExecute?: (sessionId: string, name: string) => boolean;
  readonly onProgress: (event: ToolProgressEvent) => void;
  readonly telemetry?: HarnessTelemetryContext;
}

function formatNestedCall(name: string, args: unknown): string {
  if (typeof args === "object" && args !== null && !Array.isArray(args)) {
    const values = Object.values(args).filter((v) => typeof v === "string" || typeof v === "number");
    if (values.length > 0) return `${name} ${values.map(String).join(" ")}`;
  }
  return name;
}

export function validateFastAgentTool(tool: PortableTool): void {
  if (!tool.name || typeof tool.name !== "string") {
    throw new Error("DSH tool bridge requires a non-empty tool name");
  }
  if (
    tool.parameters !== null &&
    (typeof tool.parameters === "object" || typeof tool.parameters === "function") &&
    "~standard" in tool.parameters
  ) {
    throw new Error(
      `DSH tool "${tool.name}" received an unconverted Standard Schema; wrap it with defineTool from "@fastagent-sh/fastagent"`,
    );
  }
  if (typeof tool.parameters !== "object" || tool.parameters === null || Array.isArray(tool.parameters)) {
    throw new Error(`DSH tool "${tool.name}" requires an object JSON Schema for parameters`);
  }
}

function renderToolOutput(_args: unknown, value: unknown): Array<{ readonly type: "text"; readonly text: string }> {
  const text =
    typeof value === "object" &&
    value !== null &&
    "text" in value &&
    typeof (value as { text?: unknown }).text === "string"
      ? (value as { text: string }).text
      : JSON.stringify(value);
  return [{ type: "text", text }];
}

function extractResultText(
  result: { readonly output?: ReadonlyArray<{ readonly type: string; readonly text?: string }> } | undefined,
): string {
  return (result?.output ?? [])
    .map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : JSON.stringify(part)))
    .join("\n");
}

/**
 * Bridge a FastAgent tool for live DSH execution with streaming `api.output()` progress,
 * nested `api.executeTool()` attribution on the outer `toolCallId`, `details` persistence,
 * and `control.terminate` -> `exec.concludeTurn()`.
 */
export function bridgeDshRuntimeTool(tool: PortableTool, runtime: ToolBridgeRuntime): DshRuntimeToolDefinition {
  validateFastAgentTool(tool);
  return {
    name: tool.name,
    description: tool.description,
    parameters: structuredClone(tool.parameters) as Record<string, unknown>,
    output: {
      schema: TOOL_OUTPUT_SCHEMA as DshRuntimeToolDefinition["output"]["schema"],
      render: (args, value) => renderToolOutput(args, value),
      presentationMeta: (_args, value): DshPresentationMeta => {
        if (typeof value === "object" && value !== null && "details" in value) {
          const details = (value as { details?: unknown }).details;
          if (details !== undefined) return structuredClone(details) as DshPresentationMeta;
        }
        return null;
      },
    },
    async execute(args: unknown, exec: ToolRunContext) {
      const input =
        typeof args === "object" && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
      const sessionId = exec.agent?.id;
      const checkTool = (name: string) => {
        if (runtime.canExecute && (!sessionId || !runtime.canExecute(sessionId, name)))
          throw new Error(`Tool is not available: ${name}`);
      };
      if (exec.parent) {
        if (!exec.agent || !(await exec.agent.ctx.sessions.flush(exec.agent.session)))
          throw new Error("Program dispatch was not checkpointed");
        exec.signal.throwIfAborted();
        checkTool("batch");
      }
      checkTool(tool.name);
      const toolCallId = String(exec.callId);
      let streamedOutput = "";
      let lastReportedLine = "";

      const api: FastAgentToolApi = {
        output(chunk: string) {
          streamedOutput = retainToolOutput(streamedOutput + chunk, tool.outputLimits);
          if (sessionId === undefined) return;
          const nonEmpty = streamedOutput
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.length > 0);
          const latest = nonEmpty.at(-1);
          if (latest !== undefined && latest !== lastReportedLine) {
            lastReportedLine = latest;
            runtime.onProgress({
              sessionId,
              toolCallId,
              text: latest,
              ...(nonEmpty.length > 1 ? { output: streamedOutput.trimEnd() } : {}),
            });
          }
        },
        async executeTool(
          nestedName: string,
          nestedArgs: unknown,
          context?: { readonly abortSignal?: AbortSignal; readonly sessionId?: string },
        ) {
          if (exec.parent) throw new Error("Program bindings cannot dispatch another tool.");
          checkTool(nestedName);
          const target = runtime.toolsByName.get(nestedName);
          if (target === undefined) throw new Error(`Unknown tool: ${nestedName}`);
          if (sessionId !== undefined) {
            runtime.onProgress({
              sessionId,
              toolCallId,
              text: formatNestedCall(nestedName, nestedArgs),
            });
          }
          const nestedInput =
            typeof nestedArgs === "object" && nestedArgs !== null && !Array.isArray(nestedArgs)
              ? (nestedArgs as Record<string, unknown>)
              : {};
          const effectiveSessionId = sessionId ?? context?.sessionId;
          return (
            target.execute as (
              args: Record<string, unknown>,
              api: FastAgentToolApi,
              context: { abortSignal: AbortSignal; sessionId?: string },
            ) => Promise<unknown>
          )(nestedInput, api, {
            abortSignal: context?.abortSignal ?? exec.signal,
            ...(effectiveSessionId !== undefined ? { sessionId: effectiveSessionId } : {}),
          });
        },
      };

      const runTool = async () => {
        const result = await (
          tool.execute as (
            args: Record<string, unknown>,
            api: FastAgentToolApi,
            context: { abortSignal: AbortSignal; sessionId?: string; toolCallId?: string },
          ) => Promise<{
            readonly output?: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
            readonly details?: unknown;
            readonly isError?: boolean;
            readonly control?: { readonly terminate?: boolean };
          }>
        )(input, api, {
          abortSignal: exec.signal,
          toolCallId,
          ...(sessionId !== undefined ? { sessionId } : {}),
        });

        if (result?.control?.terminate === true) exec.concludeTurn();
        const explicitText = extractResultText(result);
        const text = explicitText.length > 0 ? explicitText : streamedOutput.trimEnd();
        if (result?.isError === true) {
          throw new Error(text || "Tool execution failed");
        }
        return {
          text,
          ...(result?.details !== undefined ? { details: structuredClone(result.details) } : {}),
        };
      };

      if (runtime.telemetry === undefined) return runTool();
      return runtime.telemetry.startSpan(
        {
          name: "fastagent.dsh.tool",
          attributes: {
            harness: "dsh",
            "tool.name": tool.name,
            ...(sessionId !== undefined ? { "session.id": sessionId } : {}),
          },
        },
        async (span) => {
          try {
            return await runTool();
          } catch (error) {
            span.setStatus({ status: "error", error: { name: "ToolError", message: "tool execution failed" } });
            throw error;
          }
        },
      );
    },
  };
}
