/**
 * Stateless AG-UI 1.0 SSE projection (`@fastagent-sh/client/ag-ui`).
 * Zero Node.js dependencies; works identically with `openAgent()` and `connectAgent()`.
 */
/** @public */
export {
  AG_UI_PROTOCOL_VERSION,
  agUiHandler,
  createAgUiResponse,
  toAgUiEvents,
  type AgUiEvent,
  type AgUiHandlerOptions,
  type AgUiInterrupt,
  type AgUiResponseOptions,
  type AgUiResumeEntry,
  type AgUiRunFinishedOutcome,
  type AgUiRunInput,
  type AgUiStreamOptions,
} from "./protocols/ag-ui.ts";
