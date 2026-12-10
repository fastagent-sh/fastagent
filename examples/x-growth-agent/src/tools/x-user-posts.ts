import { defineTool, needs } from "@fastagent-sh/fastagent";
import {
  DUANG_READ_SECRETS,
  callDuang,
  formatDuangError,
  normalizeHandle,
  resolveDuangConfig,
} from "../duang.ts";

export default needs(DUANG_READ_SECRETS, (secrets) =>
  defineTool({
    name: "x_get_user_posts",
    description:
      "Fetch an X account's public profile and latest posts via Duang (x.user.profile + x.user.tweets). Useful for auditing your own account or tracking competitors.",
    parameters: {
      type: "object",
      properties: {
        username: {
          type: "string",
          minLength: 1,
          description: "X handle with or without leading @, e.g. fastagent_sh",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          description: "Maximum recent tweets to fetch (1-20, default 10)",
        },
      },
      required: ["username"],
      additionalProperties: false,
    } as const,
    async execute({ username, limit = 10 }) {
      const handle = normalizeHandle(username);
      const config = resolveDuangConfig(secrets);
      const signal = AbortSignal.timeout(35_000);

      const [profileRes, tweetsRes] = await Promise.all([
        callDuang(
          config,
          { capability: "x.user.profile", input: { username: handle }, max_cost_usd: config.maxCostUsd },
          signal,
        ),
        callDuang(
          config,
          { capability: "x.user.tweets", input: { username: handle, limit }, max_cost_usd: config.maxCostUsd },
          signal,
        ),
      ]);

      if (profileRes.state !== "succeeded" && profileRes.state !== "no_result") {
        throw new Error(formatDuangError(`x.user.profile(@${handle})`, profileRes));
      }
      if (tweetsRes.state !== "succeeded" && tweetsRes.state !== "no_result") {
        throw new Error(formatDuangError(`x.user.tweets(@${handle})`, tweetsRes));
      }

      const tweetsOut = (tweetsRes.output ?? {}) as { tweets?: readonly unknown[] };
      return JSON.stringify({
        username: handle,
        profile: profileRes.state === "succeeded" ? profileRes.output : null,
        tweets: tweetsRes.state === "succeeded" ? (tweetsOut.tweets ?? []) : [],
        calls: {
          profile: { callId: profileRes.call_id, chargedUsd: profileRes.cost?.charged_usd },
          tweets: { callId: tweetsRes.call_id, chargedUsd: tweetsRes.cost?.charged_usd },
        },
      });
    },
  }),
);
