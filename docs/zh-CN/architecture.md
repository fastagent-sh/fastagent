---
title: 技术架构
description: "系统分层、单一 Agent API 契约、可插拔服务端 Harness（pi-durable 与 dsh）、SandboxProvider 隔离、HITL 与 codemode 运行平面、单写一致性及包边界。"
status: current
---

# 技术架构

[← 文档总览](README.md) · [English](../architecture.md) · **简体中文** · [日本語](../ja/architecture.md)

FastAgent 围绕生产级 AI Agent 的六项核心工程需求进行分层设计：

1. **全拓扑单一契约**，切换模型、沙箱、Harness 或托管环境时调用方零改动。
2. **崩溃可恢复与单写一致性**，跨越重启、断网与 Scale-to-Zero 休眠。
3. **一等公民级 HITL（人类在环）治理**（`requiresApproval`、`api.requestInput`、`$0` 空闲暂停、`verifyApproval` 唤醒重检）。
4. **低延迟多工具批处理**（`codemode` 单轮并发查询与过滤，严格禁止绕过 HITL 门禁）。
5. **纵深密钥与沙箱隔离**，覆盖本地 OS 沙箱、云端沙箱或自定义 `SandboxProvider` 适配器。
6. **严密的零膨胀包边界**，前端与边缘函数绝不引入 Node、云厂商或 Harness 依赖。

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ 调用方与协议适配器 (@fastagent-sh/client — 零 Node 依赖)                     │
│  CLI · openAgent · connectAgent · connectAgentCore · ui-stream · ag-ui · a2a │
└──────────────────────────────────────┬───────────────────────────────────────┘
                                       │  单一契约: Agent API (/v1)
┌──────────────────────────────────────▼───────────────────────────────────────┐
│ 统一共享服务层 (@fastagent-sh/fastagent)                                     │
│  构建与 Layers · needs() 与 updateSecrets() · 持久化认证 · MCP 客户端        │
│  HITL 协调器 (verifyApproval) · codemode · 隐私安全 OpenTelemetry 追踪       │
│  可插拔 SandboxProvider (off | 本地 OS | 云端沙箱 | 自定义适配器)            │
└────────────────────┬────────────────────────────────────┬────────────────────┘
                     │ (按需懒加载)                        │ (可选按需懒加载)
┌────────────────────▼───────────────────┐ ┌──────────────▼────────────────────┐
│ Harness: pi-durable (默认)             │ │ Harness: @fastagent-sh/harness-dsh│
│  持久化循环 · 单写一致性状态           │ │  @deepseek-ai/dsh · 单写持久化    │
│  内置 SQLite / PostgreSQL              │ │  内置 SQLite / PostgreSQL         │
└────────────────────────────────────────┘ └───────────────────────────────────┘
```

## 1. 单一 Schema 驱动契约：Agent API

进程内 `openAgent()`、HTTP/SSE、AWS AgentCore SigV4、CLI 以及 `ui-stream` / `ag-ui` / `a2a` 协议适配器全部基于 `@fastagent-sh/client` 中的同一套 Schema 契约（含 `GET /v1/openapi.json`），并通过静态边界检查阻断任何 Harness 或云 SDK 泄漏到客户端包。

## 2. 统一共享服务层与可插拔 Harness

所有平台能力集中在共享服务层实现一次，Harness 仅负责推理循环与会话事件存储：

| 平台能力 | 共享服务层 | Harness 专属 |
| --- | --- | --- |
| 提示词、AAIF `skills/`、`prompts/`、`fastagent.config.ts`、运行时 `layers`、`fastagent build` | ✓ | — |
| `defineTool`、`needs()`、`updateSecrets()` 在线热轮换、`.mcp.json` 与 MCP 客户端 | ✓ | — |
| 持久化 [HITL 中断](human-in-the-loop.md)（`requiresApproval`、`requestInput`、`verifyApproval`、原生 `toolResult` 唤醒） | ✓ | — |
| [`codemode`](configuration.md#codemode-工具聚合)（沙箱内单轮并发查询与过滤，跨重启与分支一致的 `store`/`load`） | ✓ | — |
| 可插拔 [`SandboxProvider`](sandboxes.md)（本地 OS、云端适配器或自定义实现） | ✓ | — |
| 模型提供商（OpenAI、Anthropic、Gemini、DeepSeek、本地 OpenAI 兼容网关）、`/v1/auth/*`（`AES-256-GCM`）、OpenTelemetry 追踪 | ✓ | — |
| 推理循环与独立会话事件存储 | — | `pi-durable` 或 `dsh` |

两个内置 Harness 均完整通过同一套 Agent API 一致性验证套件。

## 3. 单写一致性与崩溃恢复

每条已受理消息与 HITL 中断在向调用方确认前均已持久化，确保跨崩溃、重启与 Scale-to-Zero 休眠状态一致。当前内置两种存储后端：
- **本地 SQLite（`<root>/.state/`）：** 零配置嵌入式存储，使用独占单写锁与 WAL。
- **共享 PostgreSQL（`FASTAGENT_DATABASE_URL` / `openPostgresDatabase`）：** 按显式实例 `name` 分区，活跃写进程持有带限期单写租约（在共享连接池上批量续期），滚动发布时在空闲状态主动平滑移交，并在租约失效瞬间阻断旧进程的工作区 `flush` 与侧表持久化写入（`interrupts`、`conversations`、`codemode`）。

## 4. 四重纵深安全边界

1. **构建制品与运行环境彻底分离：** `dist/` 与容器镜像绝不包含 `~/.pi/agent`、`.env*`、`.fastagent/` 或 `.state/`（`fastagent deploy check`）。
2. **显式密钥与子进程环境清洗：** 子进程与远程沙箱绝不继承宿主机原始 `process.env`；云端 `SandboxProvider` 在 `openAgent({ secrets })` 未显式提供密钥时直接拒绝启动（`SandboxError("unavailable")`），绝不回退读取宿主机全局凭据。
3. **`codemode` 读写与会话权限硬隔离：** 沙箱化的 `codemode` 脚本（当前基于无宿主 I/O 的 QuickJS-WASM）强制拦截 `requiresApproval`、`api.requestInput()`、递归 `codemode` 与 `session.tools` 白名单外调用。
4. **隐私安全的可观测性：** OpenTelemetry 追踪仅导出耗时、Token、费用与 `traceparent` 链路，绝不记录提示词、回答、工具参数或脚本源码。

## 5. 四个锁版本 npm 包

| 包名 | 职责与子路径 | 运行时基线 |
| --- | --- | --- |
| `create-fastagent` | `npm create fastagent@latest` 脚手架 | Node ≥ 22.22 或 Bun ≥ 1.4.4 |
| `@fastagent-sh/fastagent` | 运行时、`openAgent`、`defineTool`、`openPostgresDatabase`、CLI、`./harness`、`./agentcore`、`./sandboxes/{e2b,vercel,modal,opensandbox,cloudflare}` | Node ≥ 22.22（推荐 24/26 LTS）或 Bun ≥ 1.4.4 |
| `@fastagent-sh/client` | 零 Node 依赖客户端（`connectAgent`、`./auth`、`./ui-stream`、`./ag-ui`、`./a2a`、`./agentcore`） | Node 22+、浏览器、边缘运行时、Deno、Bun（ES2024） |
| `@fastagent-sh/harness-dsh` | 可选 DeepSeek Harness（`--harness dsh`）服务端适配器 | Node ≥ 22.22（推荐 24/26 LTS）或 Bun ≥ 1.4.4 |

## 下一步

- 深入所有层级共享的唯一契约：[Agent API](agent-api.md)
- 对比本地 OS 与云端沙箱隔离方案：[沙箱隔离](sandboxes.md)
- 本地复现冷启动、500 租户密度与成本模型：[基准测试与成本模型](benchmarks.md)
