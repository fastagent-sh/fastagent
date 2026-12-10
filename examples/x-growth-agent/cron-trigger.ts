/**
 * Scheduled 24/7 cloud trigger for `x-growth-agent` (GitHub Actions cron, Render Cron, Fly scheduled machine, etc.).
 * Wakes the sleeping Fly.io / Docker FastAgent deployment via `POST /v1/invoke` with a deterministic slot
 * `conversation` and `idempotencyKey`, and posts parked drafts + radar briefs to Slack (`SLACK_WEBHOOK_URL`).
 *
 * Usage:
 *   FASTAGENT_URL=https://fastagent-x-growth.fly.dev FASTAGENT_KEY=... \
 *   SLACK_WEBHOOK_URL=https://hooks.slack.com/services/... \
 *   X_HANDLE=fastagent_sh X_WATCHLIST="restatedev,CloudflareDev,e2b_dev,triggerdotdev" \
 *   X_TOPICS="durable AI agents, TypeScript AI agents" GITHUB_REPO="fastagent-sh/fastagent" \
 *   X_QUEUE_DRAFT=1 node cron-trigger.ts
 */
import { connectAgent } from "@fastagent-sh/client";

const baseUrl = process.env.FASTAGENT_URL ?? "http://127.0.0.1:4310";
const apiKey = process.env.FASTAGENT_KEY;
const handle = (process.env.X_HANDLE ?? "fastagent_sh").replace(/^@/, "");
const focus = process.env.X_FOCUS?.trim() ?? "";
const githubRepo = process.env.GITHUB_REPO ?? "fastagent-sh/fastagent";
const queueDraft = process.env.X_QUEUE_DRAFT === "1";
const slackWebhookUrl = process.env.SLACK_WEBHOOK_URL?.trim();

const today = new Date().toISOString().slice(0, 10);
const slot = process.env.X_CRON_SLOT ?? `h${String(new Date().getUTCHours()).padStart(2, "0")}`;
const agent = connectAgent(baseUrl, apiKey ? { apiKey } : {});

const baseBrief = `/radar handle=@${handle}${focus ? ` | focus=${focus}` : ""} | github=${githubRepo}`;
const prompt = queueDraft
  ? `${baseBrief}\n\nAfter the brief, pick the single highest-leverage action (prefer a fresh high-view technical reply using replyToTweetId after reading its thread via x_get_thread, or a Build-in-Public post if no fresh reply target exists) and call x_publish_post so it parks at $0 idle for growth-editor approval.`
  : baseBrief;

function assertSlackWebhookUrl(raw: string): string {
  const parsed = new URL(raw);
  const isLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  const isSlackHost = parsed.hostname === "hooks.slack.com" || parsed.hostname === "hooks.slack-gov.com";
  if (parsed.protocol === "https:" && isSlackHost) return parsed.toString();
  if (parsed.protocol === "http:" && isLoopback) return parsed.toString();
  throw new Error(`SLACK_WEBHOOK_URL must be an https://hooks.slack.com/ URL (got ${parsed.origin})`);
}

async function notifySlack(blocks: readonly Record<string, unknown>[], fallbackText: string): Promise<void> {
  if (!slackWebhookUrl) return;
  const target = assertSlackWebhookUrl(slackWebhookUrl);
  const res = await fetch(target, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: fallbackText, blocks }),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`Slack webhook returned HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function escapeSlackMrkdwn(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function buildXIntentUrl(text: string, replyToTweetId?: string, quoteTweetId?: string): string {
  const url = new URL("https://x.com/intent/tweet");
  url.searchParams.set("text", quoteTweetId ? `${text}\nhttps://x.com/i/status/${quoteTweetId}` : text);
  if (replyToTweetId) url.searchParams.set("in_reply_to", replyToTweetId);
  return url.toString();
}

let message = await agent.invoke(
  {
    conversation: `x-radar:${handle}:${today}:${slot}`,
    content: prompt,
    idempotencyKey: `x-radar-${handle}-${today}-${slot}`,
    metadata: { trigger: "cron", handle, date: today, slot },
  },
  { wait: 60 },
);
const deadline = Date.now() + 600_000;
while ((message.status === "running" || message.status === "queued") && Date.now() < deadline) {
  message = await agent.messages.get({ sessionId: message.sessionId, messageId: message.id }, { wait: 60 });
}

console.log(`session=${message.sessionId} message=${message.id} status=${message.status}`);

if (message.status === "completed") {
  const text = message.answer?.text ?? "(no text)";
  console.log(text);
  await notifySlack(
    [
      { type: "header", text: { type: "plain_text", text: `X Growth Radar · @${handle} (${today} ${slot})` } },
      { type: "section", text: { type: "mrkdwn", text: escapeSlackMrkdwn(truncate(text, 2800)) } },
    ],
    `X Growth Radar for @${handle} (${today} ${slot})`,
  );
} else if (message.status === "awaiting_approval") {
  const session = await agent.sessions.get(message.sessionId);
  const interrupts = session.interrupts ?? [];
  if (interrupts.length === 0) {
    console.log("No pending interrupts remain (already resolved).");
  } else {
    console.log("Paused at $0 idle awaiting growth-editor approval:");
    const keyFlag = apiKey ? ' --key "$FASTAGENT_KEY"' : "";
    const slackBlocks: Record<string, unknown>[] = [
      { type: "header", text: { type: "plain_text", text: `⏸ X Draft Ready for Approval · @${handle}` } },
    ];

    for (const intr of interrupts) {
      const args = (intr.kind === "approval" ? intr.args : undefined) as
        | { text?: string; replyToTweetId?: string; quoteTweetId?: string; scheduleAt?: string }
        | undefined;
      const approveCmd = `fastagent interrupt approve --url '${baseUrl}'${keyFlag} --session '${message.sessionId}' '${intr.id}'`;
      const denyCmd = `fastagent interrupt deny --url '${baseUrl}'${keyFlag} --session '${message.sessionId}' '${intr.id}' --reason "Skip today"`;
      const editCmd = `fastagent interrupt deny --url '${baseUrl}'${keyFlag} --session '${message.sessionId}' '${intr.id}' --reason "Edit to: <your revised copy>"`;

      console.log(`  interrupt=${intr.id} tool=${intr.toolName} summary=${intr.summary}`);
      console.log(`  approve: ${approveCmd}`);
      console.log(`  deny:    ${denyCmd}`);

      const targetLink = args?.replyToTweetId
        ? `\n*Parent thread:* https://x.com/i/status/${args.replyToTweetId}`
        : args?.quoteTweetId
          ? `\n*Quoting:* https://x.com/i/status/${args.quoteTweetId}`
          : "";
      const draftText = args?.text ?? intr.summary;
      const safeDraft = escapeSlackMrkdwn(truncate(draftText, 1600)).replace(/\n/g, "\n>");
      const intentUrl = buildXIntentUrl(draftText, args?.replyToTweetId, args?.quoteTweetId);
      const intentLine =
        intentUrl.length <= 1200
          ? `\n*1-click post in X ($0 X API fee):* <${intentUrl}|Open pre-filled draft in X>`
          : "\n*1-click link omitted:* draft exceeds URL length cap — copy from above.";

      slackBlocks.push(
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `*Draft (${draftText.length} chars):*\n>${safeDraft}${targetLink}${intentLine}`,
          },
        },
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `*Approve & mark recorded (or auto-publish if X/Postiz vault enabled):*\n\`\`\`${approveCmd}\`\`\`\n*Edit wording & re-park:*\n\`\`\`${editCmd}\`\`\`\n*Skip:*\n\`\`\`${denyCmd}\`\`\``,
          },
        },
      );
    }

    await notifySlack(
      slackBlocks,
      `X draft awaiting growth-editor approval for @${handle} (session ${message.sessionId})`,
    );
  }
} else if (message.status === "failed") {
  const errMsg = `${message.error?.code ?? "unknown"}: ${message.error?.message ?? ""}`;
  console.error(`Radar run failed: ${errMsg}`);
  await notifySlack(
    [
      {
        type: "section",
        text: { type: "mrkdwn", text: `⚠️ *X Growth Radar failed* for @${handle}: \`${escapeSlackMrkdwn(truncate(errMsg, 500))}\`` },
      },
    ],
    `X Growth Radar failed for @${handle}: ${errMsg}`,
  );
  process.exitCode = 1;
} else {
  console.error(
    `Radar run did not settle within wait window (status=${message.status}); check session ${message.sessionId}.`,
  );
  process.exitCode = 1;
}
