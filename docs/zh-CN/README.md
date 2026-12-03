---
title: 文档总览
description: "FastAgent 中文文档：产品概览、快速上手、Coding Agent 开发指南、人类在环治理、沙箱隔离、配置、MCP、前端与多智能体协议、嵌入、部署与 API 参考。"
status: current
---

# 文档总览

[English](../README.md) · **简体中文**

FastAgent 是面向生产环境的零 DSL TypeScript AI Agent 运行时——同时为人类工程师与 Coding Agent 而生。使用开放标准（`AGENTS.md`、`SYSTEM.md`、`skills/`、`.mcp.json` 与强类型 TypeScript 工具）编写，通过 `fastagent build` 编译为 SemVer npm 软件包，以统一的 Agent API 嵌入 Node/Bun 与 PostgreSQL 后端或按需缩容部署至任意云端。

## 从这里开始

| 目标 | 指南 |
| --- | --- |
| 了解 FastAgent 解决的生产痛点、两大核心切入点与拓扑选型 | [产品概览](overview.md) |
| 5 分钟完成脚手架创建、人工审批门禁体验与生产构建 | [快速上手](quickstart.md) |
| 提供给 Coding Agent（Claude Code、Codex、Cursor、Pi）的端到端构建手册 | [Agent 开发指南](ai-start.md) |
| 浏览完整生产示例（`saas-copilot`、`pr-review-agent`、`incident-triage-agent`、`deep-research-agent`） | [示例项目](../../examples/README.md) |

## 编写、治理与隔离

| 目标 | 指南 |
| --- | --- |
| 配置模型、自定义网关、`codemode`、`needs()` 密钥、运行时 `layers`（`layer.json`）、PostgreSQL 与 OTLP 追踪 | [配置指南](configuration.md) |
| 以 `$0` 算力持久化休眠等待人工审批与结构化输入，并在唤醒前校验权限（`verifyApproval`） | [人类在环治理（HITL）](human-in-the-loop.md) |
| 通过本地 OS 内核沙箱或 5 大云微虚拟机（`E2B`、`Vercel`、`Modal`、`OpenSandbox`、`Cloudflare`）隔离工具执行 | [沙箱与执行隔离](sandboxes.md) |
| 接入本地 `stdio` 与远程 Streamable HTTP MCP 工具服务器 | [MCP 服务器](mcp.md) |
| 编译版本化 npm 制品（`dist/`）、编写工具单测与配置 CI/CD 门禁 | [打包、分发与 CI/CD](packaging-and-ci.md) |

## 嵌入、协议与部署

| 目标 | 指南 |
| --- | --- |
| 在 Next.js、Hono、Express 或 Fastify 中嵌入 `openAgent()` 并共享鉴权与 PostgreSQL 连接池 | [嵌入指南](embedding.md) |
| 对接 `@ai-sdk/react` `useChat()`、`AG-UI 1.0`（CopilotKit / `kage`）与 `A2A 1.0` 多智能体网络 | [前端与多智能体协议](protocols.md) |
| 部署无状态 PostgreSQL 容器、Fly.io / Railway / Docker 缩容服务或 AWS Bedrock AgentCore 微虚拟机 | [部署指南](deploy.md) |
| 管理远端端点、远程运维与远程模型登录 | [远端与客户端](remotes.md) |

## 架构与参考手册

| 目标 | 指南 |
| --- | --- |
| 理解四轴正交架构、双 Harness（`pi-durable` 与 `dsh`）、单写租约栅栏与安全边界 | [技术架构](architecture.md) |
| 查阅会话、消息、`POST /v1/invoke`、流式重连、中断恢复、远端认证与 HTTP 路由契约 | [Agent API](agent-api.md) |
| 查询所有 `fastagent` CLI 命令、参数与退出码 | [CLI 参考](cli.md) |
| 查阅全部 4 个 npm 包与 20 个 TypeScript 子入口 | [API 参考](api-reference.md) |
| 排查环境初始化、沙箱、HITL 暂停、远端认证与容器部署问题 | [故障排查](troubleshooting.md) |
