---
title: Documentation
description: "FastAgent documentation: overview, quickstart, coding-agent playbook, Human-in-the-Loop (HITL) governance, sandboxes, configuration, MCP, protocols, embedding, deployment, and API reference."
status: current
---

# Documentation

**English** · [简体中文](zh-CN/README.md)

FastAgent lets you ship durable, production-grade AI agents in TypeScript for backend applications and cloud services. Built-in Human-in-the-Loop (HITL), isolated sandboxes, agent skills & MCP, and resumable streams. Embed it in your app, self-host over HTTP for any stack, or scale to zero on any cloud.

## Start here

| Goal | Guide |
| --- | --- |
| Understand what FastAgent solves, how its layers fit together, and which deployment model to pick | [Overview](overview.md) |
| Scaffold, run, add a HITL-gated tool, and build an agent in 5 minutes | [Quickstart](quickstart.md) |
| Give a coding agent (Claude Code, Codex, Cursor, Pi) a complete build playbook | [Agent development guide](ai-start.md) |
| Explore working production agents (`saas-copilot`, `pr-review-agent`, `incident-triage-agent`, `deep-research-agent`) | [Examples](../examples/README.md) |

## Build & configure

| Goal | Guide |
| --- | --- |
| Configure models (OpenAI, Anthropic, Gemini, DeepSeek, local gateways), `codemode`, `needs()` secrets, context `layers`, durable storage, and OpenTelemetry tracing | [Configuration](configuration.md) |
| Pause risky tool calls for HITL approval or structured input, scale to zero while idle or paused, and re-verify roles on wake (`verifyApproval`) | [HITL governance](human-in-the-loop.md) |
| Isolate shell and file tools with `SandboxProvider` (local OS, cloud sandboxes, or custom adapters) while keeping runtime secrets out of sandboxes | [Sandboxes & isolation](sandboxes.md) |
| Connect local `stdio` and remote Streamable HTTP MCP tool servers | [MCP servers](mcp.md) |
| Build standard npm packages (`dist/`), unit-test tools, and gate CI/CD pipelines | [Packaging, Distribution & CI/CD](packaging-and-ci.md) |

## Connect & deploy

| Goal | Guide |
| --- | --- |
| Embed `openAgent()` inside Next.js, Hono, Express, or Fastify sharing your auth and database pool | [Embedding](embedding.md) |
| Connect `@ai-sdk/react` `useChat()`, `AG-UI 1.0` (with HITL resume), and `A2A 1.0` agent meshes | [Frontend & multi-agent protocols](protocols.md) |
| Ship stateless containers, scale-to-zero Fly.io / Railway / Docker services, or AWS Bedrock AgentCore sandboxes | [Deploy](deploy.md) |
| Save remote endpoints, operate live deployments, and authenticate providers remotely | [Remotes & clients](remotes.md) |

## Architecture & reference

| Goal | Guide |
| --- | --- |
| Understand the decoupled layer design, pluggable harnesses (`pi-durable` & `dsh`), single-writer consistency, and security boundaries | [Technical architecture](architecture.md) |
| Learn sessions, messages, `POST /v1/invoke`, streaming, interrupts, remote auth, and HTTP routes | [Agent API](agent-api.md) |
| Look up every `fastagent` CLI command, flag, and exit code | [CLI reference](cli.md) |
| Inspect all 4 npm packages and 20 subpath TypeScript entrypoints | [API reference](api-reference.md) |
| Diagnose setup, sandbox, HITL, remote auth, and container deployment issues | [Troubleshooting](troubleshooting.md) |
