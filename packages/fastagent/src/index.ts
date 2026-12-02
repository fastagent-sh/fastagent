/**
 * The package's one entry: the Agent API, opening an agent directory and serving it, and what an author writes.
 */
export type {
  ActiveTool,
  Agent,
  AgentErrorData,
  AgentInfo,
  ApprovalPolicyRef,
  CompactOptions,
  ContentPart,
  ContextUsage,
  ConversationId,
  CreateSessionOptions,
  EntriesOptions,
  Entry,
  ErrorCode,
  IdempotencyKey,
  InterruptId,
  InterruptKind,
  InterruptOutcome,
  InterruptResolution,
  InvokeApi,
  InvokeRequest,
  Json,
  LayerInfo,
  ListOptions,
  Message,
  MessageId,
  MessageKey,
  MessageStatus,
  MessageStreamEvent,
  Metadata,
  ModelRef,
  Page,
  PendingInterrupt,
  QueuedMessage,
  RemoteAgent,
  ResolveInterruptRequest,
  SendRequest,
  Session,
  SessionChanges,
  SessionEvent,
  SessionId,
  SessionSettings,
  SessionStatus,
  ThinkingLevel,
  Tokens,
  Usage,
  WaitOptions,
} from "@fastagent-sh/client/agent-api";
export { AgentError, LIMITS, hasEnded, isAwaitingAction } from "@fastagent-sh/client/agent-api";

export {
  openAgent,
  type LocalAgent,
  type OpenAgentOptions,
  type ServeAgentOptions,
  type WorkspaceContext,
  type WorkspaceHooks,
} from "./harnesses/local-agent.ts";
export type { ServeProtocolsOptions, Service } from "./service.ts";
export {
  openPostgresDatabase,
  type PostgresDatabase,
  type PostgresPoolOptions,
  type SharedPostgresDatabase,
} from "./postgres.ts";
export { McpError, type McpErrorCode } from "./mcp-api.ts";
export { baseEnv } from "./child-env.ts";

export {
  defineAgent,
  defineOpenAICompatibleProvider,
  type ActiveSandboxMode,
  type AgentConfig,
  type CodemodeOptions,
  type CodemodeSetting,
  type CodingToolName,
  type CodingToolsConfig,
  type HarnessName,
  type OpenAICompatibleModelSpec,
  type OpenAICompatibleProvider,
  type OpenAICompatibleProviderOptions,
  type ProviderEntry,
  type SandboxConfigObject,
  type SandboxMode,
  type SandboxProviderName,
  type SandboxSetting,
  type SandboxSpec,
} from "./harnesses/define.ts";
export {
  defineTool,
  sessionIdOf,
  type InferToolArgs,
  type PortableTool,
  type StandardJSONSchemaV1,
  type ToolApprovalDecision,
  type ToolApprovalPolicy,
  type ToolDefinition,
  type ToolDetails,
  type ToolExecutionApi,
  type ToolExecutionContext,
  type ToolInputRequestOptions,
  type ToolInvocationApi,
  type ToolOutputLimits,
  type ToolOutputPart,
  type ToolParameters,
  type ToolResult,
} from "./harnesses/tool.ts";
export { needs, type Needs, type SecretSpec, type SecretValues } from "./needs.ts";
export type { SecretInput, SecretValuesInput } from "./declared-secrets.ts";
export type { AgentDefinition } from "./definition/definition.ts";
export type { SandboxProvider } from "./harnesses/sandbox.ts";
export type {
  ContextLayer,
  ContextLayerDefaults,
  ContextLayerSkill,
  ContextLayersInput,
} from "./harnesses/layers.ts";
export type {
  ApprovalVerificationContext,
  ApprovalVerificationResult,
  VerifyApprovalHook,
} from "./interrupts/index.ts";
