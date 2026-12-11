---
title: オブザーバビリティと OpenTelemetry
description: "プライバシー配慮済みの OpenTelemetry GenAI トレース（W3C traceparent 相関）、構造化ログ、累計トークン・USD コストメトリクスを出力する。"
status: current
---

# オブザーバビリティと OpenTelemetry

[← ドキュメント](README.md) · [English](../observability.md) · [简体中文](../zh-CN/observability.md) · **日本語**

FastAgent は、すべてのランタイムハーネスにわたって **プライバシー配慮済み** の OpenTelemetry トレース、構造化ログ、累計コスト計測を標準搭載しており、テレメトリバックエンドへプロンプトやシークレットを漏洩しません。

## OpenTelemetry（OTLP/HTTP）を有効化

`OTEL_EXPORTER_OTLP_ENDPOINT`（または `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`）を設定すると、Honeycomb、Datadog、Grafana Tempo、Jaeger などの OpenTelemetry コレクターへ標準 OTLP/HTTP JSON スパンを送信します。

```bash
export OTEL_EXPORTER_OTLP_ENDPOINT="https://otel.example.com/v1/traces"
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer $OTEL_TOKEN"
export FASTAGENT_LOG_LEVEL="info"
npx @fastagent-sh/fastagent start ./dist
```

> [!NOTE]
> FastAgent の OTLP 計装は **デフォルトでプライバシー安全** です。スパンにはレイテンシ、ステータス、`gen_ai.*` トークン・コスト属性、W3C `traceparent` ID のみを出力し、生プロンプト本文、モデル応答、ツール引数、シークレット、`codemode` スクリプトソースは **一切送信しません**。

## エンドツーエンドの W3C `traceparent` 相関

受信リクエストの W3C `traceparent` ヘッダーを `POST /v1/invoke` または `openAgent()` 呼び出しへ転送してください。FastAgent はツール実行、MCP リクエスト、さらには数時間に及ぶ待機 `$0` の HITL 一時停止をまたいで `trace_id` を伝播させ、再開後のターンも元のトレースへ確実に紐づけます。

```bash
curl -X POST https://agent.example.com/v1/invoke \
  -H "Authorization: Bearer $FASTAGENT_API_KEY" \
  -H "traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" \
  -H "Idempotency-Key: inc:PD-8821" \
  -H "Content-Type: application/json" \
  -d '{"conversation":"inc:PD-8821","content":"Diagnose checkout 502 spike"}'
```

## 累計トークン・コスト集計

インスタンス全体の合計は `agent.usage()`（または `GET /v1/usage`）で取得でき、会話単位のトークン消費量とアクティブコンテキスト充填率は `session.usage` / `session.contextUsage` で確認できます。

```ts
const totals = await agent.usage();
const session = await agent.sessions.get(sessionId);
console.log(totals, session.usage, session.contextUsage);
```

## 構造化ログ

`FASTAGENT_LOG_LEVEL`（`debug` | `info` | `warn` | `error`）でログ詳細度を制御します。運用ログにはセッション ID、メッセージ ID、状態遷移、エラーコードが記録され、シークレットやユーザーコンテンツはマスクされます。

## 次のステップ

- 一般的なランタイムエラーの診断は [エラーコード](errors.md) と [トラブルシューティング](troubleshooting.md) を参照してください。
- Webhook リトライの安全な相関付けは [Agent API](agent-api.md) を確認してください。
- セキュリティ境界の詳細は [技術アーキテクチャ](architecture.md) を参照してください。
