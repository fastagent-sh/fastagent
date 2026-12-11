---
title: 常駐エージェント ベンチマークとコストモデル
description: "FastAgent の再現可能な起動レイテンシ、500 テナント PostgreSQL 密度、午前 9 時同時ウェイクストーム、HITL 一時停止・再開、Brain-vs-Hands TCO ベンチマーク。"
status: current
---

# 常駐エージェント ベンチマークとコストモデル

[← ドキュメント](README.md) · [English](../benchmarks.md) · [简体中文](../zh-CN/benchmarks.md) · **日本語**

常駐（Always-On / 永続）エージェントは **実時間の 95% 以上をスリープ状態**、または上流 LLM の応答待ちや遅延された人間承認の待機に費やします。FastAgent は [Anthropic の *Building Always-On Agents*](https://claude.com/resources/articles/building-always-on-agents) および [LangChain の *Building Persistent Agents*](https://www.langchain.com/blog/building-persistent-agents) で述べられている **Brain vs. Hands** 分離を採用しています。軽量で高密度なコントロールプレーン（`openAgent()`）を共有 PostgreSQL プール上で多重化し、信頼できないコードを実行する数秒間だけ課金される隔離クラウドサンドボックス（`SandboxProvider`）を組み合わせます。

このページの数値はすべて密閉環境（外部ネットワークなし、ゼロ依存のインメモリ擬似モデルプロバイダー）で実測されており、1 コマンドで手元のマシン上で再現できます。

## ローカルでの再現手順

```bash
# 1. パッケージをビルド
npm run build

# 2. 高速コールドスタート＆10 テナント スモークベンチマーク（SQLite、約 3 秒）
npm run bench -- --budget

# 3. SQLite 上でのフル Always-On ベンチマーク（500 テナント、100 同時実行、100 HITL 待機）
npm run bench:always-on

# 4. PostgreSQL 18 に対するフル Always-On ベンチマーク（使い捨てスキーマ内で実行し自動クリーンアップ）
docker run -d --name fa-pg -e POSTGRES_PASSWORD=fastagent -p 55432:5432 postgres:18
npm run bench:always-on -- --postgres postgres://postgres:fastagent@127.0.0.1:55432/postgres
docker rm -f fa-pg
```

`--json` または `--out report.json` を渡すと機械可読 JSON をエクスポートできます（グラフやコスト計算ツール向け）。

---

## 計測環境

- **FastAgent：** `0.43.1`（`dist/` Rolldown コード分割 ESM ビルド）
- **ランタイム：** Node.js `v26.14.0`（`darwin/arm64`、Apple Silicon）
- **データベース：** ローカル Docker `postgres:18`（ループバック `~0 ms` RTT、共有プール `max: 10`、隔離された使い捨てスキーマ）および組み込み `node:sqlite` WAL
- **計測範囲：** **FastAgent ランタイムとストレージのオーバーヘッドのみ**（どのランタイムでも同一となる上流 LLM の初回トークン時間とトークン課金は除外）。

---

## 1. 起動レイテンシ（イベント -> レディ）

新規 Node プロセス 5 回の中央値（`--expose-gc` なし、重複 `pi-ai` インポートなし）：

| パス | 中央値レイテンシ | プロセス RSS | 計測内容 |
| --- | ---: | ---: | --- |
| コールド・プロセス内起動（事前ウォーム読み取り専用 `NODE_COMPILE_CACHE`） | **82.4–82.6 ms** | **49.1 MB** | 新規 Node プロセス：`import` -> `openAgent()` -> `serve()` -> `service.fetch(/v1/agent)` `200` |
| コールド TCP HTTP 起動（事前ウォーム読み取り専用 `NODE_COMPILE_CACHE`） | **101.7–118.0 ms** | **52.7–53.0 MB** | 上記コールドパス + `service.listen(0)` TCP バインド + 実 `fetch()` `GET /v1/agent` `200` |
| コールド・プロセス内起動（コンパイルキャッシュなし） | **115.6–119.4 ms** | **62.3–62.6 MB** | `NODE_DISABLE_COMPILE_CACHE=1` でのプロセス内パス |
| コールド TCP HTTP 起動（コンパイルキャッシュなし） | **133.7–133.9 ms** | **66.7 MB** | `NODE_DISABLE_COMPILE_CACHE=1` でのフル TCP HTTP パス |
| ウォームプールへのテナントマウント（`openAgent()`、SQLite） | **2.7 ms**（P95: 4.2 ms） | — | 稼働中ホスト内での新規テナントマウント |
| ウォームプールへのテナントマウント（`openAgent()`、PostgreSQL） | **27.7 ms**（P95: 36.7 ms） | — | シングルライター Postgres リース取得とテナントオープン |

---

## 2. 午前 9 時ウェイクストームと 500 テナント密度（実 PostgreSQL 18）

単一の Node.js プロセスが 1 つのコンパイル済み定義と 1 つの `openPostgresDatabase(url, { max: 10 })` 接続プールを共有し、**1 -> 500 の独立した Always-On エージェントテナント** をマウント（ルートディレクトリなし、ローカルディスクゼロ）：

| マウント済み待機テナント数 | 安定時 RSS | テナントあたり増分 RSS | V8 ヒープ | テナントあたり増分ヒープ | PG プール接続数 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 56.9 MB | baseline | 16.9 MB | baseline | 1 / 10 |
| 10 | 66.8 MB | 1.11 MB | 20.9 MB | 0.44 MB | 1 / 10 |
| 100 | 116.2 MB | 0.60 MB | 40.7 MB | 0.24 MB | 1 / 10 |
| 250 | 172.6 MB | 0.47 MB | 72.6 MB | 0.22 MB | 1 / 10 |
| **500** | **238.3 MB** | **0.36 MB** | **125.8 MB** | **0.22 MB** | **1 / 10**（アイドル） |

単一の **512 MB** コンテナで **500 の待機中 Always-On テナント**（安定時 `238.3 MB`）を保持でき、下記の 100 並列同時ウェイクストーム中でも **強制 GC なしのピーク RSS は `287.7 MB`** に収まり、220 MB 以上の余裕が残ります。

### 午前 9 時同時ストーム計測（100 並列実行、500 ms 分割非同期 LLM 待機）

**3 重同時重複 Webhook リトライ**（同一 `idempotencyKey`）10 グループと、**同一テナント連投**（`whenBusy: "queue"`）10 ペアを含みます。

| メトリクス | PostgreSQL 18（`max: 10`、ループバック） | SQLite WAL |
| --- | ---: | ---: |
| ストーム中ピーク RSS（強制 GC なし） | **287.7 MB**（ヒープ 187.3 MB） | 450.6 MB（ヒープ 169.0 MB） |
| イベントループ遅延（P95 / P99） | **11.1 ms / 12.2 ms** | 13.6 ms / 16.8 ms |
| 100 並列ストームのランタイムオーバーヘッド（P50 / P95）\* | **997.7 ms / 1,083.3 ms** | 364.6 ms / 443.7 ms |
| PostgreSQL プール最大接続数 | **10 / 10**（厳密に上限遵守） | n/a |
| アイドル時のバッチリース更新負荷（全 500 テナント、16 秒窓） | **0.13 queries/s**（`2` クエリ / `1,000` リース行更新） | 0（ローカルロック） |
| 10x3 重複 Webhook リトライ下での重複実行数 | **0** | **0** |
| 100 サイクルのテナント開閉（`open -> turn -> close`）GC 後ヒープ増分 | **+2.01 MB**（横ばい） | **+2.19 MB**（横ばい） |

*\* ループバック Docker Postgres（`~0 ms` RTT）での実測値。10 接続を共有する 100 並列ツール呼び出しターン下でも、各 `pi-durable` ターンはクラッシュ安全のため細粒度チェックポイントをコミットします（各コミットは `#1294` で 1 読み取り + 1 writable CTE に統合済み）。マネージドクラウド PostgreSQL（`1–4 ms` RTT）では共有プールを `max: 20–30` 程度に設定してください。さらなるターン単位チェックポイント統合は [issue #1293](https://github.com/fastagent-sh/fastagent/issues/1293) で追跡しています。*

---

## 3. 遅延承認（HITL）のパークとコールド再開

**100 セッション** を `awaiting_approval` 状態でパーク（ツール早期実行 `0` 件を検証）し、プロセスを完全終了した後、新規プロセスをコールド起動（独立した 3 回の再開の中央値）して `verifyApproval` を実行し、一時停止中のツール呼び出しを完了まで再開、さらに同一 `idempotencyKey` の解決呼び出しを再送した結果：

| メトリクス | PostgreSQL 18 | SQLite WAL |
| --- | ---: | ---: |
| 100 件の承認待機中（数時間〜数日）の常駐コンピュート RAM | **0 MB** | **0 MB** |
| コールドプロセス起動 + `verifyApproval` + ツール再開（1 セッション、100 セッション DB） | **301.8 ms**（70.3 MB RSS） | **102.1 ms**（60.8 MB RSS） |
| 再起動と冪等リプレイをまたいだツール呼び出しの欠損・重複 | **0** | **0** |

---

## 4. 参考「Brain vs. Hands」月額インフラコストモデル

上記セクション 1〜3 は直接の実測値です。下表は **非 LLM ホスティングインフラのみ**（30 日/月、USD）を推計する **パラメータ化・編集可能なリファレンスモデル**（`scripts/bench-always-on.mjs` の `computeBrainVsHandsCostModel()`）です。

**前提条件とスコープ：**
- **高ボリュームでは LLM トークン費が支配的：** 月 30 万〜60 万ターン規模では上流 LLM API 課金がどのアーキテクチャでもインフラ費を大きく上回ります。本モデルはホスティング層のみを切り出して比較します。
- **「Whole-Agent MicroVM」と FastAgent の違い：** FastAgent もコード実行には隔離クラウド MicroVM / サンドボックス（Modal、E2B、Vercel、Cloudflare）を使います。違いは、メッセージ・LLM ストリーム・承認を待つ軽量コントロールプレーンを共有ホスト上に多重化し、**コードが実際に走る数秒間だけ** サンドボックスへ課金する点にあります（LLM 応答待ちや対話セッション keepalive 中ずっと 1 GB MicroVM を生かし続けません）。
- **調整可能な AgentCore keepalive：** AWS Bedrock AgentCore のデフォルト `IdleRuntimeSessionTimeout` は 15 分（`900 s`）であり、下表の対話セッションにはこの値を使用しています。最小 `60 s` まで短縮可能です（短い窓を比較する場合は `computeBrainVsHandsCostModel()` に `{ agentCoreInteractiveKeepAliveMinutes }` を渡してください）。
- **同一条件の永続ストレージ：** 停止したサーバーレス MicroVM はローカル RAM とディスクを破棄するため、永続セッションやセッション横断メモリには外部ストレージが不可欠です。FastAgent 列と Whole-Agent MicroVM 列の双方に **同一の書き込み規模に応じたマネージド PostgreSQL ティア（`$35` / `$75` / `$150/月`）** を含めています（イベント単位課金のマネージドメモリより安価）。永続セッションが一切不要なバッチジョブであれば、ステートレス MicroVM はコンピュート分のみ（下表の `$14.62/月`）となります。
- **マルチレプリカのルーティングと CPU サイズ：** 共有 PostgreSQL 上で 2 台以上の HA FastAgent レプリカを動かす場合、連続ターンがアクティブなリース保持者へ直接届くようテナント親和性ルーティング（コンシステントハッシュや `Fly-Replay`）を想定しています。数千テナント同時の Cron バーストでは共有 vCPU ではなく専用 CPU ティアへ引き上げてください。
- **不自然な比較を除外：** サンドボックス不要のカスタマーサポート用途ではテナントごとに 1 コンテナを立てないため、専用コンテナ列は `n/a` としています。
- **全継続コストを計上：** FastAgent 合計には **HA 2 レプリカ**、**マネージド PostgreSQL**、**秒単位課金の Modal Sandboxes（Starter 基本料 `$0`）** をすべて含めています。*（E2B Pro で無料枠 10 並列を超える場合はプラットフォーム料金 `$150/月` を加算してください。）*

| Always-On ワークロードプリセット | FastAgent: 共有 Brain + オンデマンド Sandbox（+ Postgres） | セッション別 MicroVM にエージェント全体（+ Postgres、AWS AgentCore v2） | テナント別常時稼働専用コンテナ（256 MB） |
| --- | --- | --- | ---: |
| **個人向け常駐ワークスペースエージェント**<br>1,000 ユーザー · 10 ターン/日（5 ターン/セッション） · 30% × 15秒サンドボックス · 15分対話 keepalive | **$124 / 月**<br>*(HA brain×2 $13.40 + Postgres $75 + Modal sandbox $35.61)* | **$389 / 月**<br>*(MicroVM $314.28 + Postgres $75)* | $2,190 / 月 |
| **カスタマーサポート＆返金エージェント**<br>1,000 マーチャント · 20 ターン/日（5 ターン/セッション） · サンドボックス 0% · 15分対話 keepalive | **$163 / 月**<br>*(HA brain×2 $13.40 + Postgres $150 + sandbox $0)* | **$667 / 月**<br>*(MicroVM $516.65 + Postgres $150)* | n/a *（テナント別コンテナ構成は非現実的）* |
| **オンコール障害対応＆PR チームメイト**<br>200 リポジトリ · 15 ターン/日（5 ターン/セッション） · 50% × 20秒サンドボックス · 15分対話 keepalive | **$66 / 月**<br>*(HA brain×2 $7.38 + Postgres $35 + Modal sandbox $23.74)* | **$150 / 月**<br>*(MicroVM $114.65 + Postgres $35)* | $438 / 月 |
| **定期リサーチ＆レポートエージェント**<br>2,000 チーム · 4 ターン/日（2 ターン/セッション、午前 9 時 Cron） · 10% × 10秒サンドボックス · **0分バッチ停止** | **$108 / 月**<br>*(HA brain×2 $26.80 + Postgres $75 + Modal sandbox $6.33)* | **$90 / 月**<br>*(MicroVM $14.62 + Postgres $75)* | $4,380 / 月 |

### 公開価格ソース（2026-12 時点）
- **コンテナコンピュート（HA brain およびテナント別ベースライン）：** [Fly.io Resource Pricing](https://docs.fly.io/about/pricing)（最安リージョン `iad`、30 日定価：`shared-cpu-1x` 256 MB `$2.19/月`、512 MB `$3.69/月`、1 GB `$6.70/月`。FastAgent 列は HA ローリングデプロイ用に **2 レプリカ** を計上）。
- **セッション別 MicroVM ベースライン：** [AWS Bedrock AgentCore Pricing](https://aws.amazon.com/bedrock/agentcore/pricing/)（v2 従量課金：オーケストレーションおよびコード実行中のアクティブ CPU `$0.1276/vCPU-hr` + LLM 待機・コード実行・対話セッションあたり 15 分のアイドル keepalive 中のメモリ `$0.0169/GB-hr`。バッチ終了時にセッションを明示停止する場合は `0m`）。
- **オンデマンドコードサンドボックス：** [Modal Sandboxes Pricing](https://modal.com/products/sandboxes)（Starter 基本料 `$0/月`。アクティブ単価 `$0.1419/core-hr` [0.5 core = 1 vCPU] + `$0.0240/GiB-hr` = 1 vCPU / 1 GiB あたり `$0.00002638/s`）。
- **マネージド PostgreSQL：** 月間書き込み・ストレージ量に応じたサイズ（≤10 万ターン `$35/月`、≤30 万ターン `$75/月`、>30 万ターン `$150/月`）。FastAgent 合計に明示計上（既存アプリ Postgres を共有する場合は増分 `$0`）。

---

## トレードオフと本パターンが不要なケース

- **コントロールプレーンを共有せず毎ターン信頼できないコードを実行する場合：** FastAgent にクラウド `SandboxProvider`（`e2b`、`modal`、`vercel`、`cloudflare`）を組み合わせることで、信頼できるコントロールプレーンは多重化したまま全シェル・ファイル操作を隔離 VM で実行できます。
- **既存エンドポイント内でステートレスな単発 LLM 呼び出しだけが必要な場合：** 永続エージェントランタイムよりプロバイダー SDK を直接呼ぶ方がシンプルです。FastAgent が真価を発揮するのは、マルチステップ永続化、日またぎ HITL 停止、再開可能 SSE、Webhook 冪等性、マルチテナント分離が必要になった時点です。

## 次のステップ

- 共有 PostgreSQL プールとマルチテナントキャッシュの構成は [組み込みガイド](embedding.md) と [セッション・メモリ・ストレージ](sessions-and-storage.md) を参照してください。
- 信頼できないコード実行を秒単位課金のクラウドサンドボックスへ委譲するには [サンドボックスと分離](sandboxes.md) を確認してください。
- ステートレスコンテナやゼロスケール運用は [デプロイガイド](deploy.md) を参照してください。
