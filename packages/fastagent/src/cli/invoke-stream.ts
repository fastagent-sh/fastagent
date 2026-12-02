/** Render one message's answer, as `messages.stream` delivers it, plus an exit code: 0 only for `completed`. */
import {
  AgentError,
  type Message,
  type MessageStreamEvent,
  type PendingInterrupt,
  type SessionEvent,
  errorData,
  isAwaitingAction,
} from "@fastagent-sh/client/agent-api";

/** Live deltas plus any assistant entry text missed before subscribing. */
function answerText(): (event: SessionEvent) => string {
  let streamed = "";
  return (event) => {
    if (event.type === "delta") {
      if (event.channel !== "text") return "";
      streamed += event.text;
      return event.text;
    }
    if (event.type !== "entry" || event.entry.kind !== "assistant") return "";
    const text = String((event.entry.data as { text?: unknown }).text ?? "");
    const missing = text.startsWith(streamed) ? text.slice(streamed.length) : "";
    streamed = "";
    return missing;
  };
}

/** A command that sends a message exits 0 only when it completed. */
const exitCodeOf = (message: Pick<Message, "status">): number => (message.status === "completed" ? 0 : 1);

function failure(message: Message): string | undefined {
  const { status, error } = message;
  if (status === "completed") return undefined;
  if (error === undefined) return status;
  return `${error.code}: ${error.message}${error.retryable ? " (retryable)" : ""}`;
}

/**
 * Read `events` to their end with `read`, which answers an exit code once the message has ended; a send the agent
 * refused rejects the first read, and is said by `refused`.
 */
async function readMessage(
  events: AsyncIterable<MessageStreamEvent>,
  read: (event: MessageStreamEvent) => number | undefined,
  refused: (error: AgentError) => void,
): Promise<number | undefined> {
  try {
    for await (const event of events) {
      const exit = read(event);
      if (exit !== undefined) return exit;
    }
  } catch (error) {
    if (!(error instanceof AgentError)) throw error;
    refused(error);
    return 1;
  }
  return undefined;
}

/**
 * The answer as text on `out`, what the tools did and why it failed on `err`. `authHint` is what to do when the failure
 * is a model with no credential, which depends on where the agent runs.
 */
export interface InvokeStreamOptions {
  /** Exit immediately (code 2) if the turn parks in `awaiting_approval` / `input_required` with no server to resolve it. */
  readonly stopOnInterrupt?: boolean;
  /** Optional remote flags (e.g. `"--remote prod"`) appended to suggested `fastagent interrupt` commands. */
  readonly interruptTargetFlags?: string;
}

export async function runInvokeStream(
  events: AsyncIterable<MessageStreamEvent>,
  out: (text: string) => void,
  err: (line: string) => void,
  authHint?: string,
  options?: InvokeStreamOptions,
): Promise<number> {
  const toolName = new Map<string, string>(); // a tool result carries the id; its name came with tool_started
  const textOf = answerText();
  let lastInterrupt: PendingInterrupt | undefined;
  const exit = await readMessage(
    events,
    (event) => {
      const text = event.type === "delta" || event.type === "entry" ? textOf(event) : "";
      if (text !== "") out(text);
      switch (event.type) {
        case "tool_started":
          toolName.set(event.toolCallId, event.name);
          err(`[tool] ${event.name}`);
          return undefined;
        case "tool_progress":
          err(`[tool] ${toolName.get(event.toolCallId) ?? event.toolCallId} › ${clipStatus(event.text)}`);
          return undefined;
        case "interrupt_requested":
          lastInterrupt = event.interrupt;
          err(`[interrupt] ${event.interrupt.toolName}: ${event.interrupt.summary} (${event.interrupt.id})`);
          return undefined;
        case "interrupt_resolved":
          err(`[interrupt] ${event.interruptId} ${event.outcome.status}`);
          return undefined;
        case "state":
          if (options?.stopOnInterrupt && isAwaitingAction(event.session)) {
            const pending = event.session.interrupts?.[0] ?? lastInterrupt;
            const targetFlags = options.interruptTargetFlags ? ` ${options.interruptTargetFlags}` : "";
            if (pending !== undefined) {
              const nextCmd =
                pending.kind === "input"
                  ? `fastagent interrupt submit ${pending.id} --session ${pending.sessionId}${targetFlags} --data '{...}'`
                  : `fastagent interrupt approve ${pending.id} --session ${pending.sessionId}${targetFlags}`;
              err(`[fastagent] paused (${event.session.status}): next: ${nextCmd}`);
            } else {
              err(
                `[fastagent] paused (${event.session.status}): inspect with \`fastagent interrupt list${targetFlags}\``,
              );
            }
            return 2;
          }
          return undefined;
        case "retrying":
          // Operator-facing: include the reason.
          err(
            `[fastagent] transient failure — retrying (${event.attempt}/${event.maxAttempts} in ${event.delayMs}ms): ${event.reason}`,
          );
          return undefined;
        case "stream_error":
          err(`[fastagent] ${event.error.message}`);
          return 1;
        case "entry": {
          const data = event.entry.data as { toolCallId?: string; isError?: boolean };
          if (event.entry.kind === "tool_result" && data.isError) {
            err(`[tool] ${toolName.get(data.toolCallId ?? "") ?? data.toolCallId} failed`);
          }
          return undefined;
        }
        case "done": {
          const failed = failure(event.message);
          if (failed !== undefined) err(`[fastagent] failed: ${failed}`);
          if (authHint !== undefined && event.message.error?.code === "auth_required")
            err(`[fastagent] next: ${authHint}`);
          return exitCodeOf(event.message);
        }
        default:
          return undefined;
      }
    },
    (error) => err(`[fastagent] rejected: ${error.code}: ${error.message}`),
  );
  if (exit !== undefined) return exit;
  err("[fastagent] the stream ended before the message did");
  return 1;
}

/**
 * The answer as JSON lines, for a program to read: the message's events as `messages.stream` delivers them, its
 * `message` first, through its `done`. A message that ends no other way ends with the line that says why: `rejected`
 * when the agent refused it, a `stream_error` event, or `unfinished` when the events end first.
 */
export async function runInvokeJson(
  events: AsyncIterable<MessageStreamEvent>,
  line: (json: string) => void,
  options?: InvokeStreamOptions,
): Promise<number> {
  const exit = await readMessage(
    events,
    (event) => {
      line(JSON.stringify(event));
      if (event.type === "stream_error") return 1;
      if (options?.stopOnInterrupt && event.type === "state" && isAwaitingAction(event.session)) {
        line(JSON.stringify({ type: "unfinished", reason: event.session.status }));
        return 2;
      }
      return event.type === "done" ? exitCodeOf(event.message) : undefined;
    },
    (error) => line(JSON.stringify({ type: "rejected", error: errorData(error) })),
  );
  if (exit !== undefined) return exit;
  line(JSON.stringify({ type: "unfinished", reason: "the stream ended before the message did" }));
  return 1;
}

/** How much of a status line a terminal gets, in code points. */
const STATUS_MAX = 120;

/**
 * A `tool_progress` line clipped to {@link STATUS_MAX} code points. The event is untruncated by contract, and a shell
 * printing one long line (`curl -s` of a JSON body) re-sends that growing line every 100 ms.
 */
function clipStatus(text: string): string {
  // Only the first STATUS_MAX + 1 code points decide the result, and they fit in twice as many UTF-16 units.
  const head = [...text.slice(0, (STATUS_MAX + 1) * 2)];
  return head.length > STATUS_MAX ? `${head.slice(0, STATUS_MAX).join("")}…` : head.join("");
}
