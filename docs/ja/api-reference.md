---
title: API リファレンス
description: "役割に応じてどの FastAgent npm パッケージをインストールすべきか、公開 TypeScript エントリーポイント、関連ガイドの一覧。"
status: current
---

# API リファレンス

[← ドキュメント](README.md) · [English](../api-reference.md) · [简体中文](../zh-CN/api-reference.md) · **日本語**

FastAgent は依存ツリーを分離した 4 つのバージョン同期 npm パッケージを公開しており、役割に必要なものだけをインストールできます。ランタイム依存ゼロのクラウド・サンドボックスアダプターは `@fastagent-sh/fastagent` と `@fastagent-sh/client` の独立サブパスエクスポートとして提供されます。全パッケージに完全な TypeScript 型定義（`dist/*.d.ts`）が同梱されています。

## エージェントを構築・組み込みする場合

| パッケージ / エントリー | インストールする場面 | 主なエクスポート |
| --- | --- | --- |
| **`create-fastagent`** | 1 コマンドのプロジェクトスキャフォールド（`npm create fastagent@latest`） | CLI バイナリ（`create-fastagent`） |
| **`@fastagent-sh/fastagent`** | エージェントの作成、パッケージ化、CLI 実行、Node / Bun への組み込み | `defineAgent`, `defineOpenAICompatibleProvider`, `defineTool`, `needs`, `sessionIdOf`, `openAgent`, `openPostgresDatabase`, `baseEnv`, `AgentError`, `LIMITS`, `hasEnded`, `McpError`, `SecretInput`, `SecretValuesInput`, `SandboxProvider`, `CodemodeOptions`, `CodemodeSetting` およびコア Agent API 型一式（`Agent`, `LocalAgent`, `RemoteAgent`, `Session`, `Message`, `Entry`, `InvokeRequest`, …） |
| **`@fastagent-sh/fastagent/agentcore`** | PostgreSQL バックエンドの Amazon Bedrock AgentCore MicroVM 上でコンパイル済みエージェントをサーブ（AWS SDK/CDK 依存ゼロ） | `serveAgentCore`, `agentCoreHandler`, `SESSION_HEADER`, `AgentCoreOptions`, `AgentCoreHandler` |
| **`@fastagent-sh/fastagent/sandboxes/e2b`** | `read`/`write`/`edit`/`bash` を E2B Firecracker MicroVM へ委譲（`e2b` は任意ピア依存） | `createE2bSandboxProvider`, `E2bSandboxProviderOptions`, `E2bSandboxLike` |
| **`@fastagent-sh/fastagent/sandboxes/vercel`** | `read`/`write`/`edit`/`bash` を Vercel Sandbox Linux MicroVM へ委譲（`@vercel/sandbox` は任意ピア依存） | `createVercelSandboxProvider`, `VercelSandboxProviderOptions`, `VercelSandboxLike` |
| **`@fastagent-sh/fastagent/sandboxes/modal`** | `read`/`write`/`edit`/`bash` を Modal Sandboxes へ委譲（`modal` は任意ピア依存） | `createModalSandboxProvider`, `ModalSandboxProviderOptions`, `ModalSandboxLike` |
| **`@fastagent-sh/fastagent/sandboxes/opensandbox`** | `read`/`write`/`edit`/`bash` を OpenSandbox コンテナへ委譲（`@alibaba-group/opensandbox` は任意ピア依存） | `createOpenSandboxProvider`, `OpenSandboxProviderOptions`, `OpenSandboxLike` |
| **`@fastagent-sh/fastagent/sandboxes/cloudflare`** | `read`/`write`/`edit`/`bash` を Cloudflare Sandbox 1.0 コンテナへ直接または Cloudflare Worker HTTP ゲートウェイ経由で委譲（`@cloudflare/sandbox` は任意ピア依存） | `createCloudflareSandboxProvider`, `cloudflareSandboxWorkerHandler`, `CloudflareSandboxProviderOptions`, `CloudflareSandboxGatewayOptions`, `CloudflareSandboxTarget` |
| **`@fastagent-sh/harness-dsh`** | 代替の DeepSeek Harness（`--harness dsh`。`@fastagent-sh/fastagent` から遅延ロード）で実行 | `openDshAgent`, `MemoryDshEventStore`, `openSqliteDshStore` |

## デプロイ済みエージェントを呼び出し・運用する場合

| パッケージ / エントリー | インストールする場面 | 主なエクスポート |
| --- | --- | --- |
| **`@fastagent-sh/client`** | Node、Bun、Deno、ブラウザ、Edge Worker から任意の HTTP FastAgent を呼び出す（Node 依存ゼロ） | `connectAgent`, `ConnectOptions`, `AgentError`, `LIMITS`, `hasEnded` およびコア Agent API 型一式 |
| **`@fastagent-sh/client/auth`** | HTTP 経由でのリモート OAuth / API キープロバイダーログイン（Node 依存ゼロ） | `connectAuth`, `ConnectOptions`, `AuthApi`, `AuthFlowState`, `AuthProviderStatus`, `StartAuthLoginRequest`, `AuthLoginInput` |
| **`@fastagent-sh/client/ui-stream`** | `useChat()` 向けステートレス Vercel AI SDK `UIMessageStream` v1 アダプター（Node / React 依存ゼロ） | `uiMessageStreamHandler`, `createUIMessageStreamResponse`, `toUIMessageStream`, `UI_MESSAGE_STREAM_HEADER` |
| **`@fastagent-sh/client/ag-ui`** | CopilotKit / AG-UI クライアント向けステートレス AG-UI 1.0 SSE アダプター（Node 依存ゼロ） | `agUiHandler`, `createAgUiResponse`, `toAgUiEvents`, `AG_UI_PROTOCOL_VERSION` |
| **`@fastagent-sh/client/a2a`** | ステートレス AAIF A2A 1.0 Agent Card & JSON-RPC 2.0 アダプター（Node 依存ゼロ） | `a2aHandler`, `agentCardFromInfo`, `messageToA2aTask`, `A2A_PROTOCOL_VERSION` |
| **`@fastagent-sh/client/agentcore`** | AWS AgentCore にデプロイされた FastAgent を IAM SigV4 で呼び出す（Node / サーバー依存ゼロ。`@aws-sdk/client-bedrock-agentcore` は任意ピア依存） | `connectAgentCore`, `connectAgentCoreAuth`, `AgentCoreConnection` |

## FastAgent を拡張する場合（ハーネス・プロトコル開発者向け）

| エントリーポイント | 用途 | 主なエクスポート |
| --- | --- | --- |
| **`@fastagent-sh/fastagent/harness`** | 差し替え可能なサーバーグレードランタイムハーネス、サンドボックス、クラウドアダプターの開発（`@fastagent-sh/harness-<name>/provider`） | `HarnessProvider`, `HarnessStorageOpenContext`, `HarnessAgentOpenContext`, `SandboxProvider`, `SandboxSession`, `SandboxOpenContext`, `SandboxError`, `createLocalSandboxProvider`, `localSandboxProvider`, `buildSandboxCodingTools`, `resolveEnabledCodingTools`, `BASH_STRUCTURED_OUTPUT_SCHEMA`, `SandboxCodingToolsContext`, `createRemotePathRouter`, `collectStageableFiles`, `formatPosixCommand`, `shellQuotePosix`, `resolveRemoteProtectedPaths`, `DEFAULT_WORKSPACE_STAGE_EXCLUDES`, `serveHandler`, `Handler`, `Unavailable`, `PortableTool`, `ToolInvocationApi`, `retainToolOutput`, `resolveConfinedPath`, `resolveReadablePath`, `resolvePosixConfinedPath`, `resolvePosixReadablePath`, `isPosixProtectedPath`, `createEventChannel`, `classifyPiAiError`, `toPiThinkingLevel`, `openExclusiveSqliteDatabase`, `openSharedPgHarnessStorage`, `createFencedPgWriter`, `migratePgSchema`, `acquirePgInstanceLease`, `InstanceHeld`, `isPgConflict` |
| **`@fastagent-sh/client/agent-api`** | Agent API の Effect Schema を直接バリデーション・合成する | 全 Agent API 型、イベント、認証フロー、`AgentError`、`LIMITS`、`hasEnded`、`decodeRequest` の Effect Schema |
| **`@fastagent-sh/client/http/contract`** | HTTP 契約と OpenAPI スキーマへ直接統合する | `AgentHttpApi`, `API_PREFIX`, `statusOf`, `Refusal`, `Authorization`, `Malformed`, `SessionEventFrame`, `MessageStreamEventFrame` |
| **`@fastagent-sh/client/stream`** | `Agent` 実装上に `messages.stream` を合成する | `messageStream`, `StreamSource`, `leavableIterator` |
| **`@fastagent-sh/client/agentcore/contract`** | Amazon Bedrock AgentCore 呼び出しエンベロープ（`InvokeAgentRuntime` ↔ `POST /invocations`）のエンコード・展開（依存ゼロ） | `SESSION_ID_PATTERN`, `isEventStream`, `envelopeRequest`, `envelopeResponse`, `unwrapResponse`, `EnvelopedRequest`, `EnvelopedResponse` |

## タスク別ガイド

| タスク | ガイド |
| --- | --- |
| セッション、メッセージ、`POST /v1/invoke`、ストリーミング、割り込み、リモート認証を呼び出す | [Agent API](agent-api.md) |
| 待機 `$0` で HITL 承認・入力待ちに一時停止し、`verifyApproval` を強制する | [HITL ガバナンス](human-in-the-loop.md) |
| `read`/`write`/`edit`/`bash` を OS / クラウド / カスタム `SandboxProvider` 内に隔離する | [サンドボックスと分離](sandboxes.md) |
| `useChat()`、`AG-UI 1.0`、`A2A 1.0` クライアントと接続する | [フロントエンド・マルチエージェントプロトコル](protocols.md) |
| バージョン付き npm 成果物をビルドし、CI でリリースゲートを組む | [パッケージング・配布・CI/CD](packaging-and-ci.md) |
| モデル、`codemode`、`needs`、`layers`（`layer.json`）、共有 DB、OpenTelemetry トレースを設定する | [設定ガイド](configuration.md) |
| `openAgent`、`openPostgresDatabase`、`service.fetch` を組み込む | [組み込みガイド](embedding.md) |
| 保存済みリモート、リモートログイン、クライアント SDK を運用する | [リモートとクライアント](remotes.md) |
| ステートレスコンテナ、Fly.io / Railway、AWS Bedrock AgentCore へデプロイする | [デプロイガイド](deploy.md) |
| システムアーキテクチャと分離境界を理解する | [技術アーキテクチャ](architecture.md) |

FastAgent は pre-1.0 です。全パッケージの中心となる安定契約は [Agent API](agent-api.md) です。
