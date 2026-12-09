/**
 * Shared zero-network helpers and pure-JS deterministic faux model provider for FastAgent benchmarks.
 * Avoids importing `@earendil-works/pi-ai` from `node_modules` alongside bundled `packages/fastagent/dist/` chunks
 * so cold-start and RSS probes measure FastAgent itself without duplicate module graphs.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const FASTAGENT_DIST = resolve(REPO, "packages/fastagent/dist/index.js");
export const FASTAGENT_INTERNAL = resolve(REPO, "packages/fastagent/dist/internal.js");
export const FASTAGENT_CLI = resolve(REPO, "packages/fastagent/dist/cli.js");
export const FASTAGENT_PKG = JSON.parse(readFileSync(resolve(REPO, "packages/fastagent/package.json"), "utf8"));
/** Kept in sync with `DEFINITION_FORMAT` in `packages/fastagent/src/definition/definition.ts` (enforced by `test/guards/suite-hygiene.test.ts`). */
export const DEFINITION_FORMAT = 3;

export const toMB = (bytes) => Number((bytes / 1_048_576).toFixed(2));
export const roundMs = (ms) => Number(ms.toFixed(1));
export const roundUsd = (usd) => Number(usd.toFixed(2));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return roundMs(sorted[idx]);
}

export function currentMemory() {
  const m = process.memoryUsage();
  return { rssMB: toMB(m.rss), heapUsedMB: toMB(m.heapUsed) };
}

export function settledMemory() {
  if (typeof globalThis.gc === "function") {
    globalThis.gc();
    globalThis.gc();
  }
  return currentMemory();
}

export function requireValue(argv, index, flag) {
  const value = argv[index];
  if (value === undefined || value.trim() === "" || value.startsWith("-")) {
    console.error(`Missing value for ${flag}`);
    process.exit(2);
  }
  return value;
}

export function parseIntFlag(raw, flag, min = 1) {
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < min) {
    console.error(`Invalid integer for ${flag}: ${raw}`);
    process.exit(2);
  }
  return n;
}

const ZERO_USAGE = Object.freeze({
  input: 12,
  output: 6,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 18,
  cost: Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }),
});

function createEventStream(produce) {
  const queue = [];
  let waiter = null;
  let done = false;
  let resolveResult;
  const resultPromise = new Promise((r) => {
    resolveResult = r;
  });
  const push = (event) => {
    if (done) return;
    if (waiter !== null) {
      const wake = waiter;
      waiter = null;
      wake({ value: event, done: false });
    } else {
      queue.push(event);
    }
  };
  const end = (message) => {
    if (done) return;
    done = true;
    resolveResult(message);
    if (waiter !== null) {
      const wake = waiter;
      waiter = null;
      wake({ value: undefined, done: true });
    }
  };
  queueMicrotask(async () => {
    try {
      await produce(push, end);
    } catch (error) {
      const failed = {
        role: "assistant",
        content: [],
        api: "bench",
        provider: "bench",
        model: "bench-1",
        usage: ZERO_USAGE,
        stopReason: "error",
        errorMessage: error instanceof Error ? error.message : String(error),
        timestamp: Date.now(),
      };
      push({ type: "error", reason: "error", error: failed });
      end(failed);
    }
  });
  return {
    result: () => resultPromise,
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false });
          if (done) return Promise.resolve({ value: undefined, done: true });
          return new Promise((r) => {
            waiter = r;
          });
        },
      };
    },
  };
}

/**
 * Create a zero-dependency in-memory `Provider` compatible with FastAgent's `defineDefinition({ config: { providers } })`.
 * `respond(context, options)` resolves to `{ toolCall: { id, name, args } }` or `{ text: string }`.
 */
export function createBenchProvider(respond) {
  const model = Object.freeze({
    id: "bench-1",
    name: "Bench 1",
    api: "bench",
    provider: "bench",
    baseUrl: "http://127.0.0.1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 16_384,
  });

  const streamFn = (reqModel, context, options) =>
    createEventStream(async (push, end) => {
      await options?.onResponse?.({ status: 200, headers: {} }, reqModel);
      const step = await respond(context, options);
      const base = {
        role: "assistant",
        api: "bench",
        provider: "bench",
        model: reqModel.id,
        usage: ZERO_USAGE,
        timestamp: Date.now(),
      };
      if (options?.signal?.aborted) {
        const aborted = { ...base, content: [], stopReason: "aborted", errorMessage: "Request was aborted" };
        push({ type: "error", reason: "aborted", error: aborted });
        end(aborted);
        return;
      }
      const partial = { ...base, content: [], stopReason: "pending" };
      push({ type: "start", partial: { ...partial } });
      if (step.toolCall) {
        const tc = {
          type: "toolCall",
          id: step.toolCall.id,
          name: step.toolCall.name,
          arguments: step.toolCall.args,
        };
        partial.content = [{ ...tc, arguments: {} }];
        push({ type: "toolcall_start", contentIndex: 0, partial: { ...partial } });
        partial.content = [tc];
        push({ type: "toolcall_end", contentIndex: 0, toolCall: tc, partial: { ...partial } });
        const finalMsg = { ...base, content: [tc], stopReason: "toolUse" };
        push({ type: "done", reason: "toolUse", message: finalMsg });
        end(finalMsg);
      } else {
        const text = step.text ?? "completed";
        const tb = { type: "text", text };
        partial.content = [{ type: "text", text: "" }];
        push({ type: "text_start", contentIndex: 0, partial: { ...partial } });
        partial.content = [tb];
        push({ type: "text_delta", contentIndex: 0, delta: text, partial: { ...partial } });
        push({ type: "text_end", contentIndex: 0, content: text, partial: { ...partial } });
        const finalMsg = { ...base, content: [tb], stopReason: "stop" };
        push({ type: "done", reason: "stop", message: finalMsg });
        end(finalMsg);
      }
    });

  return {
    id: "bench",
    name: "bench",
    auth: { apiKey: { name: "BENCH", resolve: async () => ({ auth: {} }) } },
    getModels: () => [model],
    getAllModels: () => [model],
    stream: streamFn,
    streamSimple: streamFn,
  };
}
