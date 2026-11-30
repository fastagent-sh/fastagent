/**
 * Stateless Vercel AI SDK `UIMessageStream` v1 projection (`@fastagent-sh/client/ui-stream`).
 * Zero Node.js dependencies; works identically with `openAgent()` and `connectAgent()`.
 */
/** @public */
export {
  UI_MESSAGE_STREAM_HEADER,
  UI_MESSAGE_STREAM_VERSION,
  createUIMessageStreamResponse,
  toUIMessageStream,
  uiMessageStreamHandler,
  type UIIncomingMessage,
  type UIMessageRequestBody,
  type UIMessageStreamHandlerOptions,
  type UIMessageStreamOptions,
  type UIMessageStreamPart,
  type UIMessageStreamResponseOptions,
} from "./protocols/ui-stream.ts";
