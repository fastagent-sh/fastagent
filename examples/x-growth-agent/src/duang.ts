import { createHash } from "node:crypto";

const HANDLE_PATTERN = /^@?[A-Za-z0-9_]{1,15}$/;
const TWEET_ID_PATTERN = /^[0-9]{5,25}$/;
const DEFAULT_DUANG_API_URL = "https://api.duang.ai";
const DEFAULT_MAX_COST_USD = 0.05;
const MAX_POLL_ATTEMPTS = 3;

export const DUANG_API_KEY_SECRET = {
  name: "DUANG_API_KEY",
  description: "Duang team API key from https://duang.ai (new teams include $1 free starter credit)",
} as const;

export const DUANG_API_URL_SECRET = {
  name: "DUANG_API_URL",
  description: "Optional Duang API origin override (defaults to https://api.duang.ai)",
  optional: true,
} as const;

export const DUANG_MAX_COST_SECRET = {
  name: "DUANG_MAX_COST_USD",
  description: "Optional per-call USD ceiling sent to Duang (defaults to 0.05)",
  optional: true,
} as const;

export const POSTIZ_INTEGRATION_ID_SECRET = {
  name: "POSTIZ_INTEGRATION_ID",
  description: "Optional Postiz X integration ID for publishing/scheduling via Duang's Postiz app vault",
  optional: true,
} as const;

export const X_PUBLISH_TARGET_SECRET = {
  name: "X_PUBLISH_TARGET",
  description:
    'Optional publishing channel: "manual" (default, $0 X API fee via pre-filled x.com/intent/tweet link + ledger), "postiz", or "x" (Duang X OAuth vault)',
  optional: true,
} as const;

export const DUANG_READ_SECRETS = [DUANG_API_KEY_SECRET, DUANG_API_URL_SECRET, DUANG_MAX_COST_SECRET] as const;

export const DUANG_PUBLISH_SECRETS = [
  DUANG_API_KEY_SECRET,
  DUANG_API_URL_SECRET,
  POSTIZ_INTEGRATION_ID_SECRET,
  X_PUBLISH_TARGET_SECRET,
] as const;

export interface DuangConfig {
  readonly apiKey: string;
  readonly apiUrl: string;
  readonly maxCostUsd: number;
}

export interface DuangCallResponse {
  readonly call_id?: string;
  readonly state?: string;
  readonly output?: unknown;
  readonly data?: unknown;
  readonly http?: { readonly status?: number };
  readonly cost?: { readonly charged_usd?: string; readonly balance_usd?: string };
  readonly poll_after_s?: number;
  readonly user_action?: {
    readonly kind?: string;
    readonly url?: string;
    readonly provider?: string;
    readonly reason?: string;
    readonly expires_at?: string;
  };
  readonly error?: {
    readonly code?: string;
    readonly recovery?: string;
    readonly provider_status?: number;
    readonly provider_response?: unknown;
  };
  readonly title?: string;
  readonly detail?: string;
  readonly next_step?: { readonly message?: string };
}

export function normalizeHandle(raw: string): string {
  const trimmed = raw.trim();
  if (!HANDLE_PATTERN.test(trimmed)) {
    throw new Error(`Invalid X handle: ${JSON.stringify(raw)} (expected 1-15 letters, digits, or underscores)`);
  }
  return trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
}

export function assertTweetId(raw: string): string {
  const trimmed = raw.trim();
  if (!TWEET_ID_PATTERN.test(trimmed)) {
    throw new Error(`Invalid X tweet ID: ${JSON.stringify(raw)} (expected 5-25 numeric digits)`);
  }
  return trimmed;
}

export function buildXIntentUrl(text: string, replyToTweetId?: string, quoteTweetId?: string): string {
  const url = new URL("https://x.com/intent/tweet");
  url.searchParams.set("text", quoteTweetId ? `${text}\nhttps://x.com/i/status/${quoteTweetId}` : text);
  if (replyToTweetId) url.searchParams.set("in_reply_to", replyToTweetId);
  return url.toString();
}

export function resolveDuangConfig(secrets: Readonly<Record<string, string | undefined>>): DuangConfig {
  const apiKey = secrets.DUANG_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("DUANG_API_KEY is required (create a team key at https://duang.ai — new teams include $1 free credit)");
  }
  const rawUrl = secrets.DUANG_API_URL?.trim() || DEFAULT_DUANG_API_URL;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid DUANG_API_URL: ${JSON.stringify(rawUrl)}`);
  }
  const isLoopback = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "::1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new Error(`DUANG_API_URL must use https:// (got ${parsed.protocol})`);
  }
  const rawMax = secrets.DUANG_MAX_COST_USD?.trim();
  const maxCostUsd = rawMax ? Number(rawMax) : DEFAULT_MAX_COST_USD;
  if (!Number.isFinite(maxCostUsd) || maxCostUsd < 0) {
    throw new Error(`Invalid DUANG_MAX_COST_USD: ${JSON.stringify(rawMax)}`);
  }
  return { apiKey, apiUrl: parsed.origin, maxCostUsd };
}

export function deterministicIdempotencyKey(prefix: string, parts: readonly string[]): string {
  const digest = createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 24);
  return `${prefix}-${digest}`;
}

async function parseJsonSafe(response: Response): Promise<DuangCallResponse> {
  const text = await response.text();
  try {
    return JSON.parse(text) as DuangCallResponse;
  } catch {
    return { state: "failed", title: `HTTP ${response.status}`, detail: text.slice(0, 300) };
  }
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        reject(signal.reason ?? new Error("Aborted"));
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

export async function callDuang(
  config: DuangConfig,
  payload: Readonly<Record<string, unknown>>,
  signal?: AbortSignal,
): Promise<DuangCallResponse> {
  const headers = {
    authorization: `Bearer ${config.apiKey}`,
    "content-type": "application/json",
    "user-agent": "fastagent-x-growth-agent",
  };
  const response = await fetch(`${config.apiUrl}/v1/calls`, {
    method: "POST",
    headers,
    body: JSON.stringify({ wait_s: 25, ...payload }),
    redirect: "error",
    signal,
  });
  let body = await parseJsonSafe(response);

  // Poll pending async calls via GET /v1/calls/:id without ever re-submitting a new call.
  for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS && body.state === "pending" && body.call_id; attempt += 1) {
    const waitMs = Math.min(10_000, Math.max(500, Math.round((body.poll_after_s ?? 2) * 1000)));
    await sleep(waitMs, signal);
    const poll = await fetch(`${config.apiUrl}/v1/calls/${encodeURIComponent(body.call_id)}?wait_s=20`, {
      method: "GET",
      headers: { authorization: `Bearer ${config.apiKey}`, "user-agent": "fastagent-x-growth-agent" },
      redirect: "error",
      signal,
    });
    body = await parseJsonSafe(poll);
  }

  return body;
}

export function formatDuangError(target: string, body: DuangCallResponse): string {
  if (body.state === "needs_user_action" && body.user_action?.url) {
    const who = body.user_action.provider ? ` (${body.user_action.provider})` : "";
    const reason = body.user_action.reason ? ` — ${body.user_action.reason}` : "";
    return `Duang requires user action${who}${reason}. Open this link to finish setup: ${body.user_action.url}`;
  }
  const code = body.error?.code ?? body.title ?? "call_failed";
  const hint = body.next_step?.message ? ` (${body.next_step.message})` : "";
  const detail = body.detail ? `: ${body.detail}` : "";
  return `Duang call failed for ${target} [${code}]${detail}${hint}`;
}
