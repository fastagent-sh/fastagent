---
title: 提示词、规则与 Agent Skills
description: "使用纯 Markdown 文件编写 FastAgent 行为：每轮热重载的 SYSTEM.md 与 AGENTS.md、渐进加载的 AAIF skills/ 以及可复用斜杠模板 prompts/。"
status: current
---

# 提示词、规则与 Agent Skills

[← 文档总览](README.md) · [English](../prompts-and-skills.md) · **简体中文** · [日本語](../ja/prompts-and-skills.md)

FastAgent 使用提交在 Git 中的纯 Markdown 文件定义 Agent 行为，无需数据库后台改提示词，也无需专有状态图 DSL。

```text
my-agent/
├── SYSTEM.md                  # 核心系统提示词（每轮对话自动读取）
├── AGENTS.md                  # 常驻运行规则（AAIF 开放标准）
├── skills/
│   └── refund-policy/
│       └── SKILL.md           # 按需加载或通过 /skill:refund-policy 触发的技能手册
└── prompts/
    └── daily-brief.md         # 可复用的斜杠命令模板（通过 /daily-brief 调用）
```

## `SYSTEM.md` 与 `AGENTS.md`

- **`SYSTEM.md`** 定义 Agent 的角色定位、回复风格与职责边界。
- **`AGENTS.md`** 遵循开放的 AAIF 规范，用于编写常驻运行规则与仓库约定——与 Claude Code、Codex、Cursor、Pi 等主流 Coding Agent 读的是同一份文件。

> [!TIP]
> 在 `fastagent dev` 本地开发模式下，修改 `SYSTEM.md`、`AGENTS.md`、`skills/` 与 `prompts/` 会在下一轮对话立即生效，**无需重启服务**。

## 渐进式 Agent Skills（`skills/`）

将专项操作手册放在 `skills/<name>/SKILL.md`，并在顶部 YAML frontmatter 说明适用场景：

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

初始提示词仅注入技能名称与简短描述，即使维护几十个技能也能保持极低的 Token 占用。模型在任务匹配时按需读取完整 `SKILL.md`，调用方也可直接发送 `/skill:refund-policy` 显式触发。

## 斜杠提示词模板（`prompts/`）

把需要周期性执行或反复复用的任务写成 `prompts/<name>.md`，即可通过 Webhook、Cron、CLI 或对话界面一键触发：

```bash
# 从 CLI 或定时任务触发 prompts/daily-brief.md
npx @fastagent-sh/fastagent invoke --conversation daily-brief "/daily-brief"
```

## 多租户差异化覆盖（`layers`）

只需维护一份编译产物，即可在运行时通过 [`layers`](secrets.md#运行时上下文层layers)（`instructions` 与 `hideSkills`）为不同团队或租户追加专属规则或隐藏特定技能，无需为每个客户重新构建镜像。

> [!NOTE]
> `fastagent build` 会将 `SYSTEM.md`、`AGENTS.md`、`skills/` 与 `prompts/` 完整打包进版本化的 `dist/` npm 产物，提示词变更可像普通 TypeScript 代码一样通过 Git 与 CI 回滚或发布。

## 下一步

- 编写类型安全的工具与单轮批处理：[工具与单轮工具批处理（Codemode）](tools.md)。
- 接入外部工具服务：[MCP 服务器](mcp.md)。
- 编译发布与 CI 门禁：[打包、分发与 CI/CD](packaging-and-ci.md)。
