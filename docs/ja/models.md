---
title: モデルとプロバイダー
description: "OpenAI、Anthropic、Google Gemini、DeepSeek、OpenRouter、ローカル Ollama、オンプレミス vLLM、カスタム OpenAI 互換ゲートウェイを設定する。"
status: current
---

# モデルとプロバイダー

[← ドキュメント](README.md) · [English](../models.md) · [简体中文](../zh-CN/models.md) · **日本語**

FastAgent は統一された `provider/modelId` 文字列でモデルを選択します。プロンプト、ツール、呼び出し元コードを一切変更せずにクラウドプロバイダー、アグリゲーター、自社 GPU サーバーを切り替えられます。

```ts
// fastagent.config.ts
import { defineAgent } from "@fastagent-sh/fastagent";

export default defineAgent({
  model: "anthropic/claude-opus-5-5",
  thinkingLevel: "high",
});
```

## モデル選択の優先順位

複数箇所でモデルが指定された場合、より具体的な指定が優先されます。

```text
--model / openAgent({ model }) > FASTAGENT_MODEL > runtime layer defaults.model > fastagent.config.ts
```

会話セッション単位でも `sessions.create({ model })` または `POST /v1/invoke` から `model` や `thinkingLevel` を上書きできます。

## 組み込みプロバイダー

対応するプロバイダー API キーを `.env`（ローカル開発）または `openAgent({ secrets })`（本番）で供給します。

| プロバイダー | モデル指定例 | 認証情報 |
| --- | --- | --- |
| **Anthropic** | `anthropic/claude-opus-5-5` | `ANTHROPIC_API_KEY` |
| **OpenAI** | `openai/gpt-6.2-sol` | `OPENAI_API_KEY` |
| **Google Gemini** | `google/gemini-4-neon` | `GEMINI_API_KEY` |
| **DeepSeek** | `deepseek/deepseek-flash` *（DeepSeek V4.1 Flash）* | `DEEPSEEK_API_KEY` |
| **OpenRouter** | `openrouter/anthropic/claude-opus-5-5` | `OPENROUTER_API_KEY` |

利用可能な全 `provider/modelId` と有効な認証情報の確認には `fastagent models [filter]` を実行します。

> [!TIP]
> ローカルでは `fastagent login`、本番では `fastagent login --remote <name>` または `connectAuth()` を使うと、OAuth や API キーを暗号化された永続ストレージへ安全に登録できます。

## カスタム・プライベートゲートウェイ（Ollama、vLLM、LiteLLM）

`fastagent.config.ts` で `defineOpenAICompatibleProvider()` を使えば任意の OpenAI 互換エンドポイントを登録できます。シークレットを要するゲートウェイは [`needs()`](secrets.md) でラップします。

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

API キー不要のローカル Ollama 開発では `needs()` を省き、`baseUrl` に `http://127.0.0.1:11434/v1` を指定してください。

## 差し替え可能なランタイムハーネス

デフォルトでは永続 Pi ランタイム（`harness: "pi-durable"`）を使用します。DeepSeek のネイティブハーネスで動かす場合は `@fastagent-sh/harness-dsh` をインストールし、`--harness dsh` または `harness: "dsh"` を指定してください。両ハーネスで Agent API・HITL・サンドボックス・`codemode` の挙動は完全に一致します。

## 次のステップ

- API キー管理とライブローテーションは [シークレットとコンテキストレイヤー](secrets.md) を参照してください。
- トークン数やセッションごとのコスト計測は [オブザーバビリティと OpenTelemetry](observability.md) を確認してください。
- 全設定キーは [設定ガイド](configuration.md) を参照してください。
