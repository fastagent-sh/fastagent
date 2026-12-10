/**
 * Zero-dependency bidirectional Slack Bot bridge & reverse proxy for `x-growth-agent`.
 *
 * Runs `fastagent start` on loopback `127.0.0.1:4310` and listens on `0.0.0.0:$PORT` (default 8787):
 * - `GET /health` & `/v1/*`: proxies to local FastAgent Agent API (so `fastagent login --url`,
 *   `fastagent interrupt`, and `cron-trigger.ts` all work on the same Fly.io / Docker host).
 * - `POST /slack/events`: handles `@mentions` and DMs (`app_mention`, `message.im`) with HMAC-SHA256 verification.
 * - `POST /slack/commands`: handles `/radar`, `/reply`, `/ship`, `/post`, and `/audit` with instant ephemeral ACK.
 * - `POST /slack/interactions`: handles optional auto-publish `[Approve & Publish]` / `[Skip]` button clicks in-place.
 *
 * Non-builtin imports (`@fastagent-sh/client`) are loaded lazily so `:8787` binds immediately on cold wake.
 */
import { spawn } from "node:child_process";
import { createHmac, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { RemoteAgent } from "@fastagent-sh/client";
import { buildXIntentUrl } from "./src/duang.ts";

const PUBLIC_PORT = Number(process.env.PORT ?? 8787);
const INTERNAL_PORT = 4310;
const INTERNAL_URL = `http://127.0.0.1:${INTERNAL_PORT}`;
const API_KEY = process.env.FASTAGENT_API_KEY?.trim() || "";
const SLACK_BOT_TOKEN = process.env.SLACK_BOT_TOKEN?.trim() || "";
const SLACK_SIGNING_SECRET = process.env.SLACK_SIGNING_SECRET?.trim() || "";

const DEFAULT_HANDLE = (process.env.X_HANDLE ?? "fastagent_sh").replace(/^@/, "");
const DEFAULT_GITHUB_REPO = process.env.GITHUB_REPO ?? "fastagent-sh/fastagent";
const SLASH_COMMANDS = new Set(["/radar", "/reply", "/ship", "/post", "/audit"]);
const AUTO_PUBLISH =
  Boolean(process.env.POSTIZ_INTEGRATION_ID?.trim()) ||
  process.env.X_PUBLISH_TARGET?.trim().toLowerCase() === "x";
const RUN_WAIT_BUDGET_MS = 600_000;

const latestConvByChannel = new Map<string, string>();

// Strip channel-only Slack credentials before spawning the FastAgent runtime child process.
const agentEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith("SLACK_")),
);

const child = spawn(
  "./node_modules/.bin/fastagent",
  ["start", "--bind", "127.0.0.1", "--port", String(INTERNAL_PORT)],
  { stdio: "inherit", env: agentEnv },
);
child.on("exit", (code) => {
  console.error(`[slack-bridge] fastagent child exited with code ${code}`);
  process.exit(code ?? 1);
});

let agentReadyPromise: Promise<RemoteAgent> | undefined;

async function getAgent(): Promise<RemoteAgent> {
  if (!agentReadyPromise) {
    agentReadyPromise = (async () => {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        try {
          const r = await fetch(`${INTERNAL_URL}/health`, { signal: AbortSignal.timeout(1000) });
          if (r.ok) break;
        } catch {
          // still booting
        }
        await new Promise((res) => setTimeout(res, 200));
      }
      const { connectAgent } = await import("@fastagent-sh/client");
      return connectAgent(INTERNAL_URL, API_KEY ? { apiKey: API_KEY } : {});
    })().catch((err) => {
      agentReadyPromise = undefined;
      throw err;
    });
  }
  return agentReadyPromise;
}

function verifySlackSignature(rawBody: Buffer, headers: http.IncomingHttpHeaders): boolean {
  if (!SLACK_SIGNING_SECRET) return false;
  const ts = headers["x-slack-request-timestamp"];
  const sig = headers["x-slack-signature"];
  if (typeof ts !== "string" || typeof sig !== "string") return false;
  const age = Math.abs(Math.floor(Date.now() / 1000) - Number(ts));
  if (!Number.isFinite(age) || age > 300) return false;
  const expected = `v0=${createHmac("sha256", SLACK_SIGNING_SECRET).update(`v0:${ts}:`).update(rawBody).digest("hex")}`;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(sig, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function escapeMrkdwn(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Convert standard Markdown (headings, bold, links) to native Slack mrkdwn while preserving fenced code blocks. */
function markdownToSlackMrkdwn(md: string): string {
  const parts = md.split(/(```[\s\S]*?```)/g);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      const links: string[] = [];
      let s = part.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => {
        const token = `\u0000LINK${links.length}\u0000`;
        links.push(`<${url}|${escapeMrkdwn(label)}>`);
        return token;
      });
      s = escapeMrkdwn(s);
      s = s.replace(/^#{1,4}\s+(.+)$/gm, "*$1*");
      s = s.replace(/\*\*([^*\n]+)\*\*/g, "*$1*");
      s = s.replace(/^\s*[-*]\s+/gm, "• ");
      s = s.replace(/\u0000LINK(\d+)\u0000/g, (_m, i: string) => links[Number(i)] ?? "");
      return s;
    })
    .join("");
}

/** Convert Slack mrkdwn into section blocks, turning lines with x.com/intent/tweet links into native action buttons. */
function mrkdwnToBlocks(mrkdwn: string): Record<string, unknown>[] {
  const MAX_BLOCK = 2800;
  const blocks: Record<string, unknown>[] = [];
  let current = "";
  let btnSeq = 0;

  const flushSection = (): void => {
    const trimmed = current.trim();
    if (trimmed) {
      blocks.push({ type: "section", text: { type: "mrkdwn", text: trimmed } });
    }
    current = "";
  };

  for (const line of mrkdwn.split("\n")) {
    const intentMatch = line.match(/<(https:\/\/x\.com\/intent\/tweet\?[^|>]+)\|([^>]+)>/);
    if (intentMatch) {
      flushSection();
      const intentUrl = intentMatch[1] ?? "";
      const intentLabel = (intentMatch[2] ?? "Open in X").slice(0, 40);
      const elements: Record<string, unknown>[] = [];
      const threadMatch = line.match(/<(https:\/\/x\.com\/(?!intent\/)[^|>]+)\|([^>]+)>/);
      if (threadMatch && threadMatch[1] && threadMatch[1].length <= 2000) {
        elements.push({
          type: "button",
          text: { type: "plain_text", text: "View Thread" },
          url: threadMatch[1],
          action_id: `x_view_${++btnSeq}`,
        });
      }
      if (intentUrl && intentUrl.length <= 2000) {
        elements.push({
          type: "button",
          style: "primary",
          text: { type: "plain_text", text: intentLabel },
          url: intentUrl,
          action_id: `x_intent_${++btnSeq}`,
        });
      }
      if (elements.length > 0) {
        blocks.push({ type: "actions", elements });
        blocks.push({ type: "divider" });
      }
      continue;
    }

    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length > MAX_BLOCK) {
      flushSection();
      current = line.length > MAX_BLOCK ? truncate(line, MAX_BLOCK) : line;
    } else {
      current = candidate;
    }
  }
  flushSection();
  if (blocks.at(-1)?.type === "divider") blocks.pop();
  return blocks.slice(0, 40);
}

async function slackApi(method: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!SLACK_BOT_TOKEN) throw new Error("SLACK_BOT_TOKEN is not configured");
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${SLACK_BOT_TOKEN}`,
      "content-type": "application/json; charset=utf-8",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await res.json()) as Record<string, unknown>;
  if (!res.ok || json.ok !== true) {
    throw new Error(`Slack API ${method} failed: ${JSON.stringify(json).slice(0, 300)}`);
  }
  return json;
}

function assertSlackResponseUrl(raw: string): string {
  const parsed = new URL(raw);
  const okHost = parsed.hostname === "hooks.slack.com" || parsed.hostname === "hooks.slack-gov.com";
  if (parsed.protocol !== "https:" || !okHost) {
    throw new Error(`Refused non-Slack response_url origin: ${parsed.origin}`);
  }
  return parsed.toString();
}

async function postSlackReply(
  target: { channel?: string | undefined; threadTs?: string | undefined; responseUrl?: string | undefined },
  payload: { text: string; blocks?: Record<string, unknown>[] | undefined },
): Promise<void> {
  if (target.channel && SLACK_BOT_TOKEN) {
    try {
      await slackApi("chat.postMessage", {
        channel: target.channel,
        ...(target.threadTs ? { thread_ts: target.threadTs } : {}),
        text: payload.text,
        ...(payload.blocks ? { blocks: payload.blocks } : {}),
        unfurl_links: false,
        unfurl_media: false,
      });
      return;
    } catch (err) {
      if (!target.responseUrl) throw err;
    }
  }
  if (target.responseUrl) {
    const url = assertSlackResponseUrl(target.responseUrl);
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ response_type: "in_channel", ...payload }),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`Slack response_url returned HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
  }
}

function buildDraftCardBlocks(
  sessionId: string,
  interruptId: string,
  draftText: string,
  replyToTweetId?: string,
  quoteTweetId?: string,
): Record<string, unknown>[] {
  const safeDraft = escapeMrkdwn(truncate(draftText, 1600)).replace(/\n/g, "\n>");
  const parentLine = replyToTweetId
    ? `\n*Parent thread:* <https://x.com/i/status/${replyToTweetId}|View tweet on X>`
    : quoteTweetId
      ? `\n*Quoting:* <https://x.com/i/status/${quoteTweetId}|View tweet on X>`
      : "";
  const intentUrl = buildXIntentUrl(draftText, replyToTweetId, quoteTweetId);

  if (!AUTO_PUBLISH) {
    const blocks: Record<string, unknown>[] = [
      {
        type: "section",
        text: { type: "mrkdwn", text: `*Draft ready (${draftText.length} chars):*\n>${safeDraft}${parentLine}` },
      },
    ];
    if (intentUrl.length <= 1800) {
      blocks.push({
        type: "actions",
        elements: [
          {
            type: "button",
            style: "primary",
            text: { type: "plain_text", text: "Open in X" },
            url: intentUrl,
            action_id: "x_open_intent",
          },
        ],
      });
    }
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: 'Reply below anytime to tweak wording (e.g. "make it shorter").' }],
    });
    return blocks;
  }

  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*⏸ Draft ready for auto-publish approval (${draftText.length} chars):*\n>${safeDraft}${parentLine}`,
      },
    },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          style: "primary",
          text: { type: "plain_text", text: "Approve & Publish" },
          action_id: "x_approve",
          value: JSON.stringify({ sessionId, interruptId }),
        },
        {
          type: "button",
          style: "danger",
          text: { type: "plain_text", text: "Skip" },
          action_id: "x_deny",
          value: JSON.stringify({ sessionId, interruptId }),
        },
      ],
    },
    {
      type: "context",
      elements: [{ type: "mrkdwn", text: `Session \`${sessionId}\` · Will publish via Duang vault on approval.` }],
    },
  ];
}

async function runAndDeliver(
  conversation: string,
  content: string,
  idempotencyKey: string,
  metadata: Record<string, string>,
  target: { channel?: string | undefined; threadTs?: string | undefined; responseUrl?: string | undefined },
): Promise<void> {
  try {
    const agent = await getAgent();
    let message = await agent.invoke({ conversation, content, idempotencyKey, metadata }, { wait: 60 });
    const deadline = Date.now() + RUN_WAIT_BUDGET_MS;
    while ((message.status === "running" || message.status === "queued") && Date.now() < deadline) {
      message = await agent.messages.get({ sessionId: message.sessionId, messageId: message.id }, { wait: 60 });
    }

    if (message.status === "completed") {
      const answer = message.answer?.text?.trim() || "(done)";
      const mrkdwn = markdownToSlackMrkdwn(answer);
      await postSlackReply(target, {
        text: truncate(answer, 200),
        blocks: mrkdwnToBlocks(mrkdwn),
      });
    } else if (message.status === "awaiting_approval") {
      const session = await agent.sessions.get(message.sessionId);
      const interrupts = session.interrupts ?? [];
      for (const intr of interrupts) {
        const args = (intr.kind === "approval" ? intr.args : undefined) as
          | { text?: string; replyToTweetId?: string; quoteTweetId?: string }
          | undefined;
        const draftText = args?.text ?? intr.summary;
        await postSlackReply(target, {
          text: `Draft ready: ${truncate(draftText, 200)}`,
          blocks: buildDraftCardBlocks(message.sessionId, intr.id, draftText, args?.replyToTweetId, args?.quoteTweetId),
        });
        if (!AUTO_PUBLISH && intr.toolName === "x_publish_post") {
          void agent.messages
            .resolve(
              {
                sessionId: message.sessionId,
                interruptId: intr.id,
                resolution: { action: "approve" },
                responder: "slack:manual-card",
                idempotencyKey: `slack-manual-${intr.id}`,
              },
              { wait: 20 },
            )
            .catch((err) => console.error("[slack-bridge] auto-record manual draft failed:", err));
        }
      }
    } else if (message.status === "failed") {
      await postSlackReply(target, {
        text: `⚠️ Agent error: \`${message.error?.code ?? "failed"}\`: ${message.error?.message ?? ""}`,
      });
    } else {
      await postSlackReply(target, {
        text: `⏳ Request still running after 10m (status: \`${message.status}\`, session: \`${message.sessionId}\`).`,
      });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[slack-bridge] runAndDeliver error:", msg);
    await postSlackReply(target, { text: `⚠️ Failed to run request: ${truncate(msg, 400)}` }).catch(() => undefined);
  }
}

async function handleSlackEvent(eventId: string, event: Record<string, unknown>): Promise<void> {
  const channel = String(event.channel ?? "");
  const ts = String(event.ts ?? "");
  const isDm = event.channel_type === "im";
  const threadTs = isDm
    ? typeof event.thread_ts === "string"
      ? event.thread_ts
      : undefined
    : String(event.thread_ts ?? ts);
  const rawText = String(event.text ?? "")
    .replace(/<@[A-Z0-9]+>/g, "")
    .trim();
  if (!channel || !rawText) return;
  const firstWord = rawText.split(/\s+/)[0];
  if (isDm && firstWord && SLASH_COMMANDS.has(firstWord)) return;

  void slackApi("reactions.add", { channel, timestamp: ts, name: "eyes" }).catch(() => undefined);
  const conversation =
    isDm && !threadTs
      ? (latestConvByChannel.get(channel) ?? `slack:${channel}:dm`)
      : `slack:${channel}:${threadTs ?? "main"}`;
  await runAndDeliver(
    conversation,
    rawText,
    `slack-evt-${eventId}`,
    { channel, threadTs: threadTs ?? "", user: String(event.user ?? "") },
    { channel, threadTs },
  );
}

async function handleSlackCommand(params: URLSearchParams): Promise<void> {
  const command = (params.get("command") ?? "").trim();
  const argText = (params.get("text") ?? "").trim();
  const channel = params.get("channel_id") ?? "";
  const user = params.get("user_id") ?? "";
  const responseUrl = params.get("response_url") ?? "";
  const triggerId = params.get("trigger_id") ?? String(Date.now());

  let prompt: string;
  if (command === "/radar") {
    const focusPart = argText ? ` | focus=${argText}` : "";
    prompt = `/radar handle=@${DEFAULT_HANDLE}${focusPart} | github=${DEFAULT_GITHUB_REPO}`;
  } else if (command === "/reply") {
    prompt = `/reply ${argText || `Find the best recent mention or thread for @${DEFAULT_HANDLE} and draft 3 reply options`}`;
  } else if (command === "/ship") {
    prompt = `/ship ${argText || `repo=${DEFAULT_GITHUB_REPO} — inspect the latest merged PRs & releases and write 3 Build-in-Public / Changelog options`}`;
  } else if (command === "/post") {
    prompt = `/post ${argText || `Draft 3 sharp AI engineering discussion-starter posts for @${DEFAULT_HANDLE}`}`;
  } else if (command === "/audit") {
    prompt = `/audit @${(argText || DEFAULT_HANDLE).replace(/^@/, "")}`;
  } else {
    prompt = `${command} ${argText}`.trim();
  }

  const conversation = `slack-cmd:${channel || user}:${triggerId}`;
  if (channel) latestConvByChannel.set(channel, conversation);

  await runAndDeliver(
    conversation,
    prompt,
    `slack-cmd-${triggerId}`,
    { command, channel, user },
    { channel: channel || undefined, responseUrl: responseUrl || undefined },
  );
}

async function handleSlackInteraction(payload: Record<string, unknown>): Promise<void> {
  const actions = (payload.actions as readonly Record<string, unknown>[] | undefined) ?? [];
  const action = actions[0];
  if (!action) return;
  const actionId = String(action.action_id ?? "");
  if (actionId !== "x_approve" && actionId !== "x_deny") return;

  let parsed: { sessionId?: string; interruptId?: string };
  try {
    parsed = JSON.parse(String(action.value ?? "{}")) as { sessionId?: string; interruptId?: string };
  } catch {
    console.error("[slack-bridge] malformed interaction action.value");
    return;
  }
  if (!parsed.sessionId || !parsed.interruptId) return;

  const user = (payload.user as { id?: string } | undefined)?.id ?? "unknown";
  const channel = (payload.channel as { id?: string } | undefined)?.id ?? "";
  const messageObj = payload.message as
    | { ts?: string; thread_ts?: string; blocks?: readonly Record<string, unknown>[] }
    | undefined;
  const msgTs = messageObj?.ts ?? "";
  const responseUrl = typeof payload.response_url === "string" ? payload.response_url : "";
  const keptBlocks = (messageObj?.blocks ?? []).filter((b) => b.type !== "actions");

  const updateCard = async (statusLine: string): Promise<void> => {
    const updatedBlocks = [...keptBlocks, { type: "section", text: { type: "mrkdwn", text: statusLine } }];
    if (channel && msgTs && SLACK_BOT_TOKEN) {
      await slackApi("chat.update", {
        channel,
        ts: msgTs,
        text: statusLine,
        blocks: updatedBlocks,
      });
    } else if (responseUrl) {
      const url = assertSlackResponseUrl(responseUrl);
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ replace_original: true, text: statusLine, blocks: updatedBlocks }),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        throw new Error(`Slack response_url update returned HTTP ${res.status}`);
      }
    }
  };

  try {
    await updateCard(
      actionId === "x_approve" ? `⏳ Publishing / recording approval by <@${user}>...` : "⏳ Skipping draft...",
    ).catch(() => undefined);

    const agent = await getAgent();
    const resolved = await agent.messages.resolve(
      {
        sessionId: parsed.sessionId,
        interruptId: parsed.interruptId,
        resolution:
          actionId === "x_approve"
            ? { action: "approve" }
            : { action: "deny", reason: `Skipped in Slack by ${user}` },
        responder: `slack:${user}`,
        idempotencyKey: `slack-act-${actionId}-${parsed.interruptId}`,
      },
      { wait: 60 },
    );
    const statusLine =
      actionId === "x_approve"
        ? `✅ *Approved & completed* by <@${user}> (${resolved.status})`
        : `⏭️ *Skipped* by <@${user}>`;
    await updateCard(statusLine);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[slack-bridge] handleSlackInteraction error:", msg);
    await postSlackReply(
      { channel: channel || undefined, responseUrl: responseUrl || undefined },
      { text: `⚠️ Resolve failed: ${truncate(msg, 300)}` },
    ).catch(() => undefined);
  }
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > 2_000_000) {
        req.destroy();
        reject(new Error("Request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function proxyToFastAgent(req: http.IncomingMessage, res: http.ServerResponse): void {
  const upstream = http.request(
    {
      hostname: "127.0.0.1",
      port: INTERNAL_PORT,
      path: req.url,
      method: req.method,
      headers: { ...req.headers, host: `127.0.0.1:${INTERNAL_PORT}` },
    },
    (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers);
      upRes.pipe(res);
    },
  );
  upstream.on("error", (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `Upstream fastagent unavailable: ${err.message}` }));
    }
  });
  req.pipe(upstream);
}

async function handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const pathname = (req.url ?? "/").split("?")[0];

  if (req.method === "GET" && pathname === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"status":"ok"}');
    return;
  }

  if (req.method === "POST" && pathname === "/slack/events") {
    const raw = await readBody(req);
    if (!verifySlackSignature(raw, req.headers)) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid Slack signature" }));
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid JSON payload" }));
      return;
    }
    if (body.type === "url_verification" && typeof body.challenge === "string") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ challenge: body.challenge }));
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");

    if (req.headers["x-slack-retry-num"]) return;
    if (body.type === "event_callback" && body.event && typeof body.event === "object") {
      const ev = body.event as Record<string, unknown>;
      if (ev.bot_id || ev.subtype) return;
      if (ev.type === "app_mention" || (ev.type === "message" && ev.channel_type === "im")) {
        void handleSlackEvent(String(body.event_id ?? Date.now()), ev);
      }
    }
    return;
  }

  if (req.method === "POST" && pathname === "/slack/commands") {
    const raw = await readBody(req);
    if (!verifySlackSignature(raw, req.headers)) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid Slack signature" }));
      return;
    }
    const params = new URLSearchParams(raw.toString("utf8"));
    const cmd = params.get("command") ?? "/radar";
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ response_type: "ephemeral", text: `🔍 Running \`${cmd}\`...` }));
    void handleSlackCommand(params);
    return;
  }

  if (req.method === "POST" && pathname === "/slack/interactions") {
    const raw = await readBody(req);
    if (!verifySlackSignature(raw, req.headers)) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid Slack signature" }));
      return;
    }
    const params = new URLSearchParams(raw.toString("utf8"));
    const payloadRaw = params.get("payload");
    let payload: Record<string, unknown> | undefined;
    if (payloadRaw) {
      try {
        payload = JSON.parse(payloadRaw) as Record<string, unknown>;
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid interaction payload" }));
        return;
      }
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
    if (payload) void handleSlackInteraction(payload);
    return;
  }

  proxyToFastAgent(req, res);
}

const server = http.createServer((req, res) => {
  void handleHttpRequest(req, res).catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    const status = msg === "Request body too large" ? 413 : 500;
    console.error("[slack-bridge] request error:", msg);
    if (!res.headersSent) {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: status === 413 ? "payload too large" : "internal server error" }));
    }
  });
});

server.listen(PUBLIC_PORT, "0.0.0.0", () => {
  console.log(`[slack-bridge] listening on 0.0.0.0:${PUBLIC_PORT} -> fastagent ${INTERNAL_URL}`);
  console.log(`[slack-bridge] Slack configured: ${Boolean(SLACK_BOT_TOKEN && SLACK_SIGNING_SECRET)}`);
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.once(sig, () => {
    server.close();
    child.kill(sig);
  });
}
