/**
 * Deterministic, credential-free session snapshot export & Effect Schema codec (`fastagent.session-snapshot.v1`).
 * Reads strictly through the canonical `Agent API` (`info`, `sessions.get`, `sessions.entries`) and scrubs any
 * configured secret values or inline credential tokens before serialization.
 */
import * as Schema from "effect/Schema";
import { type Agent, Entry, ModelRef, Session, type Usage } from "@fastagent-sh/client/agent-api";

const SESSION_SNAPSHOT_FORMAT = "fastagent.session-snapshot.v1" as const;

export const SessionSnapshot = Schema.Struct({
  format: Schema.Literal(SESSION_SNAPSHOT_FORMAT),
  exportedAt: Schema.Number,
  agent: Schema.Struct({
    name: Schema.String,
    program: Schema.String,
    description: Schema.optionalKey(Schema.String),
    model: Schema.optionalKey(ModelRef),
  }),
  session: Session,
  entries: Schema.Array(Entry),
});

export type SessionSnapshot = typeof SessionSnapshot.Type;

export const parseSessionSnapshot = Schema.decodeUnknownSync(SessionSnapshot);

const SECRET_ENV_NAME =
  /(?:_API_KEY|_TOKEN|_SECRET|_PASSWORD|BEARER_TOKEN|^FASTAGENT_API_KEY$|^FASTAGENT_DATABASE_URL$|^FASTAGENT_CREDENTIALS_KEY$)$/i;
const INLINE_TOKEN_PATTERNS: readonly RegExp[] = [
  /enc:v1:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
];
const DSN_CREDENTIAL_PATTERN = /\b(postgres(?:ql)?:\/\/)([^\s/@"']+):([^\s@"']+)@/gi;

/** Collect candidate secret values (length >= 6) from declared secret names and ambient secret-shaped env vars. */
export function collectSecretValuesForRedaction(
  env: Readonly<Record<string, string | undefined>>,
  declaredNames: readonly string[] = [],
): string[] {
  const declared = new Set(declaredNames);
  const values = new Set<string>();
  for (const [name, raw] of Object.entries(env)) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed.length < 6) continue;
    if (declared.has(name) || SECRET_ENV_NAME.test(name)) {
      values.add(trimmed);
    }
  }
  return [...values].toSorted((a, b) => b.length - a.length);
}

function scrubString(input: string, sortedSecrets: readonly string[]): string {
  let current = input;
  for (const secret of sortedSecrets) {
    if (current.includes(secret)) {
      current = current.split(secret).join("[REDACTED]");
    }
  }
  for (const pattern of INLINE_TOKEN_PATTERNS) {
    current = current.replace(pattern, (match) =>
      match.toLowerCase().startsWith("bearer ") ? "Bearer [REDACTED]" : "[REDACTED]",
    );
  }
  current = current.replace(DSN_CREDENTIAL_PATTERN, "$1[REDACTED]@");
  return current;
}

function scrubValue(value: unknown, sortedSecrets: readonly string[]): unknown {
  if (typeof value === "string") return scrubString(value, sortedSecrets);
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, sortedSecrets));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubValue(v, sortedSecrets)]));
  }
  return value;
}

/** Scrub secret values from `snapshot` and re-validate against {@link SessionSnapshot}. */
function scrubSnapshotSecrets(snapshot: SessionSnapshot, secretValues: readonly string[] = []): SessionSnapshot {
  const sorted = secretValues
    .map((v) => v.trim())
    .filter((v) => v.length >= 6)
    .toSorted((a, b) => b.length - a.length);
  const scrubbed = {
    ...snapshot,
    session: scrubValue(snapshot.session, sorted),
    entries: scrubValue(snapshot.entries, sorted),
  };
  return parseSessionSnapshot(scrubbed);
}

/** Read every entry of `sessionId` in chronological order (`oldest -> newest`) using backward `prev` pagination. */
async function readAllSessionEntries(agent: Agent, sessionId: string): Promise<Entry[]> {
  const collected: Entry[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await agent.sessions.entries(sessionId, {
      ...(cursor === undefined ? {} : { before: cursor }),
      limit: 200,
    });
    collected.unshift(...page.data);
    if (page.prev === undefined || page.data.length === 0) break;
    cursor = page.prev;
  }
  return collected;
}

export function summarizeUsage(usage: Usage): {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly costUsd: number | undefined;
  readonly partialCost: boolean;
} {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let costUsd: number | undefined;
  let missingCost = false;
  for (const modelUsage of Object.values(usage.models)) {
    inputTokens += modelUsage.inputTokens;
    outputTokens += modelUsage.outputTokens;
    cacheReadTokens += modelUsage.cacheReadTokens ?? 0;
    cacheWriteTokens += modelUsage.cacheWriteTokens ?? 0;
    if (modelUsage.cost === undefined) missingCost = true;
    else costUsd = (costUsd ?? 0) + modelUsage.cost;
  }
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    costUsd,
    partialCost: missingCost && costUsd !== undefined,
  };
}

/** Export a validated, credential-free {@link SessionSnapshot} from any local or remote `Agent`. */
export async function exportSessionSnapshot(
  agent: Agent,
  sessionId: string,
  options: { readonly secretValues?: readonly string[]; readonly exportedAt?: number } = {},
): Promise<SessionSnapshot> {
  const [info, session, entries] = await Promise.all([
    agent.info(),
    agent.sessions.get(sessionId),
    readAllSessionEntries(agent, sessionId),
  ]);
  const effectiveModel = session.model ?? info.defaultModel;
  const rawSnapshot: SessionSnapshot = {
    format: SESSION_SNAPSHOT_FORMAT,
    exportedAt: options.exportedAt ?? Date.now(),
    agent: {
      name: info.name,
      program: info.agent.name,
      ...(info.agent.description === undefined ? {} : { description: info.agent.description }),
      ...(effectiveModel === undefined ? {} : { model: effectiveModel }),
    },
    session,
    entries,
  };
  return scrubSnapshotSecrets(rawSnapshot, options.secretValues);
}
