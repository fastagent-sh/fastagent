---
title: Always-On Agent 基准测试与成本模型
description: "可一键复现的唤醒延迟、真实 PostgreSQL 500 租户密度、早 9 点并发唤醒风暴、HITL 零算力挂起恢复与 Brain vs. Hands 成本模型。"
status: current
---

# Always-On Agent 基准测试与成本模型

[English](../benchmarks.md) · **简体中文**

Always-On（持久化）Agent **超过 95% 的时间处于睡眠或等待状态**（等待模型回复或人工审批）。FastAgent 采用 [Anthropic《Building Always-On Agents》](https://claude.com/resources/articles/building-always-on-agents) 与 [LangChain《Building Persistent Agents》](https://www.langchain.com/blog/building-persistent-agents) 共同确立的 **Brain vs. Hands（控制面与执行面分离）** 架构：轻量的控制面（`openAgent()`）在共享 PostgreSQL 连接池之上高密度复用，仅在需要执行不可信代码时按秒调用隔离云沙箱（`SandboxProvider`）。

本页所有数据均在零外部网络、确定性本地环境实测得出，均可通过一条命令在本地复现。

## 一键本地复现

```bash
# 1. 构建工作区产物
npm run build

# 2. 冷启动与 10 租户快速回归基准（SQLite，约 3 秒）
npm run bench -- --budget

# 3. 完整 Always-On 基准（SQLite：500 租户、100 并发唤醒、100 挂起审批）
npm run bench:always-on

# 4. 针对一次性 PostgreSQL 18 测试容器运行完整 Always-On 基准（共享池 max: 10；会写入 bench_*/hitl_* 测试实例行）
docker run -d --name fa-pg -e POSTGRES_PASSWORD=fastagent -p 55432:5432 postgres:18
npm run bench:always-on -- --postgres postgres://postgres:fastagent@127.0.0.1:55432/postgres
docker rm -f fa-pg
```

传入 `--json` 或 `--out report.json` 可导出标准机器可读 JSON（可直接驱动图表与成本计算器）。

---

## 参考测试环境

- **FastAgent：** `0.43.1`（`dist/` Rolldown 代码分割 ESM 产物）
- **运行时：** Node.js `v26.14.0`（`darwin/arm64`，Apple Silicon）
- **数据库：** Docker `postgres:18`（共享池 `max: 10`）与内置 `node:sqlite` WAL
- **测量范围：** 仅统计 **FastAgent 运行时自身开销**（不包含各框架一致的上游 LLM 首字延迟与 Token 费用）。

---

## 1. 唤醒延迟（事件到来 -> 就绪响应）

| 路径 | 中位数耗时 | 稳态 RSS | 测量内容 |
| --- | ---: | ---: | --- |
| 冷容器唤醒（构建期预热只读 `NODE_COMPILE_CACHE`） | **82.8–87.1 ms** | **56.3 MB** | 全新 Node 进程：`import` -> `openAgent()` -> `serve()` -> `GET /v1/agent` `200` |
| 冷进程唤醒（无编译缓存） | **119.8–127.4 ms** | **68.0 MB** | 同路径、开启 `NODE_DISABLE_COMPILE_CACHE=1` |
| 热进程池挂载新租户（`openAgent()`，SQLite） | **3.2 ms**（P95：7.6 ms） | — | 已运行的多租户进程内打开新租户 |
| 热进程池挂载新租户（`openAgent()`，PostgreSQL） | **16.9 ms**（P95：21.9 ms） | — | 获取 PostgreSQL 单写租约并挂载新租户 |

---

## 2. 早 9 点并发唤醒风暴与 500 租户密度（真实 PostgreSQL 18）

单个 Node.js 进程通过 1 个共享 `openPostgresDatabase(url, { max: 10 })` 连接池挂载 **1 -> 500 个独立 Always-On 租户**（无本地磁盘状态）：

| 活跃租户数 | 总 RSS | 单租户边际 RSS | V8 Heap | 单租户边际 Heap | PG 连接池占用 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 59.6 MB | 基线 | 17.9 MB | 基线 | 1 / 10 |
| 10 | 68.6 MB | 1.00 MB | 21.8 MB | 0.44 MB | 1 / 10 |
| 100 | 118.3 MB | 0.59 MB | 42.0 MB | 0.24 MB | 1 / 10 |
| 250 | 173.9 MB | 0.46 MB | 74.4 MB | 0.23 MB | 1 / 10 |
| **500** | **238.0 MB** | **0.36 MB** | **128.5 MB** | **0.22 MB** | **1 / 10**（空闲） |

一台 **512 MB** 小规格容器即可承载 **500 个活跃 Always-On 租户**，且仍留有超过 270 MB 内存余量。

### 早 9 点并发风暴遥测（100 路并发，模拟 500 ms 异步 LLM 等待）

混合 10 组 **3 倍并发重复 Webhook 重试**（同 `idempotencyKey`）与 10 组 **同租户并发连发消息**（`whenBusy: "queue"`）：

| 指标 | PostgreSQL 18（`max: 10`） | SQLite WAL |
| --- | ---: | ---: |
| Event Loop 延迟（P95 / P99） | **11.2 ms / 12.7 ms** | 12.9 ms / 30.7 ms |
| 100 并发风暴运行时开销（P50 / P95）\* | 1,421.5 ms / 1,431.1 ms | 456.6 ms / 551.3 ms |
| PostgreSQL 峰值连接数 | **10 / 10**（严格封顶） | 不适用 |
| 500 租户空闲批量租约续约压力 | **总计 3.33 tx/s** | 0（本地文件锁） |
| 10×3 并发 Webhook 重试下的重复执行次数 | **0** | **0** |
| 100 轮租户频繁启停（`open -> turn -> close`）GC 后堆增量 | **+0.97 MB**（平坦无泄漏） | **+2.11 MB**（平坦） |

*\* 在 100 路并发工具调用共用 10 个 PostgreSQL 连接时，单轮 `pi-durable` 执行为保障崩溃恢复当前会提交约 45 个细粒度事务；进一步合并事务粒度的工作追踪在 [Issue #1293](https://github.com/fastagent-sh/fastagent/issues/1293)。*

---

## 3. 跨天人工审批（HITL）挂起与冷唤醒恢复

挂起 **100 个 `awaiting_approval` 会话**后彻底关闭进程，再冷启动全新进程执行 `verifyApproval` 复核并恢复被挂起的工具调用：

| 指标 | PostgreSQL 18 | SQLite WAL |
| --- | ---: | ---: |
| 100 个审批等待期间（数小时至数天）常驻计算内存 | **0 MB** | **0 MB** |
| 冷进程重启 + `verifyApproval` + 工具恢复完成耗时 | **321.9 ms**（71.1 MB RSS，含冷连 PG 与 100 会话恢复） | **110.4 ms**（66.7 MB RSS） |
| 重启期间丢失或重复执行的工具调用 | **0** | **0** |

---

## 4. “Brain vs. Hands” 月度基础设施参考成本模型

第 1–3 节均为直接物理实测；本节是由 `scripts/bench-always-on.mjs`（`computeBrainVsHandsCostModel()`）生成的**参数化可编辑参考模型**，仅估算**非 LLM 托管基础设施底座成本**（30 天，美元）。

**阅读边界与前提说明：**
- **高频场景下 LLM Token 费占绝对大头**：在月均 30–60 万轮的负载下，上游模型 API 费用远大于底层托管算力；本表仅对比各架构的非 LLM 基础设施底座。
- **为什么对比“整机式会话 MicroVM”：** FastAgent 同样用云端 MicroVM/沙箱（Modal、E2B、Vercel、Cloudflare）隔离执行代码；区别在于 FastAgent 把轻量的控制面（等消息、等 LLM、等审批）抽出来共享复用，**仅在真正执行代码的那几秒才调用沙箱**，而“整机式会话 MicroVM”是把整个 Agent 进程都装进每会话独占的 1 GB MicroVM，导致等 LLM 和每会话 15 分钟交互保活窗口都在持续烧 MicroVM 内存费。
- **同等持久化前提（Apples-to-Apples）：** 停止后的 Serverless MicroVM 会清空内存与临时磁盘，要做持久化会话与跨运行记忆同样必须外接持久层。因此 FastAgent 与整机式 MicroVM 两列均计入**同等规格的托管 PostgreSQL（`$35` / `$75` / `$150/月`）**（比按事件计费的托管 Memory 更省钱）；若批处理任务完全不需要持久会话，则只需纯 MicroVM 算力（下表中的 `$14.62/月`）。
- **拒绝稻草人对比：** 无沙箱的客服场景在生产中不会按租户独占容器，故对应列标注为 `不适用`。
- **计齐全部真实固定与变动成本：** FastAgent 列包含 **双副本高可用容器**、**托管 PostgreSQL**，以及 **无月费底费的 Modal Sandboxes 按秒计费**（*若改用 E2B Pro 超过免费 10 并发上限，需另计 `$150/月` 平台订阅费*）。

| 典型 Always-On 业务场景 | FastAgent：共享控制面 + 按秒沙箱（+ Postgres） | 整机式会话 MicroVM（+ Postgres，AWS AgentCore v2） | 每租户独占常驻容器（256 MB） |
| --- | --- | --- | ---: |
| **个人专属工作区 Agent**<br>1,000 用户 · 日均 10 轮（5 轮/会话）· 30% × 15s 沙箱 · 交互式 15m 保活 | **$124 / 月**<br>*（双副本 HA 控制面 $13.40 + Postgres $75 + Modal 沙箱 $35.61）* | **$389 / 月**<br>*（MicroVM $314.28 + Postgres $75）* | $2,190 / 月 |
| **客服工单与退款处理 Agent**<br>1,000 商户 · 日均 20 轮（5 轮/会话）· 无沙箱 · 交互式 15m 保活 | **$163 / 月**<br>*（双副本 HA 控制面 $13.40 + Postgres $150 + 沙箱 $0）* | **$667 / 月**<br>*（MicroVM $516.65 + Postgres $150）* | 不适用*（生产不按每商户起独占容器）* |
| **告警排障与 PR 修复研发助手**<br>200 仓库 · 日均 15 轮（5 轮/会话）· 50% × 20s 沙箱 · 交互式 15m 保活 | **$66 / 月**<br>*（双副本 HA 控制面 $7.38 + Postgres $35 + Modal 沙箱 $23.74）* | **$150 / 月**<br>*（MicroVM $114.65 + Postgres $35）* | $438 / 月 |
| **定时调研与数据分析简报 Agent**<br>2,000 团队 · 日均 4 轮（2 轮/会话，早 9 点定时）· 10% × 10s 沙箱 · **批处理 0m 即关** | **$108 / 月**<br>*（双副本 HA 控制面 $26.80 + Postgres $75 + Modal 沙箱 $6.33）* | **$90 / 月**<br>*（MicroVM $14.62 + Postgres $75）* | $4,380 / 月 |

### 公开定价来源（采样时间：2026-12）
- **容器算力（双副本 HA 控制面与单租户基线）：** [Fly.io Resource Pricing](https://docs.fly.io/about/pricing)（`iad` 最低区精确 30 天目录价：`shared-cpu-1x` 256 MB `$2.19/月`、512 MB `$3.69/月`、1 GB `$6.70/月`；FastAgent 列默认按 **2 副本高可用** 计费）。
- **每会话 MicroVM 基线：** [AWS Bedrock AgentCore Pricing](https://aws.amazon.com/bedrock/agentcore/pricing/)（v2 按量计费：编排与代码执行期间的活跃 CPU `$0.1276/vCPU-hr` + 活跃等待 LLM、代码执行与交互式每会话 15 分钟保活内存 `$0.0169/GB-hr`，批处理任务按跑完主动关闭 `0m` 计费）。
- **按需代码沙箱：** [Modal Sandboxes Pricing](https://modal.com/products/sandboxes)（Starter `$0/月` 底费；按活跃资源计费 `$0.1419/core-hr` [0.5 核 = 1 vCPU] + `$0.0240/GiB-hr` = 1 vCPU / 1 GiB 约 `$0.00002638/秒`）。
- **托管 PostgreSQL：** 按月写入量与存储规模分档（≤10 万轮 `$35/月`、≤30 万轮 `$75/月`、>30 万轮 `$150/月`）显式计入 FastAgent 总账单（若复用现有应用数据库则无此增量费用）。

---

## 权衡与选型边界

- **高频不可信代码执行场景：** 搭配云端 `SandboxProvider`（`e2b`、`modal`、`vercel`、`cloudflare`），受信任的控制面保持高密度复用，高危 Shell 与文件操作在独立沙箱中按秒隔离运行，密钥永不进入沙箱。
- **单次无状态 LLM 调用场景：** 如果接口只需调一次大模型且无多步状态、无跨天审批、无断线重连需求，直接调用模型 SDK 更简单。
