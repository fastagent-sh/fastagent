---
title: Documentation
description: "FastAgent documentation: overview, quickstart, coding-agent playbook, human-in-the-loop governance, sandboxes, configuration, MCP, protocols, embedding, deployment, and API reference."
status: current
---

# Documentation

**English** · [简体中文](zh-CN/README.md)

FastAgent lets you ship durable, production-grade AI agents in TypeScript — built for real backend and cloud services, not toy loops, local CLI coding agents, or chat clients. Built-in human-in-the-loop approvals, isolated sandboxes, agent skills & MCP, and resumable streams. Embed it in your app, self-host over HTTP for any stack, or scale to zero on any cloud.

## Start here

| Goal | Guide |
| --- | --- |
| Understand what FastAgent solves, its two core wedges, and topology choices | [Overview](overview.md) |
| Scaffold, run, gate with human approval, and build an agent in 5 minutes | [Quickstart](quickstart.md) |
| Give a coding agent (Claude Code, Codex, Cursor, Pi) a complete build playbook | [Agent development guide](ai-start.md) |
| Explore working production agents (`saas-copilot`, `pr-review-agent`, `incident-triage-agent`, `deep-research-agent`) | [Examples](../examples/README.md) |

## Author, govern & isolate

| Goal | Guide |
| --- | --- |
| Configure models, custom gateways, `codemode`, `needs()` secrets, runtime `layers` (`layer.json`), PostgreSQL, and OTLP traces | [Configuration](configuration.md) |
| Pause at `$0` compute for human approvals & structured input, and re-verify authority on wake (`verifyApproval`) | [Human-in-the-loop governance](human-in-the-loop.md) |
| Confine `read`, `write`, `edit`, and `bash` via local OS sandboxes or cloud MicroVMs (`E2B`, `Vercel`, `Modal`, `OpenSandbox`, `Cloudflare`) | [Sandboxes & isolation](sandboxes.md) |
| Connect local `stdio` and remote Streamable HTTP MCP tool servers | [MCP servers](mcp.md) |
| Compile SemVer npm artifacts (`dist/`), unit-test tools, and gate CI/CD pipelines | [Packaging, Distribution & CI/CD](packaging-and-ci.md) |

## Embed, connect & deploy

| Goal | Guide |
| --- | --- |
| Embed `openAgent()` inside Next.js, Hono, Express, or Fastify sharing your auth and PostgreSQL pool | [Embedding](embedding.md) |
| Connect `@ai-sdk/react` `useChat()`, `AG-UI 1.0` (CopilotKit & approval inboxes), and `A2A 1.0` agent meshes | [Frontend & multi-agent protocols](protocols.md) |
| Ship stateless PostgreSQL containers, scale-to-zero Fly.io / Railway / Docker services, or AWS Bedrock AgentCore MicroVMs | [Deploy](deploy.md) |
| Save remote endpoints, operate live deployments, and authenticate providers remotely | [Remotes & clients](remotes.md) |

## Architecture & reference

| Goal | Guide |
| --- | --- |
| Understand the 4-axis architecture, dual harnesses (`pi-durable` & `dsh`), single-writer fencing, and security boundaries | [Technical architecture](architecture.md) |
| Learn sessions, messages, `POST /v1/invoke`, streaming, interrupts, remote auth, and HTTP routes | [Agent API](agent-api.md) |
| Look up every `fastagent` CLI command, flag, and exit code | [CLI reference](cli.md) |
| Inspect all 4 npm packages and 20 subpath TypeScript entrypoints | [API reference](api-reference.md) |
| Diagnose setup, sandbox, HITL, remote auth, and container deployment issues | [Troubleshooting](troubleshooting.md) |
