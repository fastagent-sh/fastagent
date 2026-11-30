/**
 * Stateless AAIF A2A 1.0 protocol projection (`@fastagent-sh/client/a2a`).
 * Zero Node.js dependencies; works identically with `openAgent()` and `connectAgent()`.
 */
/** @public */
export {
  A2A_PROTOCOL_VERSION,
  a2aHandler,
  agentCardFromInfo,
  formatA2aTaskId,
  messageToA2aTask,
  parseA2aTaskId,
  type A2aAgentCard,
  type A2aAgentInterface,
  type A2aAgentSkill,
  type A2aArtifact,
  type A2aHandlerOptions,
  type A2aMessage,
  type A2aPart,
  type A2aTask,
  type A2aTaskState,
  type A2aTaskStatus,
  type AgentCardOptions,
} from "./protocols/a2a.ts";
