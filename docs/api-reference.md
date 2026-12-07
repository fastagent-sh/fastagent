---
title: API Reference
description: "Which FastAgent npm package to install for your role, its public TypeScript entry points, and where to read the full guides."
status: current
---

# API Reference

FastAgent publishes four version-locked npm packages with isolated dependency trees so you install only what your role needs. Zero-runtime-dependency cloud and sandbox adapters ship as isolated subpath exports on `@fastagent-sh/fastagent` and `@fastagent-sh/client`. Every package ships full TypeScript declarations (`dist/*.d.ts`) for inline editor documentation.

## Building or embedding an agent

| Package / entry | When to install | Key exports |
| --- | --- | --- |
| **`create-fastagent`** | One-command project scaffolding (`npm create fastagent@latest`) | CLI binary (`create-fastagent`) |
| **`@fastagent-sh/fastagent`** | Writing an agent, packaging it, running the CLI, or embedding in Node/Bun | `defineAgent`, `defineOpenAICompatibleProvider`, `defineTool`, `needs`, `sessionIdOf`, `openAgent`, `openPostgresDatabase`, `baseEnv`, `AgentError`, `LIMITS`, `hasEnded`, `McpError`, `SecretInput`, `SecretValuesInput`, `SandboxProvider`, `CodemodeOptions`, `CodemodeSetting`, plus all core Agent API types (`Agent`, `LocalAgent`, `RemoteAgent`, `Session`, `Message`, `Entry`, `InvokeRequest`, …) |
| **`@fastagent-sh/fastagent/agentcore`** | Serving a compiled agent inside Amazon Bedrock AgentCore MicroVMs backed by PostgreSQL (zero AWS SDK/CDK deps) | `serveAgentCore`, `agentCoreHandler`, `SESSION_HEADER`, `AgentCoreOptions`, `AgentCoreHandler` |
| **`@fastagent-sh/fastagent/sandboxes/e2b`** | Offloading `read`/`write`/`edit`/`bash` to E2B Firecracker MicroVMs (`e2b` optional peer dependency) | `createE2bSandboxProvider`, `E2bSandboxProviderOptions`, `E2bSandboxLike` |
| **`@fastagent-sh/fastagent/sandboxes/vercel`** | Offloading `read`/`write`/`edit`/`bash` to Vercel Sandbox Linux MicroVMs (`@vercel/sandbox` optional peer dependency) | `createVercelSandboxProvider`, `VercelSandboxProviderOptions`, `VercelSandboxLike` |
| **`@fastagent-sh/fastagent/sandboxes/modal`** | Offloading `read`/`write`/`edit`/`bash` to Modal Sandboxes (`modal` optional peer dependency) | `createModalSandboxProvider`, `ModalSandboxProviderOptions`, `ModalSandboxLike` |
| **`@fastagent-sh/fastagent/sandboxes/opensandbox`** | Offloading `read`/`write`/`edit`/`bash` to OpenSandbox containers (`@alibaba-group/opensandbox` optional peer dependency) | `createOpenSandboxProvider`, `OpenSandboxProviderOptions`, `OpenSandboxLike` |
| **`@fastagent-sh/fastagent/sandboxes/cloudflare`** | Offloading `read`/`write`/`edit`/`bash` to Cloudflare Sandbox 1.0 containers directly or via a Cloudflare Worker HTTP gateway (`@cloudflare/sandbox` optional peer dependency) | `createCloudflareSandboxProvider`, `cloudflareSandboxWorkerHandler`, `CloudflareSandboxProviderOptions`, `CloudflareSandboxGatewayOptions`, `CloudflareSandboxTarget` |
| **`@fastagent-sh/fastagent/sandboxes/sandboxplease`** | Offloading `read`/`write`/`edit`/`bash` to SandboxPlease sandboxes (`sandboxplease` optional peer dependency) | `createSandboxPleaseSandboxProvider`, `SandboxPleaseSandboxProviderOptions`, `SandboxPleaseSandboxLike` |
| **`@fastagent-sh/harness-dsh`** | Running on the alternative DeepSeek Harness (`--harness dsh`; loaded lazily by `@fastagent-sh/fastagent`) | `openDshAgent`, `MemoryDshEventStore`, `openSqliteDshStore` |

## Calling or operating a deployed agent

| Package / entry | When to install | Key exports |
| --- | --- | --- |
| **`@fastagent-sh/client`** | Calling any HTTP FastAgent from Node, Bun, Deno, browsers, or edge workers (zero Node deps) | `connectAgent`, `ConnectOptions`, `AgentError`, `LIMITS`, `hasEnded`, and all core Agent API types |
| **`@fastagent-sh/client/auth`** | Remote OAuth / API-key provider login over HTTP (zero Node deps) | `connectAuth`, `ConnectOptions`, `AuthApi`, `AuthFlowState`, `AuthProviderStatus`, `StartAuthLoginRequest`, `AuthLoginInput` |
| **`@fastagent-sh/client/ui-stream`** | Stateless Vercel AI SDK `UIMessageStream` v1 projection for `useChat()` (zero Node/React deps) | `uiMessageStreamHandler`, `createUIMessageStreamResponse`, `toUIMessageStream`, `UI_MESSAGE_STREAM_HEADER` |
| **`@fastagent-sh/client/ag-ui`** | Stateless AG-UI 1.0 SSE projection for CopilotKit / AG-UI clients (zero Node deps) | `agUiHandler`, `createAgUiResponse`, `toAgUiEvents`, `AG_UI_PROTOCOL_VERSION` |
| **`@fastagent-sh/client/a2a`** | Stateless AAIF A2A 1.0 Agent Card & JSON-RPC 2.0 projection (zero Node deps) | `a2aHandler`, `agentCardFromInfo`, `messageToA2aTask`, `A2A_PROTOCOL_VERSION` |
| **`@fastagent-sh/client/agentcore`** | Calling an AWS AgentCore-deployed FastAgent over IAM SigV4 (zero Node/server deps; `@aws-sdk/client-bedrock-agentcore` optional peer) | `connectAgentCore`, `connectAgentCoreAuth`, `AgentCoreConnection` |

## Extending FastAgent (harness & protocol authors)

| Entry point | Purpose | Key exports |
| --- | --- | --- |
| **`@fastagent-sh/fastagent/harness`** | Building pluggable server-grade runtime harness, sandbox & cloud adapters (`@fastagent-sh/harness-<name>/provider`) | `HarnessProvider`, `HarnessStorageOpenContext`, `HarnessAgentOpenContext`, `SandboxProvider`, `SandboxSession`, `SandboxOpenContext`, `SandboxError`, `createLocalSandboxProvider`, `localSandboxProvider`, `buildSandboxCodingTools`, `resolveEnabledCodingTools`, `BASH_STRUCTURED_OUTPUT_SCHEMA`, `SandboxCodingToolsContext`, `createRemotePathRouter`, `collectStageableFiles`, `formatPosixCommand`, `shellQuotePosix`, `resolveRemoteProtectedPaths`, `DEFAULT_WORKSPACE_STAGE_EXCLUDES`, `serveHandler`, `Handler`, `Unavailable`, `PortableTool`, `ToolInvocationApi`, `retainToolOutput`, `resolveConfinedPath`, `resolveReadablePath`, `resolvePosixConfinedPath`, `resolvePosixReadablePath`, `isPosixProtectedPath`, `createEventChannel`, `classifyPiAiError`, `toPiThinkingLevel`, `openExclusiveSqliteDatabase`, `openSharedPgHarnessStorage`, `createFencedPgWriter`, `migratePgSchema`, `acquirePgInstanceLease`, `InstanceHeld`, `isPgConflict` |
| **`@fastagent-sh/client/agent-api`** | Validating or composing Agent API Effect Schemas directly | Effect Schemas for every Agent API type, event, auth flow, `AgentError`, `LIMITS`, `hasEnded`, `decodeRequest` |
| **`@fastagent-sh/client/http/contract`** | Integrating directly with the HTTP contract & OpenAPI schema | `AgentHttpApi`, `API_PREFIX`, `statusOf`, `Refusal`, `Authorization`, `Malformed`, `SessionEventFrame`, `MessageStreamEventFrame` |
| **`@fastagent-sh/client/stream`** | Composing `messages.stream` over an `Agent` implementation | `messageStream`, `StreamSource`, `leavableIterator` |
| **`@fastagent-sh/client/agentcore/contract`** | Encoding/unwrapping Amazon Bedrock AgentCore invocation envelopes (`InvokeAgentRuntime` ↔ `POST /invocations`, zero deps) | `SESSION_ID_PATTERN`, `isEventStream`, `envelopeRequest`, `envelopeResponse`, `unwrapResponse`, `EnvelopedRequest`, `EnvelopedResponse` |

## Guides by task

| Task | Guide |
| --- | --- |
| Call sessions, messages, `POST /v1/invoke`, streaming, interrupts, or remote auth | [Agent API](agent-api.md) |
| Pause at `$0` compute for human approvals / input & enforce `verifyApproval` | [Human-in-the-loop governance](human-in-the-loop.md) |
| Isolate `read`/`write`/`edit`/`bash` in OS sandboxes or cloud MicroVMs | [Sandboxes & isolation](sandboxes.md) |
| Connect `useChat()`, `AG-UI 1.0`, or `A2A 1.0` clients | [Frontend & multi-agent protocols](protocols.md) |
| Package as a versioned npm artifact & gate releases in CI | [Packaging, Distribution & CI/CD](packaging-and-ci.md) |
| Configure models, `codemode`, `needs`, `layers` (`layer.json`), PostgreSQL, and traces | [Configuration](configuration.md) |
| Embed `openAgent`, `openPostgresDatabase`, and `service.fetch` | [Embedding](embedding.md) |
| Manage saved remotes, remote login, and client SDKs | [Remotes & clients](remotes.md) |
| Deploy stateless PG containers, Fly.io / Railway, or AWS Bedrock AgentCore | [Deploy](deploy.md) |
| Understand system architecture and isolation boundaries | [Technical architecture](architecture.md) |

FastAgent is pre-1.0. The [Agent API](agent-api.md) is the stable contract at the center of all packages.
