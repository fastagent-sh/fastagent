---
title: 文档总览
description: "FastAgent 中文文档：快速上手、工具与 Codemode、模型、会话与存储、HITL 治理、沙箱与密钥隔离、MCP、嵌入部署、可观测性与错误码参考。"
status: current
---

# 文档总览

[← FastAgent](../../README.zh-CN.md) · [English](../README.md) · **简体中文** · [日本語](../ja/README.md)

FastAgent 让你用 TypeScript 为后端应用与云服务交付持久化、生产级的 AI Agent。开箱内置 HITL（人类在环）、隔离沙箱、Agent Skills 与 MCP 及断点续传流。支持嵌入自有应用、通过 HTTP 私有化服务任意技术栈，或在任意云端按需缩容至零。

## 快速开始

| 目标 | 指南 |
| --- | --- |
| 了解 FastAgent 解决的生产痛点、分层设计与部署选型 | [产品概览](overview.md) |
| 5 分钟完成脚手架创建、HITL 门禁体验与生产构建 | [快速上手](quickstart.md) |
| 提供给 Coding Agent（Claude Code、Codex、Cursor、Pi）的端到端构建手册 | [Agent 开发指南](ai-start.md) |
| 浏览完整生产示例（`saas-copilot`、`github-repo-agent`、`x-growth-agent`） | [示例项目](../../examples/README.md) |

## 核心概念

| 目标 | 指南 |
| --- | --- |
| 用纯文件编写 `SYSTEM.md`、`AGENTS.md`、渐进式 AAIF `skills/` 与 `/slash` 提示词模板 | [提示词、规则与 Agent Skills](prompts-and-skills.md) |
| 编写类型安全的 `defineTool()` 工具，并按需开启 QuickJS-WASM `codemode` 单轮批处理 | [工具与单轮工具批处理（Codemode）](tools.md) |
| 配置 OpenAI、Anthropic、Gemini、DeepSeek、OpenRouter、本地 Ollama、vLLM 与自定义网关 | [模型与提供商](models.md) |
| 接入本地 `stdio` 与远程 Streamable HTTP MCP 工具服务器 | [MCP 服务器](mcp.md) |
| 基于 SQLite WAL 或共享 PostgreSQL 连接池持久化会话、分叉历史与上下文压缩 | [会话、记忆与持久化存储](sessions-and-storage.md) |
| 暂停敏感工具等待人工审批或结构化输入，空闲期自动缩容至 `$0` 并在恢复前复核权限 | [HITL（人类在环）治理](human-in-the-loop.md) |

## 安全与隔离

| 目标 | 指南 |
| --- | --- |
| 通过统一 `SandboxProvider` 切换本地 OS 沙箱或云端微虚拟机，彻底隔离文件与 Shell 工具 | [沙箱与执行隔离](sandboxes.md) |
| 用 `needs()` 隔离密钥、通过 `updateSecrets()` 在线无重启轮换，并按租户叠加 `layers` | [密钥与运行时上下文层](secrets.md) |

## 接入与服务化

| 目标 | 指南 |
| --- | --- |
| 查阅会话、消息、`POST /v1/invoke`、流式重连、中断恢复与 HTTP 路由契约 | [Agent API](agent-api.md) |
| 在 Next.js、Hono、Express 或 Fastify 中以进程内方式嵌入 FastAgent（`openAgent()`），共享鉴权与数据库连接池 | [嵌入指南](embedding.md) |
| 对接 `@ai-sdk/react` `useChat()`、`AG-UI 1.0`（支持 HITL 恢复）与 `A2A 1.0` 多智能体网络 | [前端与多智能体协议](protocols.md) |

## 部署与运维

| 目标 | 指南 |
| --- | --- |
| 打包为标准 npm 包（`dist/`）、编写工具单测与配置 CI/CD 门禁 | [打包、分发与 CI/CD](packaging-and-ci.md) |
| 部署无状态容器、Fly.io / Railway / Docker 缩容服务或 AWS Bedrock AgentCore 隔离环境 | [部署指南](deploy.md) |
| 复现唤醒延迟、500 租户 PostgreSQL 密度、并发唤醒风暴与 Brain vs. Hands 成本模型 | [基准测试与成本模型](benchmarks.md) |
| 导出隐私安全的 OpenTelemetry 链路追踪、W3C `traceparent`、结构化日志与用量统计 | [可观测性与 OpenTelemetry](observability.md) |
| 管理远端端点、远程运维与远程模型登录 | [远端与客户端](remotes.md) |

## 参考手册

| 目标 | 指南 |
| --- | --- |
| 理解可独立替换的分层设计、可插拔运行时、单写一致性与安全边界 | [技术架构](architecture.md) |
| 查阅 `fastagent.config.ts` 全字段与环境变量配置参考 | [配置指南](configuration.md) |
| 查询所有 `fastagent` CLI 命令、参数与退出码 | [CLI 参考](cli.md) |
| 查阅全部 4 个 npm 包与 20 个 TypeScript 子入口 | [API 参考](api-reference.md) |
| 完整查阅 `AgentError` 错误码、HTTP 状态码、可重试标记与恢复策略 | [错误码参考](errors.md) |
| 排查环境初始化、沙箱、HITL 暂停、远端认证与容器部署问题 | [故障排查](troubleshooting.md) |
