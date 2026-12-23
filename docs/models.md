---
title: Models & Providers
description: "Configure OpenAI, Anthropic, Google Gemini, DeepSeek, OpenRouter, local Ollama, on-premise vLLM, and custom OpenAI-compatible gateways."
status: current
---

# Models & Providers

[← Docs](README.md) · **English** · [简体中文](zh-CN/models.md) · [日本語](ja/models.md)

FastAgent selects models using a uniform `provider/modelId` string so you can switch between cloud providers, aggregators, and private GPU servers without changing prompts, tools, or caller code.

```ts
// fastagent.config.ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-opus-5-5",
  thinkingLevel: "high",
});
```

## Model selection precedence

When multiple sources specify a model, the most specific override wins:

```text
--model / openAgent({ model }) > FASTAGENT_MODEL > runtime layer defaults.model > fastagent.config.ts
```

You can also override `model` or `thinkingLevel` per conversation session through `sessions.create({ model })` or `POST /v1/invoke`.

## Built-in providers

Supply the corresponding provider API key in `.env` (local dev) or `openAgent({ secrets })` (production):

| Provider | Model format example | Credential |
| --- | --- | --- |
| **Anthropic** | `anthropic/claude-opus-5-5` | `ANTHROPIC_API_KEY` |
| **OpenAI** | `openai/gpt-6.2-sol` | `OPENAI_API_KEY` |
| **Google Gemini** | `google/gemini-4-neon` | `GEMINI_API_KEY` |
| **DeepSeek** | `deepseek/deepseek-flash` *(DeepSeek V4.1 Flash)* | `DEEPSEEK_API_KEY` |
| **OpenRouter** | `openrouter/anthropic/claude-opus-5-5` | `OPENROUTER_API_KEY` |

Run `fastagent models [filter]` to list every available `provider/modelId` and check which credentials are currently active.

> [!TIP]
> Use `fastagent login` locally or [sign in remotely](remotes.md#remote-model-provider-authentication) with `fastagent login --remote <name>` or `connectAuth()`. Remote logins persist in instance storage. FastAgent encrypts stored provider credentials only when `FASTAGENT_CREDENTIALS_KEY` is configured. Protect backups accordingly.

## Custom & private gateways (Ollama, vLLM, LiteLLM)

Register any OpenAI-compatible endpoint with `defineOpenAICompatibleProvider()` in `fastagent.config.ts`. Wrap secret-bearing gateways in [`needs()`](secrets.md):

```ts
import { defineAgent, defineOpenAICompatibleProvider, needs } from "@fastagent-sh/fastagent";

const internalVllm = needs(["VLLM_API_KEY"], ({ VLLM_API_KEY }) =>
  defineOpenAICompatibleProvider({
    id: "vllm",
    name: "Internal vLLM",
    baseUrl: "http://vllm.internal:8000/v1",
    apiKey: VLLM_API_KEY,
    models: [{ id: "Qwen/Qwen2.5-Coder-32B-Instruct" }],
  }),
);

export default defineAgent({
  model: "vllm/Qwen/Qwen2.5-Coder-32B-Instruct",
  providers: [internalVllm],
});
```

For local Ollama development with no API key, omit `needs()` and point `baseUrl` at `http://127.0.0.1:11434/v1`.

## Pluggable runtime harnesses

FastAgent defaults to its durable Pi runtime (`harness: "pi-durable"`). To run on DeepSeek's native harness instead, install `@fastagent-sh/harness-dsh` and pass `--harness dsh` or `harness: "dsh"`. Use a [separate test instance](configuration.md#harness-and-sandbox-selection) to evaluate another harness. The same Agent API does not make histories, model context or execution limits interchangeable.

## Next steps

- Manage API keys and live rotation in [Secrets & Context Layers](secrets.md).
- Inspect token counts and per-session spend in [Observability & OpenTelemetry](observability.md).
- Review full config keys in [Configuration](configuration.md).
