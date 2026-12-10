import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const MAX_SEEN_IDS = 500;
const MAX_PUBLISHED = 200;

export interface PublishedRecord {
  readonly channel: "manual" | "x" | "postiz";
  readonly callId?: string | undefined;
  readonly tweetId?: string | undefined;
  readonly replyToTweetId?: string | undefined;
  readonly quoteTweetId?: string | undefined;
  readonly text: string;
  readonly publishedAt: string;
}

export interface GrowthLedger {
  readonly seenTweetIds: readonly string[];
  readonly repliedTweetIds: readonly string[];
  readonly published: readonly PublishedRecord[];
  readonly watchlistCursor: number;
  readonly bucketCursor: number;
  readonly updatedAt: string;
}

const EMPTY_LEDGER: GrowthLedger = {
  seenTweetIds: [],
  repliedTweetIds: [],
  published: [],
  watchlistCursor: 0,
  bucketCursor: 0,
  updatedAt: "",
};

function ledgerPath(): string {
  const root = process.env.FASTAGENT_ROOT?.trim() || process.cwd();
  return join(root, ".growth", "ledger.json");
}

function dedupeTail(items: readonly string[], max: number): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      ordered.push(item);
    }
  }
  return ordered.length > max ? ordered.slice(ordered.length - max) : ordered;
}

export function readGrowthLedger(): GrowthLedger {
  const file = ledgerPath();
  if (!existsSync(file)) return EMPTY_LEDGER;
  const raw = readFileSync(file, "utf8");
  let parsed: Partial<GrowthLedger>;
  try {
    parsed = JSON.parse(raw) as Partial<GrowthLedger>;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Corrupted growth ledger at ${file}: ${reason}`);
  }
  return {
    seenTweetIds: Array.isArray(parsed.seenTweetIds)
      ? parsed.seenTweetIds.filter((v): v is string => typeof v === "string")
      : [],
    repliedTweetIds: Array.isArray(parsed.repliedTweetIds)
      ? parsed.repliedTweetIds.filter((v): v is string => typeof v === "string")
      : [],
    published: Array.isArray(parsed.published) ? (parsed.published as PublishedRecord[]) : [],
    watchlistCursor:
      typeof parsed.watchlistCursor === "number" && Number.isInteger(parsed.watchlistCursor) && parsed.watchlistCursor >= 0
        ? parsed.watchlistCursor
        : 0,
    bucketCursor:
      typeof parsed.bucketCursor === "number" && Number.isInteger(parsed.bucketCursor) && parsed.bucketCursor >= 0
        ? parsed.bucketCursor
        : 0,
    updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
  };
}

export function writeGrowthLedger(next: GrowthLedger): GrowthLedger {
  const file = ledgerPath();
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });
  const normalized: GrowthLedger = {
    seenTweetIds: dedupeTail(next.seenTweetIds, MAX_SEEN_IDS),
    repliedTweetIds: dedupeTail(next.repliedTweetIds, MAX_SEEN_IDS),
    published: next.published.length > MAX_PUBLISHED ? next.published.slice(next.published.length - MAX_PUBLISHED) : [...next.published],
    watchlistCursor: Math.max(0, Math.floor(next.watchlistCursor)),
    bucketCursor: Math.max(0, Math.floor(next.bucketCursor)),
    updatedAt: new Date().toISOString(),
  };
  const tmp = join(dir, `.ledger.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
    renameSync(tmp, file);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw error;
  }
  return normalized;
}

export function markTweetsSeen(tweetIds: readonly string[]): GrowthLedger {
  const current = readGrowthLedger();
  return writeGrowthLedger({
    ...current,
    seenTweetIds: [...current.seenTweetIds, ...tweetIds],
  });
}

export function advanceRadarCursors(nextWatchlistCursor: number, nextBucketCursor: number): GrowthLedger {
  const current = readGrowthLedger();
  return writeGrowthLedger({
    ...current,
    watchlistCursor: nextWatchlistCursor,
    bucketCursor: nextBucketCursor,
  });
}

export function recordPublishedPost(entry: PublishedRecord): GrowthLedger {
  const current = readGrowthLedger();
  const replied = entry.replyToTweetId
    ? [...current.repliedTweetIds, entry.replyToTweetId]
    : current.repliedTweetIds;
  const seen = [
    ...current.seenTweetIds,
    ...(entry.replyToTweetId ? [entry.replyToTweetId] : []),
    ...(entry.quoteTweetId ? [entry.quoteTweetId] : []),
    ...(entry.tweetId ? [entry.tweetId] : []),
  ];
  return writeGrowthLedger({
    ...current,
    seenTweetIds: seen,
    repliedTweetIds: replied,
    published: [...current.published, entry],
  });
}
