import { defineTool } from "@fastagent-sh/fastagent";
import { assertTweetId } from "../duang.ts";

const MAX_POST_LENGTH = 4_000;

export default defineTool({
  name: "x_compose_link",
  description:
    "Deterministically build a pre-filled https://x.com/intent/tweet URL (with zero X API fee) for a standalone post, reply, or quote-post so an operator can open X and post in one click.",
  parameters: {
    type: "object",
    properties: {
      text: {
        type: "string",
        minLength: 1,
        maxLength: MAX_POST_LENGTH,
        description: "Exact post or reply copy to pre-fill in X",
      },
      replyToTweetId: {
        type: "string",
        description: "Optional numeric tweet ID when replying to an existing post",
      },
      quoteTweetId: {
        type: "string",
        description: "Optional numeric tweet ID when quote-posting",
      },
    },
    required: ["text"],
    additionalProperties: false,
  } as const,
  async execute({ text, replyToTweetId, quoteTweetId }) {
    const cleanText = text.trim();
    if (!cleanText || cleanText.length > MAX_POST_LENGTH) {
      throw new Error(`Post text must be 1-${MAX_POST_LENGTH} characters`);
    }
    const replyId = replyToTweetId ? assertTweetId(replyToTweetId) : undefined;
    const quoteId = quoteTweetId ? assertTweetId(quoteTweetId) : undefined;
    if (replyId && quoteId) {
      throw new Error("Specify either replyToTweetId or quoteTweetId, not both");
    }

    const url = new URL("https://x.com/intent/tweet");
    url.searchParams.set("text", quoteId ? `${cleanText}\nhttps://x.com/i/status/${quoteId}` : cleanText);
    if (replyId) url.searchParams.set("in_reply_to", replyId);

    return JSON.stringify({
      composeUrl: url.toString(),
      ...(replyId ? { parentUrl: `https://x.com/i/status/${replyId}` } : {}),
      ...(quoteId ? { parentUrl: `https://x.com/i/status/${quoteId}` } : {}),
      chars: cleanText.length,
    });
  },
});
