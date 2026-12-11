---
title: Documentation
description: "FastAgent documentation: quickstart, tools & codemode, models, sessions, HITL, sandboxes, secrets, MCP, embedding, deploy, observability, and API reference."
status: current
---

# Documentation

[← FastAgent](../README.md) · **English** · [简体中文](zh-CN/README.md) · [日本語](ja/README.md)

FastAgent lets you ship durable, production-grade AI agents in TypeScript for backend applications and cloud services. Built-in Human-in-the-Loop (HITL), isolated sandboxes, agent skills & MCP, and resumable streams. Embed it in your app, self-host over HTTP for any stack, or scale to zero on any cloud.

## Getting started

| Goal | Guide |
| --- | --- |
| Understand what FastAgent solves, how its layers fit together, and which deployment model to pick | [Overview](overview.md) |
| Scaffold, run, add a HITL-gated tool, and build an agent in 5 minutes | [Quickstart](quickstart.md) |
| Give a coding agent (Claude Code, Codex, Cursor, Pi) a complete build playbook | [Develop an Agent with FastAgent](ai-start.md) |
| Explore working production agents (`saas-copilot`, `github-repo-agent`, `x-growth-agent`) | [Examples](../examples/README.md) |

## Core concepts

| Goal | Guide |
| --- | --- |
| Author plain-file `SYSTEM.md`, `AGENTS.md`, progressive AAIF `skills/`, and `/slash` prompt templates | [Prompts, Rules & Agent Skills](prompts-and-skills.md) |
| Write typed TypeScript tools (`defineTool`) and batch read-only fan-out with QuickJS-WASM `codemode` | [Tools & Tool Batching (Codemode)](tools.md) |
| Configure OpenAI, Anthropic, Gemini, DeepSeek, OpenRouter, Ollama, vLLM, and custom gateways | [Models & Providers](models.md) |
| Connect local `stdio` and remote Streamable HTTP MCP tool servers | [MCP Servers](mcp.md) |
| Persist conversations in SQLite WAL or shared PostgreSQL pools with forking and compaction | [Sessions, Memory & Storage](sessions-and-storage.md) |
| Pause sensitive tool calls for approval or structured input at `$0` idle and re-verify before resuming | [Human-in-the-Loop (HITL) Governance](human-in-the-loop.md) |

## Security & isolation

| Goal | Guide |
| --- | --- |
| Isolate file and shell tools with local OS kernels or cloud MicroVMs via `SandboxProvider` | [Sandboxes & Isolation](sandboxes.md) |
| Isolate secrets with `needs()`, rotate credentials live via `updateSecrets()`, and overlay tenant `layers` | [Secrets & Context Layers](secrets.md) |

## Integrate & serve

| Goal | Guide |
| --- | --- |
| Call FastAgent via `POST /v1/invoke`, sessions, resumable SSE streams, and interrupts | [Agent API](agent-api.md) |
| Embed FastAgent in-process inside Next.js, Hono, Express, or Fastify sharing auth and Postgres | [Embedding](embedding.md) |
| Connect React `useChat()`, CopilotKit `AG-UI 1.0` (with HITL resume), and `A2A 1.0` meshes | [Frontend & Multi-Agent Protocols](protocols.md) |

## Deploy & operate

| Goal | Guide |
| --- | --- |
| Build versioned npm packages (`dist/`), unit-test tools, and gate CI/CD pipelines | [Packaging, Distribution & CI/CD](packaging-and-ci.md) |
| Ship stateless Kubernetes/ECS containers, scale-to-zero Fly.io/Railway/Docker hosts, or AWS AgentCore | [Deploy](deploy.md) |
| Reproduce wake-up latency, 500-tenant PostgreSQL density, wake storms, and Brain-vs-Hands TCO | [Benchmarks & Cost Model](benchmarks.md) |
| Export privacy-safe OpenTelemetry traces, W3C `traceparent` links, logs, and usage metrics | [Observability & OpenTelemetry](observability.md) |
| Save named HTTP deployments, approve interrupts remotely, and sign providers in from CLI | [Remotes & Clients](remotes.md) |

## Reference

| Goal | Guide |
| --- | --- |
| Understand the decoupled layer design, pluggable harnesses, single-writer state, and security boundaries | [Technical Architecture](architecture.md) |
| Look up every `fastagent.config.ts` option and environment variable | [Configuration](configuration.md) |
| Look up every `fastagent` CLI command, flag, and exit code | [CLI Reference](cli.md) |
| Inspect all 4 npm packages and 20 subpath TypeScript entrypoints | [API Reference](api-reference.md) |
| Look up every `AgentError` code, HTTP status, retryability flag, and recovery action | [Error Codes](errors.md) |
| Diagnose setup, sandbox, HITL, remote auth, and container deployment issues | [Troubleshooting](troubleshooting.md) |
