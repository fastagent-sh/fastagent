import { defineTool, needs } from "@fastagent-sh/fastagent";
import {
  DUANG_PUBLISH_SECRETS,
  assertTweetId,
  callDuang,
  deterministicIdempotencyKey,
  formatDuangError,
  resolveDuangConfig,
} from "../duang.ts";
import { recordPublishedPost } from "../ledger.ts";

const MAX_POST_LENGTH = 4_000;

function resolvePublishChannel(secrets: Readonly<Record<string, string | undefined>>): "manual" | "postiz" | "x" {
  const explicit = secrets.X_PUBLISH_TARGET?.trim().toLowerCase();
  if (explicit === "manual" || explicit === "postiz" || explicit === "x") return explicit;
  if (explicit) {
    throw new Error(`Invalid X_PUBLISH_TARGET: ${JSON.stringify(explicit)} (expected "manual", "postiz", or "x")`);
  }
  return secrets.POSTIZ_INTEGRATION_ID?.trim() ? "postiz" : "manual";
}

function buildXIntentUrl(text: string, replyId?: string, quoteId?: string): string {
  const url = new URL("https://x.com/intent/tweet");
  url.searchParams.set("text", quoteId ? `${text}\nhttps://x.com/i/status/${quoteId}` : text);
  if (replyId) url.searchParams.set("in_reply_to", replyId);
  return url.toString();
}

export default needs(DUANG_PUBLISH_SECRETS, (secrets) =>
  defineTool({
    name: "x_publish_post",
    description:
      "Queue an X post, reply, or quote-post for growth-editor approval at $0 idle. Defaults to $0-fee manual posting (returns a pre-filled x.com/intent/tweet URL and records to .growth/ledger.json on approval), or auto-publishes via Duang's Postiz / X OAuth vault when configured.",
    parameters: {
      type: "object",
      properties: {
        text: {
          type: "string",
          minLength: 1,
          maxLength: MAX_POST_LENGTH,
          description: "Exact final post copy to publish (keep <= 280 chars for standard X accounts)",
        },
        replyToTweetId: {
          type: "string",
          description: "Optional numeric tweet ID when replying to an existing post (supported on manual and X OAuth channels)",
        },
        quoteTweetId: {
          type: "string",
          description: "Optional numeric tweet ID when quote-posting (supported on manual and X OAuth channels)",
        },
        scheduleAt: {
          type: "string",
          description: "Optional UTC ISO-8601 publish timestamp (supported on Postiz channel; omits for immediate post)",
        },
      },
      required: ["text"],
      additionalProperties: false,
    } as const,
    requiresApproval: ({ text, replyToTweetId, quoteTweetId, scheduleAt }) => {
      const action = replyToTweetId
        ? `Reply to X post ${replyToTweetId}`
        : quoteTweetId
          ? `Quote-post X post ${quoteTweetId}`
          : scheduleAt
            ? `Schedule X post for ${scheduleAt}`
            : "Publish X post";
      const preview = text.trim().replace(/\s+/g, " ").slice(0, 120);
      return {
        summary: `${action}: "${preview}${text.trim().length > 120 ? "..." : ""}"`,
        includeArgs: true,
        policy: {
          ruleId: "x-publish-post",
          ruleVersion: "v1",
          requiredRole: "growth-editor",
        },
      };
    },
    async execute({ text, replyToTweetId, quoteTweetId, scheduleAt }, _ctx, meta) {
      const cleanText = text.trim();
      if (!cleanText || cleanText.length > MAX_POST_LENGTH) {
        throw new Error(`Post text must be 1-${MAX_POST_LENGTH} characters`);
      }
      const replyId = replyToTweetId ? assertTweetId(replyToTweetId) : undefined;
      const quoteId = quoteTweetId ? assertTweetId(quoteTweetId) : undefined;
      if (replyId && quoteId) {
        throw new Error("Specify either replyToTweetId or quoteTweetId, not both");
      }
      if (scheduleAt !== undefined && Number.isNaN(Date.parse(scheduleAt))) {
        throw new Error(`Invalid scheduleAt ISO timestamp: ${JSON.stringify(scheduleAt)}`);
      }

      const channel = resolvePublishChannel(secrets);
      if (channel === "manual") {
        const composeUrl = buildXIntentUrl(cleanText, replyId, quoteId);
        recordPublishedPost({
          channel: "manual",
          replyToTweetId: replyId,
          quoteTweetId: quoteId,
          text: cleanText,
          publishedAt: scheduleAt ?? new Date().toISOString(),
        });
        return JSON.stringify({
          ok: true,
          channel: "manual",
          recordedInLedger: true,
          composeUrl,
          ...(replyId ? { parentUrl: `https://x.com/i/status/${replyId}` } : {}),
        });
      }

      const config = resolveDuangConfig(secrets);
      const idempotencyKey = deterministicIdempotencyKey("fa-x-pub", [
        meta?.sessionId ?? "session",
        channel,
        cleanText,
        replyId ?? "",
        quoteId ?? "",
        scheduleAt ?? "",
      ]);

      if (channel === "postiz") {
        const integrationId = secrets.POSTIZ_INTEGRATION_ID?.trim();
        if (!integrationId) {
          throw new Error(
            "POSTIZ_INTEGRATION_ID is required when publishing via Postiz (run `duang call api.postiz.com/public/v1/integrations -X GET` to find your X integration id)",
          );
        }
        if (replyId || quoteId) {
          throw new Error(
            "Postiz schedules standalone X posts and threads; replies and quote-posts require the X OAuth channel (X_PUBLISH_TARGET=x)",
          );
        }
        const res = await callDuang(
          config,
          {
            request: {
              method: "POST",
              url: "https://api.postiz.com/public/v1/posts",
              body: {
                type: scheduleAt ? "schedule" : "now",
                date: scheduleAt ?? new Date().toISOString(),
                shortLink: false,
                tags: [],
                posts: [
                  {
                    integration: { id: integrationId },
                    value: [{ content: cleanText }],
                    settings: { __type: "x", who_can_reply_post: "everyone" },
                  },
                ],
              },
            },
            idempotency_key: idempotencyKey,
          },
          AbortSignal.timeout(60_000),
        );
        if (res.state !== "succeeded") {
          throw new Error(formatDuangError("api.postiz.com/public/v1/posts", res));
        }
        recordPublishedPost({
          channel: "postiz",
          callId: res.call_id,
          text: cleanText,
          publishedAt: scheduleAt ?? new Date().toISOString(),
        });
        return JSON.stringify({
          ok: true,
          channel: "postiz",
          callId: res.call_id,
          idempotencyKey,
          data: res.data,
        });
      }

      if (scheduleAt) {
        throw new Error("Scheduled publishing requires Postiz (set POSTIZ_INTEGRATION_ID); X API v2 publishes immediately");
      }
      const xBody: Record<string, unknown> = { text: cleanText };
      if (replyId) xBody.reply = { in_reply_to_tweet_id: replyId };
      if (quoteId) xBody.quote_tweet_id = quoteId;

      const res = await callDuang(
        config,
        {
          request: {
            method: "POST",
            url: "https://api.x.com/2/tweets",
            body: xBody,
          },
          idempotency_key: idempotencyKey,
        },
        AbortSignal.timeout(60_000),
      );
      if (res.state !== "succeeded") {
        const extra =
          res.error?.code === "unknown_provider"
            ? " (Enable the X OAuth app on your Duang deployment with OAUTH_X_CLIENT_ID/SECRET, or connect Postiz in Duang and set POSTIZ_INTEGRATION_ID.)"
            : "";
        throw new Error(`${formatDuangError("api.x.com/2/tweets", res)}${extra}`);
      }
      const createdId =
        typeof (res.data as { data?: { id?: unknown } } | undefined)?.data?.id === "string"
          ? ((res.data as { data: { id: string } }).data.id)
          : undefined;
      recordPublishedPost({
        channel: "x",
        callId: res.call_id,
        tweetId: createdId,
        replyToTweetId: replyId,
        quoteTweetId: quoteId,
        text: cleanText,
        publishedAt: new Date().toISOString(),
      });
      return JSON.stringify({
        ok: true,
        channel: "x",
        callId: res.call_id,
        tweetId: createdId,
        idempotencyKey,
        data: res.data,
      });
    },
  }),
);
