---
title: 部署指南
description: "沿着三条生产轨道部署 FastAgent：外置共享状态的无状态容器（Kubernetes / Cloud Run / ECS）、Scale-to-Zero 容器（Fly.io / Railway / Docker）以及 Amazon Bedrock AgentCore 隔离运行时。"
status: current
---

# 部署指南

[← 文档总览](README.md) · [English](../deploy.md) · **简体中文** · [日本語](../ja/deploy.md)

同一份编译后的 FastAgent 制品可按需部署至标准容器编排集群、Scale-to-Zero PaaS 平台或强合规 AWS 隔离运行时——对外统一暴露相同的 [Agent API](agent-api.md) 与防泄漏 CI 门禁。

## 选择生产部署轨道

| 部署轨道 | 适用场景 | 状态与文件系统 |
| --- | --- | --- |
| **[轨道 1：无状态 PostgreSQL 容器](#轨道-1无状态-postgresql-容器kubernetes-cloud-run-ecs)** | Kubernetes、Cloud Run、AWS ECS/Fargate、大规模容器集群 | `FASTAGENT_DATABASE_URL` + `FASTAGENT_NAME`；设置 `codingTools: false` 或使用[云端沙箱](sandboxes.md)时**无需挂载 `/data` 持久卷** |
| **[轨道 2：Scale-to-Zero 单实例容器](#轨道-2scale-to-zero-单实例容器flyio-railway-docker-compose)** | 后台运维、PR 审查、AI SRE、单机 VPS | Fly.io（`suspend`）、Railway（App Sleeping）、Docker 或 Compose（`/data` 卷或 PostgreSQL），通过 `POST /v1/invoke` 按需唤醒 |
| **[轨道 3：Amazon Bedrock AgentCore 微虚拟机](#轨道-3amazon-bedrock-agentcore-微虚拟机)** | 强合规企业环境（HIPAA、SOC 2、FedRAMP、IAM SigV4） | `@fastagent-sh/fastagent/agentcore` 会话级专属 MicroVM + PostgreSQL + `@fastagent-sh/client/agentcore` |

## 部署前 CI 防泄漏门禁（`fastagent deploy check`）

在构建或推送镜像前运行只读确定性门禁：

```bash
npx @fastagent-sh/fastagent info --json
npx @fastagent-sh/fastagent build --json
npx @fastagent-sh/fastagent deploy check --json   # 若 .env*、.fastagent/ 或 .state/ 可能进入构建上下文则以 exit 1 阻断
```

---

## 轨道 1：无状态 PostgreSQL 容器（Kubernetes / Cloud Run / ECS）

当会话存储在 PostgreSQL（`FASTAGENT_DATABASE_URL`）且禁用了本地编码工具（`codingTools: false`）或将其卸载至[云端 `SandboxProvider`](sandboxes.md#3-云端-microvm-沙箱fastagent-shfastagentsandboxes)（`FASTAGENT_SANDBOX=e2b` / `vercel` / `modal` / `opensandbox` / `cloudflare`）时，容器**完全无需挂载 `/data` 持久卷**：

```bash
fastagent deploy init docker
fastagent deploy check
docker build --pull -t my-agent:1.0.0 .

# 纯无状态运行（零磁盘卷挂载！）
docker run -d --name my-agent \
  -e FASTAGENT_DATABASE_URL="postgres://user:pass@pg.internal:5432/agents?sslmode=require" \
  -e FASTAGENT_NAME="billing-agent-prod" \
  -e FASTAGENT_API_KEY="$FASTAGENT_API_KEY" \
  -e ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY" \
  -p 8787:8787 \
  my-agent:1.0.0
```

- **滚动发布零脑裂：** Kubernetes / ECS 滚动替换期间，空闲旧副本会在下一心跳周期主动将 PostgreSQL 租约让渡给新副本，活跃轮次不会被强行打断。
- **本地工作区工具需挂载 `/data`：** 若开启了本地 `codingTools`（`sandbox: "off" | "workspace" | "read-only"`），即使配置了 `FASTAGENT_DATABASE_URL` 仍需挂载 `/data` 卷以持久化工作区文件。

---

## 轨道 2：Scale-to-Zero 单实例容器（Fly.io / Railway / Docker / Compose）

`fastagent deploy init <target>` 自动识别 Node 24 或 Bun 项目，一次性生成清晰可编辑的 `Dockerfile`、`.dockerignore` 以及 `fly.toml` / `compose.yml`。生成的容器镜像在构建期即完成运行时预热，缩容至零后约 100 ms 即可唤醒，基线内存低于 60 MB，开箱无需额外调优。

### Fly.io（`auto_stop_machines = "suspend"`）

```bash
fastagent deploy init fly
fastagent deploy check
fly launch --copy-config --ha=false --no-deploy
fly secrets set FASTAGENT_API_KEY="$(openssl rand -hex 32)" ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY"
fly deploy --ha=false
```

`fly.toml` 默认配置单实例（`--ha=false`）、`/data` 挂载卷、`GET /health` 探针以及 `min_machines_running = 0`（`suspend`）。当轮次进入 [HITL（人类在环）](human-in-the-loop.md)挂起状态时，HTTP 请求正常结束，机器自动休眠至 **$0 算力**，直到 `messages.resolve` 再次唤醒。

### Railway 与 Docker Compose

```bash
fastagent deploy init railway   # Railway（保持 1 副本，挂载 /data 或配置 FASTAGENT_DATABASE_URL，开启 App Sleeping）
fastagent deploy init compose && docker compose up -d --build
```

### 通过 Webhook 与外部定时任务按需唤醒

使用带 `Idempotency-Key` 与 `wait`（最长 `600` 秒）的 `POST /v1/invoke` 单次调用驱动定时任务或告警 Webhook：

```bash
curl -s https://my-agent.fly.dev/v1/invoke \
  -H "Authorization: Bearer $FASTAGENT_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: triage-$(date +%F-%H)" \
  -d '{"conversation": "ops-triage", "content": "/triage", "whenBusy": "steer", "wait": 300}'
```

---

## 轨道 3：Amazon Bedrock AgentCore 微虚拟机

在强合规 AWS 环境（HIPAA、SOC 2、FedRAMP、VPC PrivateLink、IAM SigV4）中，将编译后的 FastAgent 制品运行在按会话隔离的 **Amazon Bedrock AgentCore** MicroVM 内，主包与客户端保持零 AWS SDK 冗余依赖。

### 1. MicroVM 服务端入口（`@fastagent-sh/fastagent/agentcore`）

AgentCore 将每个 `runtimeSessionId` 路由至独立 MicroVM 的 `8080` 端口（`GET /ping` 根据 `agent.busy()` 返回 `Healthy` / `HealthyBusy`，以及 `POST /invocations`），配合 Aurora / RDS PostgreSQL 持久化状态：

```ts
// server.ts（运行在 AgentCore 容器镜像内）
import { openPostgresDatabase } from "@fastagent-sh/fastagent";
import { serveAgentCore } from "@fastagent-sh/fastagent/agentcore";
import agentDefinition from "./dist/index.js";

const db = openPostgresDatabase({ url: process.env.DATABASE_URL! }, { max: 5 });

await serveAgentCore(agentDefinition, {
  database: db,
  values: async () => ({
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY!,
  }),
});
```

*（如需自定义 HTTP 包装，可直接调用 `agentCoreHandler(definition, options)` 获取 `{ fetch, close }`。）*

### 2. IAM SigV4 客户端调用（`@fastagent-sh/client/agentcore`）

调用端安装 `@fastagent-sh/client` 与可选依赖 `@aws-sdk/client-bedrock-agentcore`，即可获得完整支持流式输出、`invoke`、HITL `messages.resolve` 及远程模型登录（`connectAgentCoreAuth`）的标准 `RemoteAgent`：

```bash
npm install @fastagent-sh/client @aws-sdk/client-bedrock-agentcore
```

```ts
import { connectAgentCore, connectAgentCoreAuth } from "@fastagent-sh/client/agentcore";

const connection = {
  runtimeArn: "arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/my-agent-rt",
  sessionId: "tenant-acme-workspace-prod-session-0001", // 33–256 位字母/数字/'-'/'_'
  qualifier: "prod",
};

const agent = connectAgentCore(connection);
const reply = await agent.invoke({ content: "Run compliance check" }, { wait: 120 });

const auth = connectAgentCoreAuth(connection);
const providers = await auth.providers();
```

---

## 远程运维与零停机密钥轮换

部署完成后，可通过 [`fastagent login --remote`](remotes.md#远程模型提供商认证) 远程配置模型凭据，或用 `FASTAGENT_API_KEY=new_key,old_key` 零停机轮换服务访问密钥：

```bash
fastagent remote add prod https://my-agent.example.com --key '$PROD_AGENT_KEY' --default
fastagent info --remote prod
fastagent invoke --remote prod "status check"
fastagent login openai-codex --remote prod
```

## 下一步

- 导出隐私安全的 OTLP 追踪并监控用量：[可观测性与 OpenTelemetry](observability.md)
- 远程运维线上实例与轮换提供商凭据：[远端与客户端](remotes.md)
- 排查 `/data` 挂载与容器部署问题：[故障排查](troubleshooting.md)
