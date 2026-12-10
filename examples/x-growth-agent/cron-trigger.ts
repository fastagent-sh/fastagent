/**
 * Scheduled 24/7 cloud trigger for `x-growth-agent` (GitHub Actions cron, Render Cron, Fly scheduled machine, etc.).
 * Wakes the sleeping FastAgent deployment via `POST /v1/invoke` with a deterministic daily `conversation` and
 * `idempotencyKey` so retries never double-run a sweep or double-queue a draft.
 *
 * Usage:
 *   FASTAGENT_URL=https://x-growth.example.com FASTAGENT_KEY=... \
 *   X_HANDLE=fastagent_sh X_TOPICS="durable AI agents, TypeScript MCP" \
 *   node cron-trigger.ts
 */
import { connectAgent } from "@fastagent-sh/client";

const baseUrl = process.env.FASTAGENT_URL ?? "http://127.0.0.1:4310";
const apiKey = process.env.FASTAGENT_KEY;
const handle = process.env.X_HANDLE ?? "fastagent_sh";
const topics = process.env.X_TOPICS ?? "durable AI agents, TypeScript MCP";
const queueDraft = process.env.X_QUEUE_DRAFT === "1";

const today = new Date().toISOString().slice(0, 10);
const slot = process.env.X_CRON_SLOT ?? "daily";
const agent = connectAgent(baseUrl, apiKey ? { apiKey } : {});

const prompt = queueDraft
  ? `/daily-radar @${handle} | topics: ${topics}\n\nAfter the brief, pick the strongest single post idea and call x_publish_post so it parks for growth-editor approval.`
  : `/daily-radar @${handle} | topics: ${topics}`;

const message = await agent.invoke(
  {
    conversation: `x-radar:${handle.replace(/^@/, "")}:${today}`,
    content: prompt,
    idempotencyKey: `x-radar-${handle.replace(/^@/, "")}-${today}-${slot}`,
    metadata: { trigger: "cron", handle, date: today, slot },
  },
  { wait: 90 },
);

console.log(`session=${message.sessionId} message=${message.id} status=${message.status}`);

if (message.status === "completed") {
  console.log(message.answer?.text ?? "(no text)");
} else if (message.status === "awaiting_approval") {
  const session = await agent.sessions.get(message.sessionId);
  console.log("Paused at $0 idle awaiting growth-editor approval:");
  for (const intr of session.interrupts ?? []) {
    console.log(`  interrupt=${intr.id} tool=${intr.toolName} summary=${intr.summary}`);
    const keyFlag = apiKey ? ' --key "$FASTAGENT_KEY"' : "";
    console.log(`  approve: fastagent interrupt approve --url ${baseUrl}${keyFlag} --session ${message.sessionId} ${intr.id}`);
    console.log(
      `  deny:    fastagent interrupt deny --url ${baseUrl}${keyFlag} --session ${message.sessionId} ${intr.id} --reason "Skip today"`,
    );
  }
} else if (message.status === "failed") {
  console.error(`Radar run failed: ${message.error?.code ?? "unknown"}: ${message.error?.message ?? ""}`);
  process.exitCode = 1;
}
