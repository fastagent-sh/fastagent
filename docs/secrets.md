---
title: Secrets & Context Layers
description: "Isolate tool and provider secrets with needs(), rotate credentials live via updateSecrets(), and overlay per-tenant runtime context layers."
status: current
---

# Secrets & Context Layers

[← Docs](README.md) · **English** · [简体中文](zh-CN/secrets.md) · [日本語](ja/secrets.md)

FastAgent separates **immutable agent code** committed to Git (`SYSTEM.md`, `AGENTS.md`, `skills/`, `src/tools/`, `fastagent.config.ts`) from **runtime secrets and per-tenant overlays** injected at startup or rotated live.

## Declare per-tool secrets with `needs()`

Wrap any tool or custom model provider that reads a secret in `needs()`. Missing required secrets fail startup immediately and name the declaring file:

```ts
// src/tools/list-issues.ts
import { defineTool, needs } from "@fastagent-sh/fastagent";

export default needs(
  ["LINEAR_API_KEY", { name: "LINEAR_TEAM", optional: true }],
  ({ LINEAR_API_KEY, LINEAR_TEAM }) =>
    defineTool({
      name: "list_issues",
      description: "List active Linear issues.",
      parameters: { type: "object", properties: {} } as const,
      execute: async () => {
        const res = await fetch("https://api.linear.app/graphql", {
          method: "POST",
          headers: {
            Authorization: LINEAR_API_KEY,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            query: `{ issues(filter: { team: { key: { eq: "${LINEAR_TEAM ?? "ENG"}" } } }) { nodes { id title } } }`,
          }),
        });
        return res.json();
      },
    }),
);
```

> [!WARNING]
> Never bundle `.env` files into `dist/` or container images. Run `fastagent deploy check` in CI to fail builds if secret files or undeclared variables are detected.

## Live secret rotation (`updateSecrets`)

In embedded hosts (`openAgent()`), call `await agent.updateSecrets(nextSecrets)` whenever your vault rotates a credential. FastAgent atomically refreshes `needs()` tools, model provider keys, HTTP MCP headers, and changed `stdio` MCP servers **without releasing storage locks or dropping active SSE streams**.

## Local `.env` vs. deployed hosts

- **Local dev (`fastagent dev`):** Loads `.env` automatically from your project directory.
- **Production (`openAgent()` or `FASTAGENT_DEPLOYED=1`):** Never reads local `.env`, `.fastagent/`, or `~/.fastagent`. Supply secrets explicitly through `openAgent({ secrets })` or container environment variables.
- **Sandboxed tools:** Subprocesses (`bash`, skills, `stdio` MCP, cloud sandboxes) never inherit host `process.env`.

## Runtime context layers (`layers`)

Overlay organization, team, or workspace instructions, skills, model defaults, and MCP servers onto one compiled npm artifact at runtime—without rebuilding separate images per tenant:

```json
// ./workspace-eng/layer.json
{
  "id": "team:eng",
  "label": "Engineering Workspace",
  "instructions": ["Include commit SHAs in every root-cause summary."],
  "hideSkills": ["legacy-playbook"],
  "defaults": {
    "model": "anthropic/claude-opus-5-5",
    "maxSteps": 30
  }
}
```

Pass layers via `--layer ./workspace-eng`, `FASTAGENT_LAYERS`, or `openAgent({ layers })`. Layers merge **broadest-to-narrowest** (`instructions` append in order; `skills`, `mcpServers`, and `defaults` follow nearest-wins). Call `agent.info().layers` to inspect sanitized layer provenance without exposing secret values or instruction prose.

## Next steps

- Review host vs. sandbox isolation in [Sandboxes & Isolation](sandboxes.md).
- Gate releases for leaked credentials in [Packaging, Distribution & CI/CD](packaging-and-ci.md).
- Configure MCP `${VAR}` interpolation in [MCP Servers](mcp.md).
