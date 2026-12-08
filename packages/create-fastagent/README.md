# create-fastagent

[![npm version](https://img.shields.io/npm/v/create-fastagent.svg)](https://www.npmjs.com/package/create-fastagent)
[![MIT License](https://img.shields.io/npm/l/create-fastagent.svg)](https://github.com/fastagent-sh/fastagent/blob/main/LICENSE)

Scaffold a durable, production-grade [FastAgent](https://github.com/fastagent-sh/fastagent) TypeScript project in one command (requires Node ≥ 22.22 or Bun ≥ 1.4.4):

```bash
npm create fastagent@latest my-agent
# or: pnpm create fastagent@latest my-agent
# or: bun create fastagent my-agent
```

Then sign in once and start the live-reloading local Agent API server:

```bash
cd my-agent
npx @fastagent-sh/fastagent login   # OpenAI, Anthropic, Gemini, DeepSeek, or set API keys in .env
npm run dev
```

## Common options

- **Adopt an existing folder in place** (preserves existing `AGENTS.md`, `SYSTEM.md`, `skills/`, `.mcp.json`, and `src/`):
  ```bash
  npm create fastagent@latest
  ```
- **Skip dependency installation** (write files only):
  ```bash
  npm create fastagent@latest my-agent -- --no-install
  ```
- **Non-interactive / coding-agent scaffolding** (never prompts):
  ```bash
  npm create fastagent@latest my-agent -- --no-input
  ```

See the [Quickstart](https://github.com/fastagent-sh/fastagent/blob/main/docs/quickstart.md), [Coding-Agent Playbook](https://github.com/fastagent-sh/fastagent/blob/main/docs/ai-start.md), and [Full Documentation](https://github.com/fastagent-sh/fastagent/blob/main/docs/README.md).
