import { AgentError } from "@fastagent-sh/client/agent-api";
import { SandboxError } from "../harnesses/sandbox.ts";
import { McpError } from "../mcp-api.ts";
import { findAgentDir, resolveAgentDir } from "../paths.ts";

/** Format an `AgentError` refusal as a plain operator-facing `Error` (`<code>: <message>`). */
export function formatAgentRefusal(error: unknown): unknown {
  return error instanceof AgentError ? new Error(`${error.code}: ${error.message}`) : error;
}

/** stderr renders color: a color TTY, with Node's `hasColors()` carrying the NO_COLOR/TERM=dumb veto. */
function stderrHasColors(): boolean {
  return process.stderr.isTTY === true && (process.stderr.hasColors?.() ?? false);
}

/** The ONE error prefix every error message carries — bold red when stderr renders color, plain otherwise. */
export function errorPrefix(colors: boolean = stderrHasColors()): string {
  return colors ? "\x1b[1;31mError:\x1b[0m" : "Error:";
}

/**
 * User-fixable startup problems (missing model / bad config / broken definition / MCP or sandbox setup refusal) are
 * formatted as a single-line error. Anything else (a TypeError, a non-Error throw) is a bug: keep the stack.
 */
export function failStartup(error: unknown): never {
  if (error instanceof AgentError) {
    console.error(`${errorPrefix()} ${error.code}: ${error.message}`);
  } else if (
    error instanceof Error &&
    (error.constructor === Error || error instanceof McpError || error instanceof SandboxError)
  ) {
    console.error(`${errorPrefix()} ${error.message}`);
  } else {
    console.error(errorPrefix(), error);
  }
  process.exit(1);
}

/** THE addressing entry point for commands: the agent directory `dir` names, or exit 1 with the one-line refusal. */
export function agentDirOrExit(dir: string): string {
  try {
    return resolveAgentDir(dir);
  } catch (error) {
    failStartup(error);
  }
}

/** {@link findAgentDir} for a command that also works without an agent: undefined when there is none, exit 1 inside one. */
export function optionalAgentDirOrExit(dir: string): string | undefined {
  try {
    return findAgentDir(dir);
  } catch (error) {
    failStartup(error);
  }
}

/**
 * A usage error the parser could not catch (a bad value shape, an invalid flag/argument combination discovered in a
 * command body): print the message and exit 2.
 */
export function failUsage(message: string): never {
  console.error(`${errorPrefix()} ${message}`);
  process.exit(2);
}
