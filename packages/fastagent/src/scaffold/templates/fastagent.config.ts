// fastagent.config.ts — optional code configuration for this agent.
// Prompts live in SYSTEM.md or AGENTS.md, skills in skills/<name>/SKILL.md, MCP servers in .mcp.json,
// and TypeScript tools in src/tools/*.ts. Package metadata (name, description) comes from package.json.
// Local docs & coding-agent guide: node_modules/@fastagent-sh/fastagent/docs/ai-start.md
//
// Model precedence: --model flag > FASTAGENT_MODEL env > `model` below.
// The type-only import keeps this file loadable by `fastagent info` and `fastagent deploy check`
// even before `npm install` has run.
import type { AgentConfig } from "@fastagent-sh/fastagent";

export default {
  // model: "openai/gpt-5.5",
  // thinkingLevel: "high", // off | minimal | low | medium | high | xhigh | max
  // harness: "pi-durable", // "pi-durable" (default) | "dsh" (@fastagent-sh/harness-dsh)
  // sandbox: "workspace", // "off" | "workspace" | "read-only" | "e2b" | "vercel" | "modal" | "opensandbox" | "cloudflare"
  // codingTools: false, // disable built-in read/write/edit/bash, or pick a subset like ["read"]
  // codemode: true, // optional sandboxed single-turn batching & filtering for non-interactive tool calls
  // starters: ["What can you do?"], // starter prompts surfaced via AgentInfo
} satisfies AgentConfig;
