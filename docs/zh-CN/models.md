---
title: 模型与提供商
description: "配置 OpenAI、Anthropic、Google Gemini、DeepSeek、OpenRouter、本地 Ollama、私有化 vLLM 以及自定义 OpenAI 兼容模型网关。"
status: current
---

# 模型与提供商

[← 文档总览](README.md) · [English](../models.md) · **简体中文** · [日本語](../ja/models.md)

FastAgent 使用统一的 `provider/modelId` 格式选择模型，无需修改提示词、工具或调用方代码，即可在云端模型、聚合网关与私有 GPU 集群之间自由切换。

```ts
// fastagent.config.ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-opus-5-5",
  thinkingLevel: "high",
});
```

## 模型选择优先级

多处同时指定模型时，按从高到低优先级生效：

```text
--model / openAgent({ model }) > FASTAGENT_MODEL > 运行时上下文层 defaults.model > fastagent.config.ts
```

也可以通过 `sessions.create({ model })` 或 `POST /v1/invoke` 按会话粒度覆盖 `model` 与 `thinkingLevel`。

## 内置模型提供商

在本地 `.env` 或生产环境 `openAgent({ secrets })` 中传入对应密钥即可启用：

| 提供商 | 模型格式示例 | 凭据环境变量 |
| --- | --- | --- |
| **Anthropic** | `anthropic/claude-opus-5-5` | `ANTHROPIC_API_KEY` |
| **OpenAI** | `openai/gpt-6.2-sol` | `OPENAI_API_KEY` |
| **Google Gemini** | `google/gemini-4-neon` | `GEMINI_API_KEY` |
| **DeepSeek** | `deepseek/deepseek-flash` *（DeepSeek V4.1 Flash）* | `DEEPSEEK_API_KEY` |
| **OpenRouter** | `openrouter/anthropic/claude-opus-5-5` | `OPENROUTER_API_KEY` |

运行 `fastagent models [filter]` 可查看全部可用模型 ID 及当前已就绪的凭据状态。

> [!TIP]
> 本地可使用 `fastagent login`，线上部署可使用 `fastagent login --remote <name>` 或 `connectAuth()` 完成 OAuth / API Key 登录，凭据加密持久化保存。

## 自定义与私有模型网关（Ollama、vLLM、LiteLLM）

通过 `defineOpenAICompatibleProvider()` 可在 `fastagent.config.ts` 中接入任意 OpenAI 兼容端点；含密钥的网关需用 [`needs()`](secrets.md) 包裹：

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

本地连接免鉴权的 Ollama 时，无需 `needs()`，直接将 `baseUrl` 指向 `http://127.0.0.1:11434/v1` 即可。

## 可插拔运行时引擎

FastAgent 默认使用持久化 Pi 运行时（`harness: "pi-durable"`）。如需切换到 DeepSeek 原生引擎，安装 `@fastagent-sh/harness-dsh` 并设置 `--harness dsh` 或 `harness: "dsh"`，两套引擎保持 100% 一致的 Agent API、HITL、沙箱与 `codemode` 行为。

## 下一步

- 管理多租户密钥与在线轮换：[密钥与运行时上下文层](secrets.md)。
- 追踪 Token 与费用消耗：[可观测性与 OpenTelemetry](observability.md)。
- 查看全部配置字段：[配置参考](configuration.md)。
