---
title: Packaging, Distribution & CI/CD
description: "Build FastAgent projects into versioned npm packages with fastagent build, unit-test tools, and gate CI/CD releases with deterministic checks."
status: current
---

# Packaging, Distribution & CI/CD

[← Docs](README.md) · **English** · [简体中文](zh-CN/packaging-and-ci.md) · [日本語](ja/packaging-and-ci.md)

A FastAgent project authors instructions, skills, and MCP servers in AAIF open standards (`AGENTS.md`, `skills/<name>/SKILL.md`, `.mcp.json`) and in-process TypeScript tools with Standard JSON Schema v1 (`defineTool`). `fastagent build` packages that open-standard source directory into a versioned ESM package under `dist/` so you can version, test, publish, embed, and roll back agents through the same engineering workflow as any other TypeScript library.

## 1. What `fastagent build` produces

Run `fastagent build` inside an agent directory:

```bash
fastagent build           # type-checks with tsc and emits dist/
fastagent build --json    # machine-readable output for CI and coding agents
```

`fastagent build` stages output in `.fastagent/build` before replacing `dist/`. Keep the last released package available for rollback.

```text
dist/
├── index.js              # generated ESM entry exporting default AgentDefinition
├── index.d.ts            # TypeScript declarations (export default definition: AgentDefinition)
├── package.json          # standalone ESM manifest with runtime packages in peerDependencies
├── build.json            # SHA-256 source fingerprint so `fastagent start` rejects stale builds
├── SYSTEM.md             # copied prompts, rules, README, and license files
├── AGENTS.md
├── skills/               # copied Agent Skills
├── prompts/              # copied prompt templates
├── assets/               # copied static assets
├── .mcp.json             # copied MCP declarations (when present)
├── fastagent.config.js   # compiled configuration (when present)
└── src/tools/            # compiled portable tools (tests excluded)
```

### Built-in safety & hygiene checks

Review the generated package before publishing. The builder applies these checks and packaging rules:

- **Zero-ceremony or full TypeScript verification:** Bare open-standard directories (`AGENTS.md`, `skills/`, `.mcp.json`) compile directly into an ESM `dist/` package even without `package.json`; when `fastagent.config.ts` or `src/tools/` exists, `tsc` type-checks and compiles every module (pass `--no-check` only when you already ran `tsc --noEmit`).
- **No out-of-tree imports:** Refuses source imports from outside the agent directory that `dist/` cannot carry.
- **Excluded paths:** The builder skips `.env*`, `.fastagent/`, `.state/`, `node_modules/`, `.git/`, or anything from `~/.pi/agent`.
- **Skill & MCP hygiene checks:** Validates `skills/<name>/SKILL.md` frontmatter against the AAIF `Agent Skills` specification, verifies relative stdio MCP commands exist inside `dist/`, and warns if `.mcp.json` / `mcpServers` contains literal credentials instead of `${VAR}` references.
- **Runtime dependencies:** With a source `package.json`, the builder reads `dependencies`. It moves `@fastagent-sh/fastagent`, `@fastagent-sh/harness-*` and `@earendil-works/*` from that field into `dist/package.json` as peers. Entries listed only in source `peerDependencies` or `devDependencies` are not carried over. Without a source manifest, the builder adds a FastAgent peer.

## 2. Distribute & version as an npm package

Because `dist/` is a complete ESM package (`"type": "module"` with `exports["."]` pointing to `./index.js` and `./index.d.ts`), you can distribute an agent through any standard JavaScript package workflow:

### Option A: Publish to a private (or public) npm registry

```bash
# Inside your agent repository (or CI release job)
fastagent build
npm publish ./dist --access restricted
```

In the host, install compatible versions of FastAgent, the selected adapter (if separate) and any other required peers. Check `dist/package.json` and `npm ls`, then test the packed artifact in a clean application without the source checkout:

```bash
npm install @fastagent-sh/fastagent @acme/saas-copilot@1.4.2
```

```ts
import { baseEnv, openAgent } from "@fastagent-sh/fastagent";
import copilot from "@acme/saas-copilot";

const agent = await openAgent(copilot, {
  root: "/var/lib/myapp/copilot",
  secrets: { OPENAI_API_KEY: process.env.OPENAI_API_KEY },
  env: baseEnv(process.env),
});
```

Changing the package version changes the program, not its stored work. Close the old handle and load the new build. Check compatibility with saved data and pending operations before an upgrade or rollback.

### Option B: Consume directly in a monorepo workspace

Keep the agent in `packages/saas-copilot/`, build it in your workspace pipeline (`fastagent build`), and either add an `exports` entry to `packages/saas-copilot/package.json` pointing at the compiled output:

```json
{
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "default": "./dist/index.js"
    }
  }
}
```

or import `./dist/index.js` directly from your host app (as in [`examples/saas-copilot/server.ts`](../examples/saas-copilot/server.ts)).

### Moving an agent between hosts

Decide whether you want a fresh deployment or a continuation. Install the agent package and its runtime dependencies on the destination in both cases. A package does not include a running instance.

| Goal | What to do |
| --- | --- |
| Run the program on Node.js or Bun | Test the installed package without the source checkout. Install dependencies for the destination OS and architecture. Check the [runtime requirements](architecture.md) and any external commands your tools use. |
| Use HTTP instead of embedding | Serve the intended instance, configure client authentication and use [`connectAgent`](agent-api.md). If only the caller changes, no state transfer is needed. |
| Continue work on another worker | Keep the original harness. [Check stored logins](sessions-and-storage.md#provider-logins-during-a-move) before transfer or startup. Stop the old writer and retain the complete work state and workspace. Verify a known receipt and read a saved file before submitting new work. |
| Try a different harness | Use a separate root and, for PostgreSQL, a different instance name. Test the program's tools and limits there. Changing [`--harness`](configuration.md#harness-and-sandbox-selection) does not migrate sessions. |

## 3. Gate releases in CI/CD

Local `info`, `build` and `deploy check` load project modules and can run author code. `info` can also invoke `needs()` factories. Run these checks only on trusted code in an isolated job with minimal permissions and test credentials.

- Never blocks waiting for interactive terminal input (pass `--no-input` or rely on non-TTY detection; missing arguments exit `2` with an actionable message).
- Data commands emit structured JSON with `--json` and return deterministic exit codes (`0` command succeeded, `1` fatal error or leak detected, `2` invalid usage or missing input).

Example GitHub Actions workflow for project and container build checks:

```yaml
name: Verify & Ship Agent
on: [push, pull_request]

jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "24"
      - run: npm ci
      - run: npm exec -- fastagent info --json
      - run: npm exec -- fastagent build --json
      # Run when the repository also ships container deployment files (`fastagent deploy init`):
      - run: npm exec -- fastagent deploy check --json
```

- `fastagent info --json` reports local configuration. Exit `0` can still mean a non-null `modelError`, a nonempty `unsetSecrets` list or `tools: null`. For a configured test target, check the selected harness and model, these fields and the expected tools. A source-only job can leave deployment inputs unset.
- `fastagent build --json` checks TypeScript when applicable and writes `dist/`. A successful build does not verify host dependencies.
- `fastagent deploy check --json` checks the build context and project configuration. It does not verify every runtime override. For example, it can pass while `FASTAGENT_HARNESS=dsh` selects an uninstalled adapter. Run `fastagent info --json` with the intended selection, then smoke-test the installed package on an isolated instance with the target bindings. Check actual tool results.

## 4. Test tools & evaluate prompts in CI

Follow a three-layer test pyramid instead of mocking the LLM (mocking the model only tests wiring and misses prompt or skill regressions):

| Layer | What it verifies | Tool & cadence |
| --- | --- | --- |
| **1. Project checks** | TypeScript types, tool/MCP declarations, harness selection and build context | `fastagent info --json`, `fastagent build --json`, `fastagent deploy check --json` on every commit |
| **2. Tool unit tests** | Schema validation/transforms, business logic, `needs()` secrets, `sessionIdOf()` | Vitest calling `defineTool` directly in-process (zero network, zero harness boot) on every commit |
| **3. Behavioral evals** | Real prompt, skill, and tool-selection quality against a live model | Promptfoo calling `fastagent invoke --no-input` on PRs or scheduled nightly runs |

### Unit-test `defineTool` & `needs()` directly in Vitest

Because `defineTool` returns a harness-neutral `PortableTool`, you can colocate `*.test.ts` files right next to `src/tools/*.ts` (`fastagent build` and runtime discovery ignore `*.test.*` / `*.spec.*` automatically) and execute tools directly without starting any harness:

```ts
// src/tools/workspace-metrics.test.ts
import { expect, it } from "vitest";
import type { ToolInvocationApi } from "@fastagent-sh/fastagent";
import metricsFactory from "./workspace-metrics.ts";

const stubApi: ToolInvocationApi = {
  output: () => {},
  executeTool: async () => ({}),
};

it("validates arguments and reads sessionIdOf without booting a harness", async () => {
  const tool = metricsFactory.build({ TENANT_ID: "acme" });
  const result = await tool.execute({ windowDays: 14 }, stubApi, { sessionId: "sess-1" });
  expect(result.isError).toBeUndefined();
  expect(JSON.parse(result.output?.[0]?.text ?? "{}")).toMatchObject({
    tenantId: "acme",
    sessionId: "sess-1",
    windowDays: 14,
  });
});
```

### Regression-eval prompts & skills with Promptfoo

Run real-model behavioral checks through `fastagent invoke --no-input` (passing `--sandbox read-only` if your agent uses shell/file tools):

```yaml
# promptfooconfig.yaml
providers:
  - id: exec:npx @fastagent-sh/fastagent invoke --no-input
prompts:
  - "{{prompt}}"
tests:
  - vars:
      prompt: "Summarize workspace usage for the last 14 days"
    assert:
      - type: contains
        value: "Pro"
      - type: llm-rubric
        value: "Reports active seats and API request limits clearly without inventing metrics"
```

Run `npx promptfoo eval --ci` in your PR or nightly workflow with your provider API key stored in CI secrets.

## 5. Built for human + coding agent maintenance

Because an agent contains only Markdown prompts/skills and typed TypeScript modules — with zero visual canvas exports or proprietary graph DSLs — coding agents (Claude Code, Codex, Cursor, Pi) can read, edit, refactor, and verify the entire project using the exact same loop as your engineers:

1. Edit `SYSTEM.md`, `skills/<name>/SKILL.md`, or `src/tools/*.ts`.
2. Run `fastagent info --json` and `fastagent build --json` to verify types and config.
3. Smoke-test deterministically with `fastagent invoke --json "..."`.
4. Run `fastagent deploy check --json` before opening a PR or cutting a release.

## Next steps

- Embed a built agent package in your backend: [Embedding](embedding.md)
- Ship containers or sleep-when-idle cloud services: [Deploy](deploy.md)
- Full CLI flags and exit codes: [CLI reference](cli.md)
