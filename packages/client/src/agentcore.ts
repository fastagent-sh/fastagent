/**
 * Zero-Node-dependency Amazon Bedrock AgentCore clients (`@fastagent-sh/client/agentcore`): wraps
 * `InvokeAgentRuntime` into a custom `fetch` transport passed directly to `connectAgent()` / `connectAuth()`.
 */
import type { AuthApi, RemoteAgent } from "./agent-api.ts";
import { connectAuth } from "./auth.ts";
import { connectAgent } from "./index.ts";
import { type AgentCoreConnection, agentCoreTransport } from "./agentcore/transport.ts";

/** @public */
export type { AgentCoreConnection } from "./agentcore/transport.ts";

/**
 * Connect to the FastAgent instance for `sessionId` on the Amazon Bedrock AgentCore runtime `runtimeArn`.
 * @public
 */
export function connectAgentCore(connection: AgentCoreConnection): RemoteAgent {
  const { url, fetch } = agentCoreTransport(connection);
  return connectAgent(url, { fetch });
}

/**
 * Connect to the remote provider Auth API (`/v1/auth/*`) of `sessionId` on the Amazon Bedrock AgentCore runtime.
 * @public
 */
export function connectAgentCoreAuth(connection: AgentCoreConnection): AuthApi {
  const { url, fetch } = agentCoreTransport(connection);
  return connectAuth(url, { fetch });
}
