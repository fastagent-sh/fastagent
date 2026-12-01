/**
 * Built-in sandboxed coding tools (`read`, `write`, `edit`, `bash`) for `@fastagent-sh/harness-dsh`.
 * Operates strictly over FastAgent's `SandboxSession` contract so local OS sandboxing, L1 test doubles,
 * and remote `SandboxProvider` microVMs/containers behave identically.
 */
import { SandboxError, type PortableTool, type SandboxSession } from "@fastagent-sh/fastagent/harness";
import type { DshCodingToolName, FastAgentToolApi } from "./types.ts";

const ALL_CODING_TOOLS: readonly DshCodingToolName[] = ["read", "write", "edit", "bash"];
const CODING_TOOL_SET: ReadonlySet<string> = new Set(ALL_CODING_TOOLS);
const MAX_READ_BYTES = 1024 * 1024;
const MAX_BASH_OUTPUT_BYTES = 256 * 1024;

export function resolveEnabledCodingTools(
  config: boolean | readonly DshCodingToolName[] | undefined,
): readonly DshCodingToolName[] {
  if (config === undefined || config === false) return [];
  if (config === true) return ALL_CODING_TOOLS;
  if (!Array.isArray(config)) {
    throw new Error("codingTools must be a boolean or an array of tool names");
  }
  const seen = new Set<DshCodingToolName>();
  const out: DshCodingToolName[] = [];
  for (const name of config) {
    if (!CODING_TOOL_SET.has(name)) {
      throw new Error(`Unknown coding tool "${String(name)}"; expected one of: ${ALL_CODING_TOOLS.join(", ")}`);
    }
    if (!seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

export interface CodingToolsContext {
  readonly session: SandboxSession;
  /** Sanitized environment variables for `bash` commands. */
  readonly env?: Readonly<Record<string, string>> | (() => Readonly<Record<string, string>>);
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
    execute: (async (
      args: { path: string; offset?: number; limit?: number },
      _api: FastAgentToolApi,
      execCtx: { abortSignal?: AbortSignal },
    ) => {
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
        const content = new TextDecoder("utf-8").decode(bytes);
        const lines = content.split(/\r?\n/);
        const start = args.offset !== undefined && args.offset > 1 ? args.offset - 1 : 0;
        const end = args.limit !== undefined && args.limit > 0 ? start + args.limit : lines.length;
        return { output: [{ type: "text", text: lines.slice(start, end).join("\n") }] };
      } catch (error) {
        return {
          isError: true,
          output: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
        };
      }
    }) as PortableTool["execute"],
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
    execute: (async (
      args: { path: string; content: string },
      _api: FastAgentToolApi,
      execCtx: { abortSignal?: AbortSignal },
    ) => {
      if (session.mode === "read-only") {
        return {
          isError: true,
          output: [{ type: "text", text: "Write denied: sandbox is in read-only mode" }],
        };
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
    }) as PortableTool["execute"],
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
    execute: (async (
      args: { path: string; oldText: string; newText: string },
      _api: FastAgentToolApi,
      execCtx: { abortSignal?: AbortSignal },
    ) => {
      if (session.mode === "read-only") {
        return {
          isError: true,
          output: [{ type: "text", text: "Edit denied: sandbox is in read-only mode" }],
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
    }) as PortableTool["execute"],
  };
}

function makeBashTool(ctx: CodingToolsContext): PortableTool {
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
    execute: (async (
      args: { command: string; timeoutMs?: number },
      api: FastAgentToolApi,
      execCtx: { abortSignal?: AbortSignal },
    ) => {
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
              api.output?.(slice);
            } else {
              truncated = true;
            }
            totalBytes += chunkBytes;
            if (totalBytes > MAX_BASH_OUTPUT_BYTES) truncated = true;
          },
        });

        const suffix = truncated ? `\n[output truncated at ${MAX_BASH_OUTPUT_BYTES} bytes]` : "";
        if (result.exitCode === 0) {
          return { output: [{ type: "text", text: `${combined}${suffix}` }] };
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
    }) as PortableTool["execute"],
  };
}

export function buildCodingTools(enabled: readonly DshCodingToolName[], ctx: CodingToolsContext): PortableTool[] {
  const tools: PortableTool[] = [];
  for (const name of enabled) {
    if (name === "read") tools.push(makeReadTool(ctx.session));
    else if (name === "write") tools.push(makeWriteTool(ctx.session));
    else if (name === "edit") tools.push(makeEditTool(ctx.session));
    else if (name === "bash") tools.push(makeBashTool(ctx));
  }
  return tools;
}
