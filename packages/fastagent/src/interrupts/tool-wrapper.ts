/**
 * Portable tool interception for `requiresApproval` and `api.requestInput()` inside the interrupt coordinator.
 * Stages pending interrupt frames on `ActiveAttempt` and returns `control: { terminate: true }` so the inner
 * harness turn concludes cleanly while the outer serving session transitions to `awaiting_approval` / `input_required`.
 */
import { randomUUID } from "node:crypto";
import {
  InterruptId,
  type Json,
  type MessageId,
  type SessionEvent,
  type SessionId,
} from "@fastagent-sh/client/agent-api";
import {
  type PortableTool,
  REQUEST_TOOL_INPUT,
  type ToolExecutionApi,
  compileToolSchema,
  sessionIdOf,
  toolCallIdOf,
} from "../harnesses/tool.ts";
import {
  PLACEHOLDER_PREFIX,
  type RewrittenToolResult,
  type StagedInterruptItem,
  hashNormalizedArgs,
  normalizeApprovalDecision,
} from "./store.ts";

export const EXECUTING_RESOLVED_TOOL: unique symbol = Symbol.for("@fastagent-sh/fastagent/executingResolvedTool");

export class ToolParkedSignal {
  readonly item: StagedInterruptItem;
  constructor(item: StagedInterruptItem) {
    this.item = item;
  }
}

export interface PendingStreamToolEntry {
  readonly placeholderId?: string;
  readonly outcome: RewrittenToolResult;
}

export interface ActiveAttempt {
  readonly sessionId: SessionId;
  outerMessageId?: MessageId;
  innerMessageId?: MessageId;
  continuationNonce?: string;
  pendingToolEntries?: readonly PendingStreamToolEntry[];
  readonly staged: StagedInterruptItem[];
  readonly stagedToolCallIds: Set<string>;
  readonly parkReady: PromiseWithResolvers<readonly SessionEvent[] | undefined>;
}

export const makeParkReady = () => Promise.withResolvers<readonly SessionEvent[] | undefined>();

export function wrapToolForInterrupts(
  tool: PortableTool,
  toolsByName: Map<string, PortableTool>,
  activeAttempts: Map<string, ActiveAttempt>,
): PortableTool {
  toolsByName.set(tool.name, tool);

  const stageItem = (sessionId: SessionId, item: StagedInterruptItem, callId: string): void => {
    let attempt = activeAttempts.get(sessionId);
    if (attempt === undefined) {
      attempt = { sessionId, staged: [], stagedToolCallIds: new Set(), parkReady: makeParkReady() };
      activeAttempts.set(sessionId, attempt);
    }
    attempt.staged.push(item);
    attempt.stagedToolCallIds.add(callId);
  };

  return {
    ...tool,
    execute: async (rawArgs, api, context) => {
      const isResumedExecution = typeof api === "object" && api !== null && EXECUTING_RESOLVED_TOOL in api;
      const sessionId = await sessionIdOf(api, context);
      const callId = toolCallIdOf(api, context) ?? `call_${randomUUID()}`;

      if (!isResumedExecution && sessionId !== undefined && tool.requiresApproval !== undefined) {
        let parsedArgs: unknown = rawArgs;
        if (tool.validateArguments !== undefined) {
          const checked = await tool.validateArguments(rawArgs);
          if (!checked.ok) {
            return { output: [{ type: "text", text: `Invalid arguments: ${checked.message}` }], isError: true };
          }
          parsedArgs = checked.value;
        }
        const rawDecision =
          typeof tool.requiresApproval === "function" ? await tool.requiresApproval(parsedArgs) : tool.requiresApproval;
        const normalized = normalizeApprovalDecision(tool.name, rawDecision, parsedArgs);
        if (normalized.required) {
          const interruptId = InterruptId.make(`int_${randomUUID()}`);
          const normalizedArgs = structuredClone(parsedArgs) as Json;
          stageItem(
            sessionId,
            {
              id: interruptId,
              kind: "approval",
              toolCallId: callId,
              toolName: tool.name,
              summary: normalized.summary,
              ...(normalized.args === undefined ? {} : { args: normalized.args }),
              ...(normalized.ruleId === undefined ? {} : { ruleId: normalized.ruleId }),
              ...(normalized.ruleVersion === undefined ? {} : { ruleVersion: normalized.ruleVersion }),
              ...(normalized.requiredRole === undefined ? {} : { requiredRole: normalized.requiredRole }),
              rawArgs: structuredClone(rawArgs) as Json,
              normalizedArgs,
              argsHash: hashNormalizedArgs(normalizedArgs),
              createdAt: Date.now(),
            },
            callId,
          );
          return {
            output: [{ type: "text", text: `${PLACEHOLDER_PREFIX}${interruptId}] ${normalized.summary}` }],
            control: { terminate: true },
          };
        }
      }

      const apiWithInputHook: ToolExecutionApi = isResumedExecution
        ? api
        : Object.defineProperties(Object.create(Object.getPrototypeOf(api ?? {})), {
            ...Object.getOwnPropertyDescriptors(api ?? {}),
            [REQUEST_TOOL_INPUT]: {
              enumerable: false,
              value: async (reqOptions: { readonly prompt: string; readonly schema?: unknown }) => {
                if (sessionId === undefined) {
                  throw new Error(`tool "${tool.name}" called api.requestInput() outside an active session`);
                }
                const compiledSchema =
                  reqOptions.schema === undefined ? undefined : compileToolSchema(tool.name, reqOptions.schema);
                throw new ToolParkedSignal({
                  id: InterruptId.make(`int_${randomUUID()}`),
                  kind: "input",
                  toolCallId: callId,
                  toolName: tool.name,
                  summary: reqOptions.prompt.trim() || `Input requested by "${tool.name}"`,
                  ...(compiledSchema === undefined
                    ? {}
                    : { inputSchema: compiledSchema.jsonSchema as Record<string, Json> }),
                  rawArgs: structuredClone(rawArgs) as Json,
                  createdAt: Date.now(),
                });
              },
            },
          });

      try {
        return await tool.execute(rawArgs, apiWithInputHook, context);
      } catch (error) {
        if (error instanceof ToolParkedSignal) {
          if (isResumedExecution) throw error;
          if (sessionId !== undefined) stageItem(sessionId, error.item, callId);
          return {
            output: [{ type: "text", text: `${PLACEHOLDER_PREFIX}${error.item.id}] ${error.item.summary}` }],
            control: { terminate: true },
          };
        }
        throw error;
      }
    },
  };
}
