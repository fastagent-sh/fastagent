---
title: CLI リファレンス
description: "fastagent CLI 完全リファレンス: ワークフロー別コマンド一覧、オプションフラグ、終了コード、スクリプト・コーディングエージェント向けの保証。"
status: current
---

# CLI リファレンス

[← ドキュメント](README.md) · [English](../cli.md) · [简体中文](../zh-CN/cli.md) · **日本語**

```bash
fastagent [-C <dir>] <command> [args] [options]
fastagent <command> --help     # コードから生成される正確なフラグと使用例を表示
```

## コマンド一覧

### 作成・開発・ビルド

| コマンド | 役割 |
| --- | --- |
| `init [dir]` | 新規エージェントを作成、既存エージェントディレクトリ（既定 `.`）を取り込み、または依存インストールを安全に再開（`--no-install` でスキップ） |
| `dev` | ライブリロード付きでエージェントをローカルサーブ（`--no-watch` でファイル監視を無効化） |
| `build` | 型チェックとコンパイルを実行し `dist/` へ出力（`--no-check`、`--json`） |
| `start` | コンパイル済み `dist/` を本番姿勢でサーブ（ビルド欠落や古いビルドは拒否） |
| `info` | 解決済みハーネス、サンドボックス（`--json` では `sandbox` モードと `sandboxProvider` バックエンド）、`codemode`、モデル、ツール、MCP サーバー、コマンド、シークレット、ストレージをローカルまたは `--remote` / `--url` から読み取り専用で確認（`--json`） |
| `models [search]` | 利用可能な `provider/modelId` 一覧を表示（`-g` で組み込みのみ、`--json`） |

### 呼び出し・認証・リモート管理

| コマンド | 役割 |
| --- | --- |
| `invoke [message]` | メッセージを 1 件送信（位置引数、`-`、またはパイプ `stdin`）、応答を `stdout` へストリーミングして終了（`--last`、`--session`、`--conversation`、`--url`、`--remote`、`--json`） |
| `interrupt list\|approve\|deny\|submit` | 保留中の HITL 承認・入力要求を一覧確認し、承認・拒否・JSON 入力を送信（`--session`、`--data <json\|->`、`--reason`、`--wait`、`--json`） |
| `session list\|export` | セッション一覧を表示、または認証情報を含まない `SessionSnapshot` JSON フィクスチャをローカルまたは `--url` / `--remote` からエクスポート（`-o <file>`、`--json`） |
| `login [provider]` | ローカル、グローバル（`-g`）、またはリモートデプロイ（`--url` / `--remote`）でモデルプロバイダーへサインイン。`--check` で準備状態（`ready`、`not_ready`、`invalid`）を報告 |
| `logout [provider]` | ローカル、グローバル（`-g`）、またはリモートデプロイ（`--url` / `--remote`）の保存済みプロバイダー認証情報を削除 |
| `remote list\|add\|remove\|default` | `~/.config/fastagent/remotes.json` の保存済みリモートエンドポイントを管理（[リモートとクライアント](remotes.md)） |

### デプロイ準備・検証

| コマンド | 役割 |
| --- | --- |
| `deploy init <target>` | コンテナ・プラットフォーム用設定ファイル（`docker`、`compose`、`fly`、`railway`、`--force`）を生成（[デプロイガイド](deploy.md)） |
| `deploy check` | エージェント定義が正常にロードでき、ビルドコンテキストにローカルシークレットや状態が漏洩しないことを検証する読み取り専用 CI ゲート（`--json`） |

## オプション一覧

グローバルオプション（`-C <dir>`、`-v`/`--version`）はコマンド名の前に、コマンドオプションは後に指定します。`-h`/`--help` はどの位置でも有効です。

| オプション | 対象コマンド | 用途 |
| --- | --- | --- |
| `-C <dir>` | 全コマンドの前 | `<dir>` で起動したかのように実行（プロジェクト CLI バージョン転送を含む） |
| `--model <provider/modelId>` | `dev`, `start`, `invoke`, `info` | モデル上書き（`--model` > `FASTAGENT_MODEL` > 設定ファイル） |
| `--harness <pi-durable\|dsh>` | `dev`, `start`, `invoke`, `interrupt`, `session`, `info` | ランタイムハーネス上書き（`--harness` > `FASTAGENT_HARNESS` > 設定 > `pi-durable`） |
| `--sandbox <spec>` | `dev`, `start`, `invoke`, `interrupt`, `session`, `info` | `pi-durable` / `dsh` 共通のサンドボックス設定：`off`（既定）、`workspace`、`read-only`、`local`、または `<provider>[:workspace\|read-only]`（例：`e2b`、`vercel:read-only`、`@fastagent-sh/fastagent/sandboxes/<name>` から遅延解決。`FASTAGENT_SANDBOX` でも指定可） |
| `--layer <path>` | `dev`, `start`, `invoke`, `interrupt`, `session`, `info` | コンテキストレイヤーディレクトリ（`SYSTEM.md`、`AGENTS.md`、`skills/`、`.mcp.json`、任意 `layer.json`）または JSON ファイル（複数回指定可、`FASTAGENT_LAYERS` の後に順に重ねる） |
| `--port <n>` | `dev`, `start` | HTTP ポート（`dev` 既定 `8787`、`start`：`--port` > `PORT` > `8787`） |
| `--protocols <list>` | `dev`, `start` | ステートレスプロトコルアダプターを直接マウント：`ui-stream`、`ag-ui`、`a2a`、`all`（`FASTAGENT_PROTOCOLS` でも指定可） |
| `--bind <addr>` | `dev`, `start` | バインド IP または `localhost`（`dev`: `127.0.0.1`、`start`: `0.0.0.0`） |
| `--root <dir>` | `dev`, `start`, `invoke`, `interrupt`, `session`, `info` | インスタンスルート上書き（`--root` > `FASTAGENT_ROOT` > `.fastagent/<mode>`） |
| `--name <name>` | `dev`, `start`, `invoke`, `interrupt`, `session`, `info` | インスタンス名上書き（`--name` > `FASTAGENT_NAME`） |
| `--env-file <file>` | `dev`, `start`, `invoke`, `interrupt`, `session`, `info`, `login`, `logout` | シークレット/環境値ファイルの上書き（既定 `.env`、存在必須） |
| `--session <id>` | `invoke`, `interrupt`, `remote add` | 既存セッション ID を継続（`invoke`）、割り込み対象を絞り込み（`interrupt`）、または保存済みリモートの既定セッション ID を設定（`remote add`） |
| `--last` | `invoke` | 直近更新されたセッションを継続（`--session`、`--conversation` と排他） |
| `--conversation <name>` | `invoke` | 呼び出し元指定の会話キーに対応するセッションを再利用・作成 |
| `--data <json\|->`, `--reason <text>`, `--wait <seconds>` | `interrupt` | JSON オブジェクト入力（`submit` では `-`/パイプ `stdin` も可）、任意の拒否理由（`deny`）、完了待機秒数（`approve`/`deny`/`submit`） |
| `--url <base>`, `--remote <name>`, `--key <key>` | `info`, `invoke`, `interrupt`, `session`, `login`, `logout`, `remote add`（`--key`） | ローカルディレクトリではなく稼働中デプロイを対象にする（または `remote add` で API キー / `$ENV_VAR` 参照を保存）。生の `--key` より `FASTAGENT_API_KEY` や `remotes.json` の `$ENV_VAR` を推奨 |
| `--default` | `remote add` | 追加・更新したリモートを `remotes.json` のデフォルトに設定 |
| `-g, --global` | `login`, `logout`, `models` | グローバル `~/.fastagent/auth.json` を対象（`login`/`logout`）、または組み込みモデルのみ一覧表示（`models`） |
| `--check` | `login` | サインインせずプロバイダー/モデルの認証準備状態のみ報告（`0`: ready、`1`: not_ready、`2`: invalid） |
| `--method <account\|api-key>` | `login` | サインイン方式を非対話で選択 |
| `--timeout <seconds>` | `login` | 対話サインインのタイムアウト秒数 |
| `--no-input` | `dev`, `start`, `invoke`, `login`, `logout` | 一切プロンプトせず、必須入力や対話認証が欠けていれば `exit 2` |
| `--json` | `info`, `models`, `invoke`, `interrupt`, `session list`, `login`, `build`, `deploy check`, `remote list` | 機械可読 JSON（`invoke` では NDJSON）を `stdout` へ出力 |

## 終了コード

| コード | 意味 |
| --- | --- |
| `0` | 成功（`--help`、`--version`、`login --check` の `ready` を含む） |
| `1` | 実行時失敗：`completed` 以外のメッセージ終了、オープン失敗、deploy check 失敗、設定不正、または `login --check` の `not_ready` |
| `2` | 使い方・非対話入力エラー：未知のコマンド/フラグ、不正・競合する引数、非対話モードでの選択欠落、または人間の端末操作が必要なステップ（HITL 停止を含む） |

## CLI 解決の仕組み

- **バージョン転送：** エージェントディレクトリ内では、グローバルインストール済みの `fastagent` がプロジェクト側にインストールされたバージョンへ自動委譲します。グローバルインストールしていない場合は `npm run dev`/`build`/`start` または `npx @fastagent-sh/fastagent <command>` を使用してください（`npx fastagent` は別パッケージのため実行しないでください）。
- **稼働中 `dev` サーバーの共有：** ローカルで `fastagent dev` が動いている場合、`fastagent invoke` は自動的にその Agent API 経由で通信するため、ロック競合なしにセッションを共有できます。
- **明示的なディレクトリ対象：** コマンドはカレントディレクトリ（または `-C <dir>`）で実行されます。エージェントのサブディレクトリ内で実行した場合は推測せず、エージェントルート名を明示して安全に拒否します。

## スクリプト・コーディングエージェント向けの保証

すべてのコマンドは CI スクリプトやコーディングエージェントのループで確実に動作するよう設計されています。

- **端末入力待ちでハングしない：** 選択が欠けている場合は正確なフラグ名を示して `exit 2` で終了します（`login --json` はコマンド付きの構造化 `need_choice` を出力）。
- **人間専用ステップは即座に返却：** OAuth ブラウザサインインは非対話実行をブロックしません。`login --json` は `need_user_action`、オーナー向け `terminal_command`、確認用 `check_command` を出力して `exit 2` で終了します。
- **シークレットを会話へ出さない：** 認証情報はオーナー自身の端末で入力するか、`.env` やホストのシークレットストアで管理します。
- **予測可能なストリーム分離：** 結果は `stdout` へ、進捗・セッションヒント・警告・エラーは `stderr` へ出力されます。

## 次のステップ

- 名前付き本番エンドポイント管理とリモートログインは [リモートとクライアント](remotes.md) を参照してください。
- CI への `fastagent info`・`build`・`deploy check` の組み込みは [パッケージング・配布・CI/CD](packaging-and-ci.md) を確認してください。
- 終了コードや環境トラブルの解決は [トラブルシューティング](troubleshooting.md) を参照してください。
