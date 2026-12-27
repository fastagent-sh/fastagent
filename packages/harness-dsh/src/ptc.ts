import type { Context } from "@deepseek-ai/cordis";
import FileSystem from "@deepseek-ai/dsh-fs-local";
import NodeRuntime from "@deepseek-ai/dsh-ptc-runtime-node";
import Sandbox from "@deepseek-ai/dsh-sandbox-local";
import SandboxPolicy from "@deepseek-ai/dsh-sandbox-policy";
import Subprocess from "@deepseek-ai/dsh-subprocess-local";
import { PtcToolRegistry } from "@deepseek-ai/dsh-tool-registry-ptc";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import WorkingDirectory from "@deepseek-ai/dsh-working-directory";
import { agentError } from "@fastagent-sh/client/agent-api";

// DSH RC uses a retained REPL for agent-owned calls. Ownerless runs keep the per-call process boundary.
class OneShotRuntime extends NodeRuntime {
  override get retainsState() {
    return false;
  }
  override get executionInstructions() {
    return "Use erasable TypeScript in strict mode, with top-level await but no top-level return. Use inspect(value) for output. Each call starts fresh. No Node APIs or imports. Await all tool calls.";
  }
  override resolve({ stateOwner: _owner, ...request }: Parameters<NodeRuntime["resolve"]>[0]) {
    return super.resolve(request);
  }
}

export async function installPtc(ctx: Context, workdir: string, bindings: readonly ToolDefinition[]) {
  await ctx.plugin(FileSystem);
  await ctx.plugin(Subprocess);
  await ctx.plugin(Sandbox, {});
  await ctx.plugin(SandboxPolicy, { mode: "read-only", workspaceRoot: workdir });
  await ctx.plugin(WorkingDirectory, {});
  await ctx.plugin(OneShotRuntime, { disableNodeApi: true });
  if (!ctx.get("workingDirectory") || !ctx.get("ptcRuntime"))
    throw agentError("unavailable", "DSH program execution is not ready.");
  const program = new PtcToolRegistry(ctx, {
    name: "batch",
    description: `Run TypeScript to batch these tools: ${bindings.map((t) => `tools.${t.name}`).join(", ")}. Use inspect(value) for output.`,
  });
  for (const binding of bindings) program.register(binding);
  ctx.tools.include(program);
}
