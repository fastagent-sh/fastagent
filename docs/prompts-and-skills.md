---
title: Prompts, Rules & Agent Skills
description: "Author FastAgent behavior with plain files: hot-reloaded SYSTEM.md and AGENTS.md, progressive AAIF skills/, and reusable slash prompt templates."
status: current
---

# Prompts, Rules & Agent Skills

[← Docs](README.md) · **English** · [简体中文](zh-CN/prompts-and-skills.md) · [日本語](ja/prompts-and-skills.md)

FastAgent keeps agent instructions in plain Markdown files committed right alongside your TypeScript tools—no database-edited prompts or proprietary workflow graph DSL required.

```text
my-agent/
├── SYSTEM.md                  # core system prompt (re-read on every turn)
├── AGENTS.md                  # standing operating rules (AAIF open standard)
├── skills/
│   └── refund-policy/
│       └── SKILL.md           # progressive skill loaded on demand or via /skill:refund-policy
└── prompts/
    └── daily-brief.md         # reusable slash template invoked via /daily-brief
```

## `SYSTEM.md` & `AGENTS.md`

- **`SYSTEM.md`** defines the agent's role, tone, and boundaries.
- **`AGENTS.md`** follows the open AAIF convention for standing operating rules and repository instructions—the exact same file coding agents like Claude Code, Codex, Cursor, and Pi already understand.

> [!TIP]
> During `fastagent dev`, edits to `SYSTEM.md`, `AGENTS.md`, `skills/`, and `prompts/` apply on the very next turn with **zero server restart**.

## Progressive Agent Skills (`skills/`)

Drop focused playbooks under `skills/<name>/SKILL.md` with YAML frontmatter describing when the skill applies:

```markdown
---
name: refund-policy
description: Use when evaluating customer refund or credit requests.
---

# Refund Policy

1. Verify order status with `lookup_order` before proposing any credit.
2. Credits above $25 require manager approval via `send_credit`.
3. Never issue duplicate refunds on already-refunded charges.
```

Only skill names and short descriptions enter the initial system prompt—keeping token overhead tiny even with dozens of skills. When a task matches, the model loads the full `SKILL.md` on demand (or a caller triggers it explicitly with `/skill:refund-policy`).

## Slash Prompt Templates (`prompts/`)

Create `prompts/<name>.md` for repeatable operational workflows you want to trigger from webhooks, cron jobs, CLI, or chat UIs:

```bash
# Invoke prompts/daily-brief.md from CLI or cron
npx @fastagent-sh/fastagent invoke --conversation daily-brief "/daily-brief"
```

## Per-tenant overrides (`layers`)

Keep one compiled agent package across customers and overlay workspace-specific rules or disable specific skills at runtime via [`layers`](secrets.md#runtime-context-layers-layers) (`instructions` and `hideSkills`)—no per-tenant rebuilds required.

> [!NOTE]
> `fastagent build` bundles `SYSTEM.md`, `AGENTS.md`, `skills/`, and `prompts/` into your versioned `dist/` npm package so prompt changes roll forward or back through Git and CI like normal TypeScript code.

## Next steps

- Add typed TypeScript tools and single-turn batching in [Tools & Tool Batching (Codemode)](tools.md).
- Connect external tool servers in [MCP Servers](mcp.md).
- Package and gate releases in [Packaging, Distribution & CI/CD](packaging-and-ci.md).
