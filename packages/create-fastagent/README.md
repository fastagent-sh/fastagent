# create-fastagent

Scaffold a production-ready [FastAgent](https://github.com/fastagent-sh/fastagent) project with one command:

```bash
npm create fastagent@latest my-agent
# or: pnpm create fastagent my-agent
# or: bun create fastagent my-agent
```

Pass `--no-install` to write the scaffold without running package installation immediately:

```bash
npm create fastagent@latest my-agent -- --no-install
```

Run `npm create fastagent@latest` inside an existing directory (with `AGENTS.md`, `SYSTEM.md`, `skills/`, or `.mcp.json`) to initialize FastAgent in place while preserving your existing files.

See the [FastAgent documentation](https://github.com/fastagent-sh/fastagent) for the full Quickstart, embedding guide, and deployment reference.
