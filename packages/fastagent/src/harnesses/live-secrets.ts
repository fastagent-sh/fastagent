/**
 * Live secret state and serialized atomic `updateSecrets()` rotation controller for an opened instance.
 * Isolates dynamic secret resolution, sanitized subprocess environments, proxied `needs()` authored tools,
 * and atomic MCP + model provider commits away from `instance-lifecycle.ts` resource assembly.
 */
import { dirname } from "node:path";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import { AgentError, agentError } from "@fastagent-sh/client/agent-api";
import { processEnvironment } from "../child-env.ts";
import {
  type RedactedSecrets,
  type SecretValuesInput,
  describeSecrets,
  missingSecrets,
  redactValues,
  revealValues,
} from "../declared-secrets.ts";
import { type AgentDefinition, codeSecrets } from "../definition/definition.ts";
import { McpError } from "../mcp-api.ts";
import { type McpServer, type declareMcp, mcpSecrets, resolveMcpServers } from "../mcp/config.ts";
import { PromiseFailure, fromPromise } from "../promise-bridge.ts";
import { type BuiltDefinition, buildDefinition, buildDefinitionShape } from "./assembly.ts";
import type { ModelEnvironment } from "./models/environment.ts";
import type { PortableTool } from "./tool.ts";

interface LiveMcpUpdater {
  updateServers(nextServers: readonly McpServer[], opts?: { readonly onCommit?: () => void }): Promise<void>;
}

export interface LiveSecretsController {
  readonly mcpBaseEnv: Record<string, string>;
  readonly initialRevealedSecrets: Record<string, string>;
  readonly proxiedAuthoredTools: readonly PortableTool[];
  getRedactedSecrets(): RedactedSecrets;
  getRevealedSecrets(): Record<string, string>;
  getCode(): BuiltDefinition;
  getProcessEnv(): Record<string, string>;
  updateSecretsEffect(
    nextInput: SecretValuesInput,
    deps: {
      readonly isClosing: () => boolean;
      readonly mcp: LiveMcpUpdater;
      readonly models: Pick<ModelEnvironment, "updateProviders">;
    },
  ): Effect.Effect<void, PromiseFailure>;
}

export function createLiveSecretsController(params: {
  readonly definition: AgentDefinition;
  readonly mcpServers: ReturnType<typeof declareMcp>;
  readonly initialSecrets: SecretValuesInput;
  readonly baseEnv: Readonly<Record<string, string>>;
  readonly workdir: string;
  readonly inspectOnly: boolean;
}): LiveSecretsController {
  const { definition, mcpServers, baseEnv, workdir, inspectOnly } = params;
  const declaredCodeSecrets = codeSecrets(definition).map(({ name: secretName }) => secretName);
  const allDeclaredSecrets = [...codeSecrets(definition), ...mcpSecrets(mcpServers)];
  const workspaceParent = dirname(workdir);
  const mcpBaseEnv = processEnvironment({ base: baseEnv, secrets: {}, declared: [], workdir }, workspaceParent);

  const buildBashEnv = (secrets: RedactedSecrets): Record<string, string> =>
    processEnvironment({ base: baseEnv, secrets, declared: declaredCodeSecrets, workdir }, workspaceParent);

  let currentRedactedSecrets = redactValues(params.initialSecrets);
  let currentRevealedSecrets = revealValues(currentRedactedSecrets);
  let currentCode: BuiltDefinition = inspectOnly
    ? buildDefinitionShape(definition, currentRevealedSecrets)
    : buildDefinition(definition, currentRevealedSecrets);
  let currentProcessEnv = buildBashEnv(currentRedactedSecrets);

  const liveToolsByName = new Map<string, PortableTool>(currentCode.tools.map((tool) => [tool.name, tool]));
  const expectedToolNames = currentCode.tools.map((tool) => tool.name);
  const expectedProviderIds = currentCode.providers.map((p) => p.id);

  const proxiedAuthoredTools: readonly PortableTool[] = currentCode.tools.map(
    (initialTool): PortableTool => ({
      ...initialTool,
      validateArguments: async (rawArgs) => {
        const active = liveToolsByName.get(initialTool.name) ?? initialTool;
        return active.validateArguments !== undefined
          ? active.validateArguments(rawArgs)
          : { ok: true as const, value: rawArgs };
      },
      requiresApproval: (args) => {
        const policy = (liveToolsByName.get(initialTool.name) ?? initialTool).requiresApproval;
        return typeof policy === "function" ? policy(args) : (policy ?? false);
      },
      execute: (args, api, context) =>
        (liveToolsByName.get(initialTool.name) ?? initialTool).execute(args, api, context),
    }),
  );

  const secretUpdateGate = Semaphore.makeUnsafe(1);

  const updateSecretsEffect = Effect.fn("serving.updateSecrets")(
    (
      nextInput: SecretValuesInput,
      deps: {
        readonly isClosing: () => boolean;
        readonly mcp: LiveMcpUpdater;
        readonly models: Pick<ModelEnvironment, "updateProviders">;
      },
    ) =>
      Semaphore.withPermits(
        secretUpdateGate,
        1,
      )(
        Effect.gen(function* () {
          if (deps.isClosing()) {
            return yield* Effect.fail(new PromiseFailure(agentError("unavailable", "The agent is closed")));
          }
          if (typeof nextInput !== "object" || nextInput === null || Array.isArray(nextInput)) {
            return yield* Effect.fail(
              new PromiseFailure(
                agentError("invalid_request", "secrets must be an object mapping variable names to values"),
              ),
            );
          }
          const nextRedacted = redactValues(nextInput);
          const missing = missingSecrets(allDeclaredSecrets, nextRedacted);
          if (missing.length > 0) {
            return yield* Effect.fail(
              new PromiseFailure(
                agentError("invalid_request", `missing required secrets: ${describeSecrets(missing)}`, {
                  missing: missing.map((s) => s.name),
                }),
              ),
            );
          }
          const nextRevealed = revealValues(nextRedacted);
          const nextCode = yield* Effect.try({
            try: () =>
              inspectOnly ? buildDefinitionShape(definition, nextRevealed) : buildDefinition(definition, nextRevealed),
            catch: (cause) =>
              new PromiseFailure(
                cause instanceof AgentError
                  ? cause
                  : agentError("invalid_request", cause instanceof Error ? cause.message : String(cause)),
              ),
          });
          const nextToolNames = nextCode.tools.map((tool) => tool.name);
          if (
            nextToolNames.length !== expectedToolNames.length ||
            !nextToolNames.every((toolName, index) => toolName === expectedToolNames[index])
          ) {
            return yield* Effect.fail(
              new PromiseFailure(
                agentError(
                  "conflict",
                  `needs() tool names cannot change during secret rotation (expected [${expectedToolNames.join(", ")}], got [${nextToolNames.join(", ")}])`,
                ),
              ),
            );
          }
          const nextProviderIds = nextCode.providers.map((p) => p.id);
          if (
            nextProviderIds.length !== expectedProviderIds.length ||
            !nextProviderIds.every((id, index) => id === expectedProviderIds[index])
          ) {
            return yield* Effect.fail(
              new PromiseFailure(
                agentError(
                  "conflict",
                  `needs() provider ids cannot change during secret rotation (expected [${expectedProviderIds.join(", ")}], got [${nextProviderIds.join(", ")}])`,
                ),
              ),
            );
          }
          const nextMcpServers = yield* Effect.try({
            try: () => resolveMcpServers(mcpServers, nextRevealed, undefined, workdir, mcpBaseEnv),
            catch: (cause) =>
              new PromiseFailure(
                cause instanceof AgentError
                  ? cause
                  : agentError("invalid_request", cause instanceof Error ? cause.message : String(cause)),
              ),
          });
          if (deps.isClosing()) {
            return yield* Effect.fail(new PromiseFailure(agentError("unavailable", "The agent is closed")));
          }
          yield* fromPromise(() =>
            deps.mcp.updateServers(nextMcpServers, {
              onCommit: () => {
                if (deps.isClosing()) {
                  throw agentError("unavailable", "The agent is closed");
                }
                currentRedactedSecrets = nextRedacted;
                currentRevealedSecrets = nextRevealed;
                currentProcessEnv = buildBashEnv(nextRedacted);
                currentCode = nextCode;
                for (const tool of nextCode.tools) {
                  liveToolsByName.set(tool.name, tool);
                }
                deps.models.updateProviders(nextCode.providers);
              },
            }),
          ).pipe(
            Effect.mapError((failure) => {
              const cause = failure.cause;
              if (cause instanceof AgentError) return failure;
              if (cause instanceof McpError) {
                const code = cause.code === "configuration" ? "invalid_request" : "unavailable";
                const retryable = cause.code === "connection";
                return new PromiseFailure(
                  new AgentError({
                    code,
                    message: cause.message,
                    retryable,
                    details: {
                      mcp: {
                        code: cause.code,
                        ...(cause.server === undefined ? {} : { server: cause.server }),
                      },
                    },
                  }),
                );
              }
              return failure;
            }),
          );
        }),
      ),
  );

  return {
    mcpBaseEnv,
    initialRevealedSecrets: currentRevealedSecrets,
    proxiedAuthoredTools,
    getRedactedSecrets: () => currentRedactedSecrets,
    getRevealedSecrets: () => currentRevealedSecrets,
    getCode: () => currentCode,
    getProcessEnv: () => currentProcessEnv,
    updateSecretsEffect,
  };
}
