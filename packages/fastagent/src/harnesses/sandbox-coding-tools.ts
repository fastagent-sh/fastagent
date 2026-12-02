/**
 * Canonical `SandboxSession`-backed coding tools (`read`, `write`, `edit`, `bash`) shared across
 * `@fastagent-sh/harness-dsh`, third-party `HarnessProvider` adapters, and serving-layer `codemode`.
 */
import { CODING_TOOL_NAMES, type CodingToolName } from "./define.ts";
import { SandboxError, type SandboxSession } from "./sandbox.ts";
import type { PortableTool, ToolExecutionContext, ToolInvocationApi, ToolResult } from "./tool.ts";

const CODING_TOOL_SET: ReadonlySet<string> = new Set(CODING_TOOL_NAMES);
const MAX_READ_BYTES = 1024 * 1024;
const MAX_BASH_OUTPUT_BYTES = 256 * 1024;

export const BASH_STRUCTURED_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    output: { type: "string" },
    exitCode: { type: "integer" },
    truncated: { type: "boolean" },
  },
  required: ["output", "exitCode", "truncated"],
} as const;

export interface SandboxCodingToolsContext {
  readonly session: SandboxSession;
  readonly env?: Readonly<Record<string, string>> | (() => Readonly<Record<string, string>>);
}

export function resolveEnabledCodingTools(
  config: boolean | readonly CodingToolName[] | undefined,
): readonly CodingToolName[] {
  if (config === undefined || config === false) return [];
  if (config === true) return CODING_TOOL_NAMES;
  if (!Array.isArray(config)) {
    throw new Error("codingTools must be a boolean or an array of tool names");
  }
  const unknown = config.find((name) => !CODING_TOOL_SET.has(name));
  if (unknown !== undefined) {
    throw new Error(`Unknown coding tool "${String(unknown)}"; expected one of: ${CODING_TOOL_NAMES.join(", ")}`);
  }
  return [...new Set(config)];
}

function asObjectRecord(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : {};
}

function makeReadTool(session: SandboxSession): PortableTool {
  return {
    name: "read",
    description: "Read a UTF-8 text file inside the workspace.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path relative to the workspace root." },
        offset: { type: "integer", minimum: 1, description: "1-indexed starting line number." },
        limit: { type: "integer", minimum: 1, description: "Maximum number of lines to return." },
      },
      required: ["path"],
    },
    execute: async (rawArgs: unknown, _api: ToolInvocationApi, execCtx: ToolExecutionContext): Promise<ToolResult> => {
      const args = asObjectRecord(rawArgs);
      if (typeof args.path !== "string" || args.path.trim() === "") {
        return { isError: true, output: [{ type: "text", text: 'read requires a non-empty string "path"' }] };
      }
      try {
        const stat = await session.stat(args.path, execCtx.abortSignal);
        if (stat === undefined) {
          return {
            isError: true,
            output: [{ type: "text", text: `ENOENT: no such file or directory, open '${args.path}'` }],
          };
        }
        if (stat.kind === "directory") {
          return { isError: true, output: [{ type: "text", text: `Cannot read directory: ${args.path}` }] };
        }
        if (stat.size > MAX_READ_BYTES) {
          return {
            isError: true,
            output: [{ type: "text", text: `File exceeds ${MAX_READ_BYTES} byte read limit: ${args.path}` }],
          };
        }
        const bytes = await session.readBytes(args.path, {
          ...(execCtx.abortSignal === undefined ? {} : { signal: execCtx.abortSignal }),
        });
        const lines = new TextDecoder("utf-8").decode(bytes).split(/\r?\n/);
        const start = typeof args.offset === "number" && args.offset > 1 ? Math.floor(args.offset) - 1 : 0;
        const end = typeof args.limit === "number" && args.limit > 0 ? start + Math.floor(args.limit) : lines.length;
        return { output: [{ type: "text", text: lines.slice(start, end).join("\n") }] };
      } catch (error) {
        return {
          isError: true,
          output: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
        };
      }
    },
  };
}

function makeWriteTool(session: SandboxSession): PortableTool {
  return {
    name: "write",
    description: "Create or overwrite a UTF-8 text file inside the workspace.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path relative to the workspace root." },
        content: { type: "string", description: "Full file contents to write." },
      },
      required: ["path", "content"],
    },
    execute: async (rawArgs: unknown, _api: ToolInvocationApi, execCtx: ToolExecutionContext): Promise<ToolResult> => {
      if (session.mode === "read-only") {
        return {
          isError: true,
          output: [{ type: "text", text: "Write denied: sandbox is in read-only mode" }],
        };
      }
      const args = asObjectRecord(rawArgs);
      if (typeof args.path !== "string" || typeof args.content !== "string") {
        return { isError: true, output: [{ type: "text", text: 'write requires string "path" and "content"' }] };
      }
      try {
        await session.writeBytes(args.path, args.content, execCtx.abortSignal);
        return { output: [{ type: "text", text: `Wrote ${args.path}` }] };
      } catch (error) {
        return {
          isError: true,
          output: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
        };
      }
    },
  };
}

function makeEditTool(session: SandboxSession): PortableTool {
  return {
    name: "edit",
    description: "Replace an exact unique substring in a file inside the workspace.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path relative to the workspace root." },
        oldText: { type: "string", description: "Exact unique text to replace." },
        newText: { type: "string", description: "Replacement text." },
      },
      required: ["path", "oldText", "newText"],
    },
    execute: async (rawArgs: unknown, _api: ToolInvocationApi, execCtx: ToolExecutionContext): Promise<ToolResult> => {
      if (session.mode === "read-only") {
        return {
          isError: true,
          output: [{ type: "text", text: "Edit denied: sandbox is in read-only mode" }],
        };
      }
      const args = asObjectRecord(rawArgs);
      if (typeof args.path !== "string" || typeof args.oldText !== "string" || typeof args.newText !== "string") {
        return {
          isError: true,
          output: [{ type: "text", text: 'edit requires string "path", "oldText", and "newText"' }],
        };
      }
      try {
        await session.resolvePath(args.path, "write");
        const bytes = await session.readBytes(args.path, {
          ...(execCtx.abortSignal === undefined ? {} : { signal: execCtx.abortSignal }),
        });
        const current = new TextDecoder("utf-8").decode(bytes);
        const first = current.indexOf(args.oldText);
        if (first === -1) {
          return { isError: true, output: [{ type: "text", text: `oldText not found in ${args.path}` }] };
        }
        if (current.indexOf(args.oldText, first + 1) !== -1) {
          return {
            isError: true,
            output: [{ type: "text", text: `oldText matched multiple locations in ${args.path}` }],
          };
        }
        const updated = current.slice(0, first) + args.newText + current.slice(first + args.oldText.length);
        await session.writeBytes(args.path, updated, execCtx.abortSignal);
        return { output: [{ type: "text", text: `Edited ${args.path}` }] };
      } catch (error) {
        const rawMsg = error instanceof Error ? error.message : String(error);
        const normalized = rawMsg.startsWith("Write denied:")
          ? `Edit denied:${rawMsg.slice("Write denied:".length)}`
          : rawMsg;
        return {
          isError: true,
          output: [{ type: "text", text: normalized }],
        };
      }
    },
  };
}

function makeBashTool(ctx: SandboxCodingToolsContext): PortableTool {
  return {
    name: "bash",
    description: "Execute a shell command confined to the workspace sandbox.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to execute." },
        timeoutMs: { type: "integer", minimum: 100, description: "Timeout in milliseconds (default: 30000)." },
      },
      required: ["command"],
    },
    execute: async (rawArgs: unknown, api: ToolInvocationApi, execCtx: ToolExecutionContext): Promise<ToolResult> => {
      const args = asObjectRecord(rawArgs);
      if (typeof args.command !== "string" || args.command.trim().length === 0) {
        return { isError: true, output: [{ type: "text", text: "Command must be a non-empty string" }] };
      }
      const timeoutMs = args.timeoutMs ?? 30_000;
      if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        return { isError: true, output: [{ type: "text", text: `Invalid timeoutMs: ${String(args.timeoutMs)}` }] };
      }
      if (execCtx.abortSignal?.aborted) {
        return { isError: true, output: [{ type: "text", text: "Command aborted" }] };
      }

      const resolvedEnv = typeof ctx.env === "function" ? ctx.env() : ctx.env;
      let combined = "";
      let totalBytes = 0;
      let truncated = false;

      try {
        const result = await ctx.session.exec({
          command: args.command,
          cwd: ctx.session.workdir,
          ...(resolvedEnv === undefined ? {} : { env: resolvedEnv }),
          timeoutMs,
          ...(execCtx.abortSignal === undefined ? {} : { signal: execCtx.abortSignal }),
          onOutput: ({ text }) => {
            const chunkBytes = Buffer.byteLength(text, "utf8");
            if (totalBytes < MAX_BASH_OUTPUT_BYTES) {
              const remaining = MAX_BASH_OUTPUT_BYTES - totalBytes;
              const slice =
                chunkBytes <= remaining ? text : Buffer.from(text, "utf8").subarray(0, remaining).toString("utf8");
              combined += slice;
              api.output(slice);
            } else {
              truncated = true;
            }
            totalBytes += chunkBytes;
            if (totalBytes > MAX_BASH_OUTPUT_BYTES) truncated = true;
          },
        });

        const suffix = truncated ? `\n[output truncated at ${MAX_BASH_OUTPUT_BYTES} bytes]` : "";
        const structured = { output: `${combined}${suffix}`, exitCode: result.exitCode, truncated };
        if (result.exitCode === 0) {
          return {
            output: [{ type: "text", text: `${combined}${suffix}` }],
            details: structured,
          };
        }
        return {
          isError: true,
          output: [
            {
              type: "text",
              text:
                combined.length > 0
                  ? `${combined}${suffix}\n[exit code ${result.exitCode}]`
                  : `Command exited with code ${result.exitCode}`,
            },
          ],
          details: structured,
        };
      } catch (error) {
        const suffix = truncated ? `\n[output truncated at ${MAX_BASH_OUTPUT_BYTES} bytes]` : "";
        if (error instanceof SandboxError && error.code === "timeout") {
          return {
            isError: true,
            output: [{ type: "text", text: `${combined}${suffix}\nCommand timed out after ${timeoutMs}ms`.trim() }],
          };
        }
        if (error instanceof SandboxError && error.code === "aborted") {
          return {
            isError: true,
            output: [{ type: "text", text: `${combined}${suffix}\nCommand aborted`.trim() }],
          };
        }
        const msg = error instanceof Error ? error.message : String(error);
        return {
          isError: true,
          output: [{ type: "text", text: combined.length > 0 ? `${combined}${suffix}\n${msg}` : msg }],
        };
      }
    },
  };
}

export function buildSandboxCodingTools(
  enabled: readonly CodingToolName[],
  ctx: SandboxCodingToolsContext,
): PortableTool[] {
  return enabled.map((name) => {
    switch (name) {
      case "read":
        return makeReadTool(ctx.session);
      case "write":
        return makeWriteTool(ctx.session);
      case "edit":
        return makeEditTool(ctx.session);
      default:
        return makeBashTool(ctx);
    }
  });
}
