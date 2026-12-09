---
title: 文档总览
description: "FastAgent 中文文档：产品概览、快速上手、Coding Agent 开发指南、HITL（人类在环）治理、沙箱隔离、配置、MCP、前端与多智能体协议、嵌入、部署与 API 参考。"
status: current
---

# 文档总览

[English](../README.md) · **简体中文**

FastAgent 让你用 TypeScript 为后端应用与云服务交付持久化、生产级的 AI Agent。开箱内置 HITL（人类在环）、隔离沙箱、Agent Skills 与 MCP 及断点续传流。支持嵌入自有应用、通过 HTTP 私有化服务任意技术栈，或在任意云端按需缩容至零。

## 从这里开始

| 目标 | 指南 |
| --- | --- |
| 了解 FastAgent 解决的生产痛点、分层设计与部署选型 | [产品概览](overview.md) |
| 5 分钟完成脚手架创建、HITL 门禁体验与生产构建 | [快速上手](quickstart.md) |
| 提供给 Coding Agent（Claude Code、Codex、Cursor、Pi）的端到端构建手册 | [Agent 开发指南](ai-start.md) |
| 浏览完整生产示例（`saas-copilot`、`pr-review-agent`、`incident-triage-agent`、`deep-research-agent`） | [示例项目](../../examples/README.md) |

## 构建与配置

| 目标 | 指南 |
| --- | --- |
| 配置模型（OpenAI、Anthropic、Gemini、DeepSeek、本地网关）、`codemode`、`needs()` 密钥、上下文 `layers`、持久化存储与 OpenTelemetry 追踪 | [配置指南](configuration.md) |
| 暂停敏感工具等待 HITL 审批或结构化输入，空闲与等待期自动缩容至 `$0`，并在唤醒前复核权限（`verifyApproval`） | [HITL（人类在环）治理](human-in-the-loop.md) |
| 通过统一 `SandboxProvider` 切换本地 OS 沙箱、主流云端沙箱或自定义适配器，密钥留在运行时绝不进入沙箱 | [沙箱与执行隔离](sandboxes.md) |
| 接入本地 `stdio` 与远程 Streamable HTTP MCP 工具服务器 | [MCP 服务器](mcp.md) |
| 打包为标准 npm 包（`dist/`）、编写工具单测与配置 CI/CD 门禁 | [打包、分发与 CI/CD](packaging-and-ci.md) |

## 接入与部署

| 目标 | 指南 |
| --- | --- |
| 在 Next.js、Hono、Express 或 Fastify 中以进程内方式嵌入 FastAgent（`openAgent()`），共享鉴权与数据库连接池 | [嵌入指南](embedding.md) |
| 对接 `@ai-sdk/react` `useChat()`、`AG-UI 1.0`（支持 HITL 恢复）与 `A2A 1.0` 多智能体网络 | [前端与多智能体协议](protocols.md) |
| 部署无状态容器、Fly.io / Railway / Docker 缩容服务或 AWS Bedrock AgentCore 隔离环境 | [部署指南](deploy.md) |
| 管理远端端点、远程运维与远程模型登录 | [远端与客户端](remotes.md) |

## 架构与参考手册

| 目标 | 指南 |
| --- | --- |
| 理解可独立替换的分层设计、可插拔 Harness（`pi-durable` 与 `dsh`）、单写一致性与安全边界 | [技术架构](architecture.md) |
| 查阅会话、消息、`POST /v1/invoke`、流式重连、中断恢复、远端认证与 HTTP 路由契约 | [Agent API](agent-api.md) |
| 查询所有 `fastagent` CLI 命令、参数与退出码 | [CLI 参考](cli.md) |
| 查阅全部 4 个 npm 包与 20 个 TypeScript 子入口 | [API 参考](api-reference.md) |
| 排查环境初始化、沙箱、HITL 暂停、远端认证与容器部署问题 | [故障排查](troubleshooting.md) |
