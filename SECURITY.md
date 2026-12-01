# Security Policy

## Supported versions

FastAgent is pre-1.0. Security fixes land on the latest published `0.x` release only. Pin a version and upgrade forward to receive fixes.

| Version | Supported |
| --- | --- |
| latest `0.x` | ✅ |
| older `0.x` | ❌ |

## Reporting a vulnerability

Do not open a public issue for a security report.

Use GitHub's private vulnerability reporting: open the repository's **Security → Report a vulnerability** form (`https://github.com/fastagent-sh/fastagent/security/advisories/new`).

Please include:

- the affected package and version (`fastagent --version`) and environment,
- a minimal reproduction or proof of concept,
- the impact you observed,
- any suggested remediation.

We aim to acknowledge a report within 5 business days and provide a remediation timeline after triage. Please allow a reasonable window to ship a fix before any public disclosure.

## Scope

In scope:

- `@fastagent-sh/fastagent`, `@fastagent-sh/client`, `@fastagent-sh/harness-dsh`, and `create-fastagent` (including the built-in `./agentcore` and `./sandboxes/{e2b,vercel,modal,opensandbox,cloudflare}` subpaths),
- credential handling across `<agentDir>/.env`, `<agentDir>/.fastagent/auth.json`, `~/.fastagent/auth.json`, `<root>/.state/auth.json`, durable instance credentials (`<root>/.state/credentials.sqlite` and PostgreSQL `fastagent_credentials`), saved remote configs (`~/.config/fastagent/remotes.json`), and OAuth/env resolution paths,
- HTTP Agent API authentication (`FASTAGENT_API_KEY`), build-context secret leak checks (`fastagent deploy check`), subprocess environment sanitization, and local/remote `SandboxProvider` confinement across both `pi-durable` and `dsh`.

Out of scope:

- vulnerabilities in your own agent definition (`SYSTEM.md`, `AGENTS.md`, skills, custom tools, or extensions),
- third-party model providers, MCP servers, and hosting platforms,
- issues requiring an already compromised local machine or leaked secrets you control.

## Handling secrets & isolation

FastAgent keeps credentials and runtime state out of agent definitions and deployable artifacts:

- Keep `.env`, `.env.*` (other than `.env.example`), `.fastagent/` (`auth.json`, local instances), `~/.fastagent/auth.json`, `~/.config/fastagent/remotes.json`, `.state/`, and provider keys out of version control and container images.
- The scaffolded root `.gitignore` excludes `.fastagent`, `.state`, `.env`, and `.env.*` (while keeping `!.env.example` shareable). If you pass `--env-file` pointing inside a repository, exclude that path in `.gitignore` and `.dockerignore`.
- Gate CI deployments with `fastagent deploy check` to block builds that would leak local secrets or state.
- By default (`sandbox: "off"`), built-in coding tools (`read`, `write`, `edit`, `bash`) rely on container isolation. Use `codingTools: false`, local OS sandboxing (`--sandbox workspace` / `read-only` on both `pi-durable` and `dsh`), or cloud microVM sandboxes (`--sandbox e2b` / `vercel`) when isolating untrusted inputs or multiple users.

If you find a way a secret can leak into an agent build, trace, log, or deployable image, or a bypass in authentication or sandbox confinement, report it through the process above.
