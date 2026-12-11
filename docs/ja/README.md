---
title: ドキュメント
description: "FastAgent ドキュメント: クイックスタート、ツールと codemode、モデル、セッション、HITL、サンドボックス、シークレット、MCP、組み込み、デプロイ、オブザーバビリティ、API リファレンス。"
status: current
---

# ドキュメント

[← FastAgent](../../README.ja.md) · [English](../README.md) · [简体中文](../zh-CN/README.md) · **日本語**

FastAgent は、バックエンドアプリケーションやクラウドサービス向けに、本番グレードの永続 AI エージェントを TypeScript で構築・配信するための基盤です。Human-in-the-Loop（HITL）、隔離サンドボックス、Agent Skills & MCP、再開可能なストリームを標準搭載し、既存アプリへの組み込み、HTTP 経由でのセルフホスト、クラウド上でのゼロスケール運用まで対応します。

## はじめに

| 目的 | ガイド |
| --- | --- |
| FastAgent が解決する課題、レイヤー構成、デプロイモデルの選び方を把握する | [製品概要](overview.md) |
| 5 分でスキャフォールド、実行、HITL 承認付きツールの追加、本番ビルドまで試す | [クイックスタート](quickstart.md) |
| コーディングエージェント（Claude Code、Codex、Cursor、Pi）に構築・検証手順を渡す | [FastAgent でエージェントを開発する](ai-start.md) |
| 本番想定のサンプル（`saas-copilot`、`github-repo-agent`、`x-growth-agent`）を見る | [サンプル集](../../examples/README.md) |

## コアコンセプト

| 目的 | ガイド |
| --- | --- |
| `SYSTEM.md`、`AGENTS.md`、段階的ロードの AAIF `skills/`、`/slash` プロンプトテンプレートを書く | [プロンプト・ルール・Agent Skills](prompts-and-skills.md) |
| 型付き TypeScript ツール（`defineTool`）と QuickJS-WASM `codemode` の読み取りバッチ実行を実装する | [ツールとツールバッチ実行（Codemode）](tools.md) |
| OpenAI、Anthropic、Gemini、DeepSeek、OpenRouter、Ollama、vLLM、カスタムゲートウェイを設定する | [モデルとプロバイダー](models.md) |
| ローカル `stdio` およびリモート Streamable HTTP MCP ツールサーバーに接続する | [MCP サーバー](mcp.md) |
| SQLite WAL や共有 PostgreSQL プールで会話を永続化し、フォークやコンパクションを行う | [セッション・メモリ・ストレージ](sessions-and-storage.md) |
| 影響の大きいツール呼び出しを待機 `$0` で一時停止し、再開前に権限を再検証する | [Human-in-the-Loop（HITL）ガバナンス](human-in-the-loop.md) |

## セキュリティと分離

| 目的 | ガイド |
| --- | --- |
| `SandboxProvider` 経由でローカル OS カーネルまたはクラウド MicroVM 内にファイル・シェルツールを隔離する | [サンドボックスと分離](sandboxes.md) |
| `needs()` でシークレットを分離し、`updateSecrets()` でライブローテーション、テナント `layers` を重ねる | [シークレットとコンテキストレイヤー](secrets.md) |

## 連携とサービング

| 目的 | ガイド |
| --- | --- |
| `POST /v1/invoke`、セッション、再開可能 SSE ストリーム、割り込み（interrupt）で FastAgent を呼び出す | [Agent API](agent-api.md) |
| Next.js、Hono、Express、Fastify へプロセス内組み込みし、認証と PostgreSQL プールを共有する | [組み込みガイド](embedding.md) |
| React `useChat()`、CopilotKit `AG-UI 1.0`（HITL 再開対応）、`A2A 1.0` メッシュと接続する | [フロントエンド・マルチエージェントプロトコル](protocols.md) |

## デプロイと運用

| 目的 | ガイド |
| --- | --- |
| バージョン付き npm パッケージ（`dist/`）をビルドし、ツールを単体テストし、CI/CD ゲートを組む | [パッケージング・配布・CI/CD](packaging-and-ci.md) |
| ステートレス Kubernetes/ECS コンテナ、Fly.io/Railway/Docker ゼロスケール、AWS AgentCore へデプロイする | [デプロイガイド](deploy.md) |
| 起動レイテンシ、500 テナント PostgreSQL 密度、ウェイクストーム、Brain-vs-Hands TCO を再現する | [ベンチマークとコストモデル](benchmarks.md) |
| プライバシー配慮済みの OpenTelemetry トレース、W3C `traceparent` 連携、ログ、利用量メトリクスを出力する | [オブザーバビリティと OpenTelemetry](observability.md) |
| 名前付き HTTP デプロイ先を登録し、リモートで割り込みを承認、CLI からプロバイダーへログインする | [リモートとクライアント](remotes.md) |

## リファレンス

| 目的 | ガイド |
| --- | --- |
| 疎結合レイヤー設計、差し替え可能ハーネス、シングルライター状態管理、セキュリティ境界を理解する | [技術アーキテクチャ](architecture.md) |
| `fastagent.config.ts` の全オプションと環境変数を参照する | [設定ガイド](configuration.md) |
| `fastagent` CLI の全コマンド、フラグ、終了コードを参照する | [CLI リファレンス](cli.md) |
| 全 4 npm パッケージと 20 個の TypeScript サブパスエントリーポイントを確認する | [API リファレンス](api-reference.md) |
| 全 `AgentError` コード、HTTP ステータス、リトライ可否、復旧アクションを参照する | [エラーコード](errors.md) |
| セットアップ、サンドボックス、HITL、リモート認証、コンテナデプロイの問題を解決する | [トラブルシューティング](troubleshooting.md) |
