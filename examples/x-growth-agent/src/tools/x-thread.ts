import { defineTool, needs } from "@fastagent-sh/fastagent";
import {
  DUANG_READ_SECRETS,
  assertTweetId,
  callDuang,
  formatDuangError,
  resolveDuangConfig,
} from "../duang.ts";

export default needs(DUANG_READ_SECRETS, (secrets) =>
  defineTool({
    name: "x_get_thread",
    description:
      "Fetch a specific X post and its public conversation replies via Duang (x.tweet.get + x.tweet.replies) before drafting a reply.",
    parameters: {
      type: "object",
      properties: {
        tweetId: {
          type: "string",
          minLength: 5,
          description: "Numeric X tweet ID, e.g. 1900000000000000000",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          description: "Maximum replies to fetch (1-20, default 10)",
        },
      },
      required: ["tweetId"],
      additionalProperties: false,
    } as const,
    async execute({ tweetId, limit = 10 }) {
      const id = assertTweetId(tweetId);
      const config = resolveDuangConfig(secrets);
      const signal = AbortSignal.timeout(35_000);

      const [tweetRes, repliesRes] = await Promise.all([
        callDuang(
          config,
          { capability: "x.tweet.get", input: { tweet_id: id }, max_cost_usd: config.maxCostUsd },
          signal,
        ),
        callDuang(
          config,
          { capability: "x.tweet.replies", input: { tweet_id: id, limit }, max_cost_usd: config.maxCostUsd },
          signal,
        ),
      ]);

      if (tweetRes.state !== "succeeded") {
        throw new Error(formatDuangError(`x.tweet.get(${id})`, tweetRes));
      }
      if (repliesRes.state !== "succeeded" && repliesRes.state !== "no_result") {
        throw new Error(formatDuangError(`x.tweet.replies(${id})`, repliesRes));
      }

      const repliesOut = (repliesRes.output ?? {}) as { replies?: readonly unknown[] };
      return JSON.stringify({
        tweetId: id,
        tweet: tweetRes.output,
        replies: repliesRes.state === "succeeded" ? (repliesOut.replies ?? []) : [],
        calls: {
          tweet: { callId: tweetRes.call_id, chargedUsd: tweetRes.cost?.charged_usd },
          replies: { callId: repliesRes.call_id, chargedUsd: repliesRes.cost?.charged_usd },
        },
      });
    },
  }),
);
