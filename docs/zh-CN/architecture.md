---
title: 技术架构
description: "系统分层、单一 Agent API 契约、双服务端 Harness（pi-durable 与 dsh）、共享 SandboxProvider、HITL 与 codemode 运行平面、单写租约栅栏及包边界。"
status: current
---

# 技术架构

FastAgent 围绕生产级 AI Agent 的六项核心工程挑战进行分层设计：

1. **全拓扑单一契约**，切换模型、沙箱、Harness 或云平台时调用方零改动。
2. **崩溃可恢复与单写防脑裂**，跨越重启、断网与 Scale-to-Zero 休眠。
3. **一等公民级人工治理**（`requiresApproval`、`api.requestInput`、`$0` 算力休眠、`verifyApproval` 唤醒重检）。
4. **低延迟多工具聚合裁剪**（QuickJS-WASM `codemode` 并发扇出，严禁绕过 HITL 门禁）。
5. **纵深密钥与沙箱隔离**，覆盖本地 OS 内核与 5 大云端微虚拟机。
6. **严密的零膨胀包边界**，前端与边缘函数绝不引入 Node、云厂商或 Harness 依赖。

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ 调用方与无状态协议投影 (@fastagent-sh/client — 零 Node 依赖)                  │
│  CLI · openAgent · connectAgent · connectAgentCore · ui-stream · ag-ui · a2a │
└──────────────────────────────────────┬───────────────────────────────────────┘
                                       │  单一契约: Agent API (/v1)
┌──────────────────────────────────────▼───────────────────────────────────────┐
│ 统一共享服务层 (@fastagent-sh/fastagent)                                      │
│  构建与 Layers · needs() 与 updateSecrets() · 持久化认证 · MCP 客户端         │
│  HITL 协调器 (verifyApproval) · QuickJS-WASM codemode · OTLP 零内容追踪       │
│  正交 SandboxProvider (off | 本地 Seatbelt/bwrap/Landlock | 5 大云端微虚拟机) │
└────────────────────┬────────────────────────────────────┬────────────────────┘
                     │ (按需懒加载)                        │ (可选按需懒加载)
┌────────────────────▼───────────────────┐ ┌──────────────▼────────────────────┐
│ Harness: pi-durable (默认)             │ │ Harness: @fastagent-sh/harness-dsh│
│  持久化循环 · SQLite (EXCLUSIVE)       │ │  @deepseek-ai/dsh · SQLite        │
│  PostgreSQL (共享连接池带栅栏租约)     │ │  PostgreSQL (共享连接池带栅栏租约)│
└────────────────────────────────────────┘ └───────────────────────────────────┘
```

## 1. 单一 Schema 驱动契约：Agent API

进程内 `openAgent()`、HTTP/SSE、AWS AgentCore SigV4、CLI 以及 `ui-stream` / `ag-ui` / `a2a` 投影全部派生自 `@fastagent-sh/client` 中的同一套 Effect Schema（含 `GET /v1/openapi.json`），并通过 `test/guards/package-boundary.test.ts` 机械阻断任何 Harness 或云 SDK 泄漏。

## 2. 统一共享服务层与双服务端 Harness

所有平台能力集中在共享服务层实现一次，Harness 仅负责推理循环与会话事件日志存储：

| 平台能力 | 共享服务层 | Harness 专属 |
| --- | --- | --- |
| 提示词、AAIF `skills/`、`prompts/`、`fastagent.config.ts`、运行时 `layers`、`fastagent build` | ✓ | — |
| `defineTool`、`needs()`、`updateSecrets()` 在线热轮换、`.mcp.json` 与 MCP 客户端 | ✓ | — |
| 持久化 [HITL 中断](human-in-the-loop.md)（`requiresApproval`、`requestInput`、`verifyApproval`、原生 `toolResult` 唤醒重写） | ✓ | — |
| QuickJS-WASM [`codemode`](configuration.md#codemode-工具聚合)（Okapi BM25 + `$ref` 检索、跨重启与历史点分支一致的 `store`/`load`） | ✓ | — |
| 正交 [`SandboxProvider`](sandboxes.md)（本地 OS + E2B、Vercel、Modal、OpenSandbox、Cloudflare） | ✓ | — |
| 模型提供商、`defineOpenAICompatibleProvider`、`/v1/auth/*`（`AES-256-GCM`）、OTLP 追踪 | ✓ | — |
| 推理循环与会话事件表（`durable_*` vs `dsh_*`） | — | `pi-durable` 或 `dsh` |

两个 Harness 均 100% 通过 `test/harnesses/agent-api-conformance.ts`。

## 3. 单写租约栅栏与崩溃恢复

- **本地 SQLite（`<root>/.state/`）：** 懒加载 `node:sqlite`，采用 `EXCLUSIVE` 独占锁与 WAL。
- **共享 PostgreSQL（`FASTAGENT_DATABASE_URL` / `openPostgresDatabase`）：** 按显式实例 `name` 分区，活跃写进程持有带限期的栅栏租约（单查询合并多达 500 个实例续租），滚动发布时空闲让渡，租约丢失瞬间（`leaseFenceBroken`）阻断一切僵尸工作区 `flush` 与侧表持久化写入（`interrupts`、`conversations`、`codemode`）。

## 4. 四重纵深安全边界

1. **构建制品与运行环境彻底分离：** `dist/` 与容器镜像绝不包含 `~/.pi/agent`、`.env*`、`.fastagent/` 或 `.state/`（`fastagent deploy check`）。
2. **清洗子进程与云沙箱环境：** 子进程与远程沙箱绝不继承宿主机原始 `process.env`；云端 `SandboxProvider` 在 `openAgent({ secrets })` 未显式提供控制面密钥时直接 fail-closed 拒绝启动。
3. **`codemode` 读写与会话权限硬隔离：** QuickJS-WASM 冻结内建原型且无宿主 I/O，强制拦截 `requiresApproval`、`api.requestInput()`、递归 `codemode` 与 `session.tools` 白名单外调用（由变异测试持续守卫）。
4. **零内容可观测性：** OTLP 追踪仅导出耗时、Token、费用与 `traceparent` 链路，绝不记录提示词、回答、工具参数或脚本源码。

## 5. 四个锁版本 npm 包

| 包名 | 职责与子路径 | 运行时基线 |
| --- | --- | --- |
| `create-fastagent` | `npm create fastagent@latest` 脚手架 | Node ≥ 22.22 或 Bun ≥ 1.4.4 |
| `@fastagent-sh/fastagent` | 运行时、`openAgent`、`defineTool`、`openPostgresDatabase`、CLI、`./harness`、`./agentcore`、`./sandboxes/{e2b,vercel,modal,opensandbox,cloudflare}` | Node ≥ 22.22（推荐 24/26 LTS）或 Bun ≥ 1.4.4 |
| `@fastagent-sh/client` | 零 Node 依赖客户端（`connectAgent`、`./auth`、`./ui-stream`、`./ag-ui`、`./a2a`、`./agentcore`） | Node 22+、浏览器、边缘运行时、Deno、Bun（ES2024） |
| `@fastagent-sh/harness-dsh` | 可选 DeepSeek Harness（`--harness dsh`）服务端适配器 | Node ≥ 22.22（推荐 24/26 LTS）或 Bun ≥ 1.4.4 |
