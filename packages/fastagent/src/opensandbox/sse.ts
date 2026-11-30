/**
 * Streaming SSE / JSON-line parser for OpenSandbox `execd` `ServerStreamEvent` responses (`POST /command`).
 */

export interface ExecdStreamEvent {
  readonly type:
    | "init"
    | "status"
    | "error"
    | "stdout"
    | "stderr"
    | "result"
    | "execution_complete"
    | "execution_count"
    | "ping";
  readonly text?: string;
  readonly exit_code?: number;
  readonly execution_time?: number;
  readonly error?: {
    readonly ename?: string;
    readonly evalue?: string;
    readonly traceback?: readonly string[];
    readonly exit_code?: number;
  };
}

export async function consumeExecdEventStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: ExecdStreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let eventName: string | undefined;
  let dataLines: string[] = [];

  const flushBlock = (): void => {
    if (dataLines.length === 0) {
      eventName = undefined;
      return;
    }
    const payload = dataLines.join("\n");
    const currentEvent = eventName;
    dataLines = [];
    eventName = undefined;
    if (payload.trim() === "") return;
    const parsed = JSON.parse(payload) as Partial<ExecdStreamEvent>;
    const resolvedType = (parsed.type ?? currentEvent) as ExecdStreamEvent["type"] | undefined;
    if (resolvedType !== undefined) {
      onEvent({ ...parsed, type: resolvedType });
    }
  };

  const handleLine = (rawLine: string): void => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      flushBlock();
      return;
    }
    if (line.startsWith(":")) return;
    if (line.startsWith("event:")) {
      eventName = line.slice(6).trim();
      return;
    }
    if (line.startsWith("data:")) {
      dataLines.push(line.startsWith("data: ") ? line.slice(6) : line.slice(5));
      return;
    }
    if (line.startsWith("{") && dataLines.length === 0) {
      const parsed = JSON.parse(line) as Partial<ExecdStreamEvent>;
      if (parsed.type !== undefined) {
        onEvent(parsed as ExecdStreamEvent);
      }
    }
  };

  try {
    for (;;) {
      if (signal?.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        handleLine(line);
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) handleLine(buffer);
    flushBlock();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
