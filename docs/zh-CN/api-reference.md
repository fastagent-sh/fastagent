---
title: API 参考
description: "按角色选择安装的 FastAgent npm 包、公开 TypeScript 导出入口以及对应完整指南索引。"
status: current
---

# API 参考

FastAgent 发布 4 个版本号同步锁定、依赖树彼此独立的 npm 包，你可以按角色只安装所需部分。零运行时依赖的云端与沙盒适配器以隔离的子路径入口随 `@fastagent-sh/fastagent` 与 `@fastagent-sh/client` 分发。每个包均包含完整 TypeScript 类型声明（`dist/*.d.ts`）以支持编辑器内联文档提示。

## 编写、打包或嵌入 Agent

| 包名 / 子入口 | 何时安装 | 核心导出 |
| --- | --- | --- |
| **`create-fastagent`** | 单命令项目初始化脚手架（`npm create fastagent@latest`） | CLI 可执行文件（`create-fastagent`） |
| **`@fastagent-sh/fastagent`** | 编写 Agent、打包制品、运行 CLI 或在 Node/Bun 后端中嵌入 | `defineAgent`、`defineOpenAICompatibleProvider`、`defineTool`、`needs`、`sessionIdOf`、`openAgent`、`openPostgresDatabase`、`baseEnv`、`AgentError`、`LIMITS`、`hasEnded`、`McpError`、`SecretInput`、`SecretValuesInput`、`SandboxProvider`、`CodemodeOptions`、`CodemodeSetting`，以及全部核心 Agent API 类型（`Agent`、`LocalAgent`、`RemoteAgent`、`Session`、`Message`、`Entry`、`InvokeRequest` 等） |
| **`@fastagent-sh/fastagent/agentcore`** | 在 Amazon Bedrock AgentCore MicroVM 中运行编译后的 Agent 并对接 PostgreSQL（零 AWS SDK/CDK 依赖） | `serveAgentCore`、`agentCoreHandler`、`SESSION_HEADER`、`AgentCoreOptions`、`AgentCoreHandler` |
| **`@fastagent-sh/fastagent/sandboxes/e2b`** | 将 `read`/`write`/`edit`/`bash` 卸载至 E2B Firecracker MicroVM（`e2b` 为可选 `peerDependency`） | `createE2bSandboxProvider`、`E2bSandboxProviderOptions`、`E2bSandboxLike` |
| **`@fastagent-sh/fastagent/sandboxes/vercel`** | 将 `read`/`write`/`edit`/`bash` 卸载至 Vercel Sandbox Linux MicroVM（`@vercel/sandbox` 为可选 `peerDependency`） | `createVercelSandboxProvider`、`VercelSandboxProviderOptions`、`VercelSandboxLike` |
| **`@fastagent-sh/fastagent/sandboxes/modal`** | 将 `read`/`write`/`edit`/`bash` 卸载至 Modal Sandbox（`modal` 为可选 `peerDependency`） | `createModalSandboxProvider`、`ModalSandboxProviderOptions`、`ModalSandboxLike` |
| **`@fastagent-sh/fastagent/sandboxes/opensandbox`** | 将 `read`/`write`/`edit`/`bash` 卸载至 OpenSandbox 容器（`@alibaba-group/opensandbox` 为可选 `peerDependency`） | `createOpenSandboxProvider`、`OpenSandboxProviderOptions`、`OpenSandboxLike` |
| **`@fastagent-sh/fastagent/sandboxes/cloudflare`** | 直连或通过 Cloudflare Worker HTTP 网关将 `read`/`write`/`edit`/`bash` 卸载至 Cloudflare Sandbox 1.0 容器（`@cloudflare/sandbox` 为可选 `peerDependency`） | `createCloudflareSandboxProvider`、`cloudflareSandboxWorkerHandler`、`CloudflareSandboxProviderOptions`、`CloudflareSandboxGatewayOptions`、`CloudflareSandboxTarget` |
| **`@fastagent-sh/fastagent/sandboxes/sandboxplease`** | 将 `read`/`write`/`edit`/`bash` 卸载至 SandboxPlease 沙箱（`sandboxplease` 为可选 `peerDependency`） | `createSandboxPleaseSandboxProvider`、`SandboxPleaseSandboxProviderOptions`、`SandboxPleaseSandboxLike` |
| **`@fastagent-sh/harness-dsh`** | 选用可选的 DeepSeek Harness（`--harness dsh`；由 `@fastagent-sh/fastagent` 懒加载） | `openDshAgent`、`MemoryDshEventStore`、`openSqliteDshStore` |

## 调用或运维已部署的 Agent

| 包名 / 子入口 | 何时安装 | 核心导出 |
| --- | --- | --- |
| **`@fastagent-sh/client`** | 从 Node、Bun、Deno、浏览器或边缘函数调用任意 HTTP FastAgent（零 Node 依赖） | `connectAgent`、`ConnectOptions`、`AgentError`、`LIMITS`、`hasEnded` 及全部核心 Agent API 类型 |
| **`@fastagent-sh/client/auth`** | 通过 HTTP 驱动远端 OAuth / API Key 登录（零 Node 依赖） | `connectAuth`、`ConnectOptions`、`AuthApi`、`AuthFlowState`、`AuthProviderStatus`、`StartAuthLoginRequest`、`AuthLoginInput` |
| **`@fastagent-sh/client/ui-stream`** | 无状态 Vercel AI SDK `UIMessageStream` v1 投影，直连 `useChat()`（零 Node/React 依赖） | `uiMessageStreamHandler`、`createUIMessageStreamResponse`、`toUIMessageStream`、`UI_MESSAGE_STREAM_HEADER` |
| **`@fastagent-sh/client/ag-ui`** | 无状态 AG-UI 1.0 SSE 投影，对接 CopilotKit / AG-UI 客户端（零 Node 依赖） | `agUiHandler`、`createAgUiResponse`、`toAgUiEvents`、`AG_UI_PROTOCOL_VERSION` |
| **`@fastagent-sh/client/a2a`** | 无状态 AAIF A2A 1.0 Agent Card 与 JSON-RPC 2.0 投影（零 Node 依赖） | `a2aHandler`、`agentCardFromInfo`、`messageToA2aTask`、`A2A_PROTOCOL_VERSION` |
| **`@fastagent-sh/client/agentcore`** | 通过 AWS IAM SigV4 调用 AgentCore 实例与远端登录（零 Node/服务端依赖；`@aws-sdk/client-bedrock-agentcore` 为可选 peer） | `connectAgentCore`、`connectAgentCoreAuth`、`AgentCoreConnection` |

## 扩展 FastAgent（Harness 与协议作者）

| 入口路径 | 用途 | 核心导出 |
| --- | --- | --- |
| **`@fastagent-sh/fastagent/harness`** | 构建可插拔服务端运行时 Harness、沙箱与云适配器（`@fastagent-sh/harness-<name>/provider`） | `HarnessProvider`、`HarnessStorageOpenContext`、`HarnessAgentOpenContext`、`SandboxProvider`、`SandboxSession`、`SandboxOpenContext`、`SandboxError`、`createLocalSandboxProvider`、`localSandboxProvider`、`buildSandboxCodingTools`、`resolveEnabledCodingTools`、`BASH_STRUCTURED_OUTPUT_SCHEMA`、`SandboxCodingToolsContext`、`createRemotePathRouter`、`collectStageableFiles`、`formatPosixCommand`、`shellQuotePosix`、`resolveRemoteProtectedPaths`、`DEFAULT_WORKSPACE_STAGE_EXCLUDES`、`serveHandler`、`Handler`、`Unavailable`、`PortableTool`、`ToolInvocationApi`、`retainToolOutput`、`resolveConfinedPath`、`resolveReadablePath`、`resolvePosixConfinedPath`、`resolvePosixReadablePath`、`isPosixProtectedPath`、`createEventChannel`、`classifyPiAiError`、`toPiThinkingLevel`、`openExclusiveSqliteDatabase`、`openSharedPgHarnessStorage`、`createFencedPgWriter`、`migratePgSchema`、`acquirePgInstanceLease`、`InstanceHeld`、`isPgConflict` |
| **`@fastagent-sh/client/agent-api`** | 直接校验或组合 Agent API 的 Effect Schema | 全部 Agent API 类型、事件、认证流程的 Effect Schema、`AgentError`、`LIMITS`、`hasEnded`、`decodeRequest` |
| **`@fastagent-sh/client/http/contract`** | 直接对接 HTTP 契约与 OpenAPI Schema | `AgentHttpApi`、`API_PREFIX`、`statusOf`、`Refusal`、`Authorization`、`Malformed`、`SessionEventFrame`、`MessageStreamEventFrame` |
| **`@fastagent-sh/client/stream`** | 在 `Agent` 实现之上组合 `messages.stream` | `messageStream`、`StreamSource`、`leavableIterator` |
| **`@fastagent-sh/client/agentcore/contract`** | 编解码 Amazon Bedrock AgentCore 调用信封（`InvokeAgentRuntime` ↔ `POST /invocations`，零依赖） | `SESSION_ID_PATTERN`、`isEventStream`、`envelopeRequest`、`envelopeResponse`、`unwrapResponse`、`EnvelopedRequest`、`EnvelopedResponse` |

## 按任务查阅指南

| 任务 | 指南 |
| --- | --- |
| 调用会话、消息、`POST /v1/invoke`、流式输出、中断恢复或远程认证 | [Agent API](agent-api.md) |
| 配置 `$0` 算力人工审批 / 结构化输入与 `verifyApproval` 唤醒重检 | [人类在环治理（HITL）](human-in-the-loop.md) |
| 在本地 OS 内核沙箱或 5 大云微虚拟机中隔离工具执行 | [沙箱与执行隔离](sandboxes.md) |
| 对接 `useChat()`、`AG-UI 1.0` 或 `A2A 1.0` 客户端 | [前端与多智能体协议](protocols.md) |
| 打包为版本化 npm 制品并在 CI 中设置门禁 | [打包、分发与 CI/CD](packaging-and-ci.md) |
| 配置模型、`codemode`、`needs`、`layers`（`layer.json`）、PostgreSQL 与追踪 | [配置指南](configuration.md) |
| 使用 `openAgent`、`openPostgresDatabase` 与 `service.fetch` 嵌入应用 | [嵌入指南](embedding.md) |
| 管理远程端点、远程登录与客户端 SDK | [远端与客户端](remotes.md) |
| 部署无状态 PG 容器、Fly.io / Railway 或 AWS Bedrock AgentCore | [部署指南](deploy.md) |
| 理解系统架构与隔离边界 | [技术架构](architecture.md) |

FastAgent 处于 1.0 前阶段，[Agent API](agent-api.md) 是所有包共享的稳定契约中心。
