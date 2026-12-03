/**
 * Harness-neutral durable instance credential store (SQLite via `node:sqlite`, shared PostgreSQL,
 * or in-memory) with optional authenticated `AES-256-GCM` at-rest encryption (`FASTAGENT_CREDENTIALS_KEY`),
 * backed by `ScopedKvStore`.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import type { Credential, CredentialInfo } from "@earendil-works/pi-ai";
import * as Redacted from "effect/Redacted";
import { log } from "../../log.ts";
import type { PostgresDatabase } from "../../postgres.ts";
import { type ScopedKvStore, openMemoryKvStore, openPostgresKvStore, openSqliteKvStore } from "../../storage/kv.ts";
import type { DurableCredentialStore } from "./credentials.ts";

export interface ManagedDurableCredentialStore extends DurableCredentialStore {
  close(): Promise<void>;
}

export interface DurableCredentialOptions {
  /** Optional master key (>= 16 chars) enabling `AES-256-GCM` at-rest encryption with per-key AAD binding. */
  readonly encryptionKey?: Redacted.Redacted<string> | string | undefined;
}

const CRED_PREFIX = "cred:";
const DEVICE_KEY = "device_id";
const ENCRYPTED_PREFIX = "enc:v1:";
const MIN_ENCRYPTION_KEY_LENGTH = 16;

const CREDENTIAL_KV_SPEC = {
  table: "fastagent_credentials",
  keyColumn: "key",
  valueColumn: "value_json",
  label: "credential store",
} as const;

export class CredentialDecodeError extends Error {}

interface CredentialCodec {
  encode(key: string, plainJson: string): string;
  decode(key: string, storedValue: string): string;
}

function buildCredentialCodec(
  scope: string,
  rawKeyInput: Redacted.Redacted<string> | string | undefined,
): CredentialCodec {
  const unwrapped =
    rawKeyInput === undefined
      ? undefined
      : Redacted.isRedacted(rawKeyInput)
        ? Redacted.value(rawKeyInput)
        : rawKeyInput;
  const trimmed = unwrapped?.trim();
  if (trimmed === undefined || trimmed === "") {
    return {
      encode: (_key, plainJson) => plainJson,
      decode(key, storedValue) {
        if (storedValue.startsWith(ENCRYPTED_PREFIX)) {
          throw new CredentialDecodeError(
            `stored credential for "${key.replace(/^cred:/, "")}" is encrypted: set FASTAGENT_CREDENTIALS_KEY`,
          );
        }
        return storedValue;
      },
    };
  }
  if (trimmed.length < MIN_ENCRYPTION_KEY_LENGTH) {
    throw new Error(`FASTAGENT_CREDENTIALS_KEY must be at least ${MIN_ENCRYPTION_KEY_LENGTH} characters`);
  }
  const derivedKey = Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(trimmed, "utf8"),
      Buffer.alloc(0),
      Buffer.from(`fastagent-credentials-v1:${scope}`, "utf8"),
      32,
    ),
  );
  const aadOf = (key: string) => Buffer.from(`${scope}:${key}`, "utf8");

  return {
    encode(key, plainJson) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", derivedKey, iv);
      cipher.setAAD(aadOf(key));
      const ct = Buffer.concat([cipher.update(plainJson, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `${ENCRYPTED_PREFIX}${iv.toString("base64url")}:${tag.toString("base64url")}:${ct.toString("base64url")}`;
    },
    decode(key, storedValue) {
      if (!storedValue.startsWith(ENCRYPTED_PREFIX)) {
        throw new CredentialDecodeError(
          `stored credential for "${key.replace(/^cred:/, "")}" is unencrypted while FASTAGENT_CREDENTIALS_KEY is set`,
        );
      }
      const parts = storedValue.slice(ENCRYPTED_PREFIX.length).split(":");
      if (parts.length !== 3) {
        throw new CredentialDecodeError(`malformed encrypted credential for "${key.replace(/^cred:/, "")}"`);
      }
      try {
        const iv = Buffer.from(parts[0] as string, "base64url");
        const tag = Buffer.from(parts[1] as string, "base64url");
        const ct = Buffer.from(parts[2] as string, "base64url");
        if (iv.length !== 12 || tag.length !== 16) throw new Error("invalid nonce or auth tag length");
        const decipher = createDecipheriv("aes-256-gcm", derivedKey, iv);
        decipher.setAAD(aadOf(key));
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
      } catch {
        throw new CredentialDecodeError(
          `cannot decrypt stored credential for "${key.replace(/^cred:/, "")}": check FASTAGENT_CREDENTIALS_KEY`,
        );
      }
    },
  };
}

function validCredential(value: unknown): Credential | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const type = (value as { type?: unknown }).type;
  return type === "oauth" || type === "api_key" ? (value as Credential) : undefined;
}

function parseCredential(providerId: string, raw: string | undefined): Credential | undefined {
  if (raw === undefined) return undefined;
  try {
    const parsed = validCredential(JSON.parse(raw));
    if (parsed === undefined) {
      log.warn(`[fastagent] ignoring invalid stored credential for ${providerId}`);
    }
    return parsed;
  } catch (error) {
    log.warn(
      `[fastagent] ignoring corrupt stored credential for ${providerId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return undefined;
  }
}

function credentialStoreOver(backend: ScopedKvStore, codec: CredentialCodec): ManagedDurableCredentialStore {
  const queues = new Map<string, Promise<unknown>>();
  const serialized = <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const previous = queues.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(work);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    queues.set(key, settled);
    void settled.then(() => {
      if (queues.get(key) === settled) queues.delete(key);
    });
    return run;
  };

  const readDecoded = async (providerId: string): Promise<Credential | undefined> => {
    const fullKey = `${CRED_PREFIX}${providerId}`;
    const stored = await backend.get(fullKey);
    if (stored === undefined) return undefined;
    return parseCredential(providerId, codec.decode(fullKey, stored));
  };

  return {
    read: readDecoded,
    async has(providerId) {
      return (await backend.get(`${CRED_PREFIX}${providerId}`)) !== undefined;
    },
    async list() {
      const rows = await backend.list(CRED_PREFIX);
      const out: CredentialInfo[] = [];
      for (const { key, value } of rows) {
        const providerId = key.slice(CRED_PREFIX.length);
        try {
          const cred = parseCredential(providerId, codec.decode(key, value));
          if (cred !== undefined) out.push({ providerId, type: cred.type });
        } catch (error) {
          log.warn(
            `[fastagent] skipping unreadable stored credential for ${providerId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      return out;
    },
    modify(providerId, fn) {
      return serialized(providerId, async () => {
        const fullKey = `${CRED_PREFIX}${providerId}`;
        let current: Credential | undefined;
        try {
          current = await readDecoded(providerId);
        } catch (error) {
          if (!(error instanceof CredentialDecodeError)) throw error;
          current = undefined;
        }
        const next = await fn(current);
        if (next === undefined) return current;
        await backend.put(fullKey, codec.encode(fullKey, JSON.stringify(next)));
        return next;
      });
    },
    async delete(providerId) {
      await serialized(providerId, () => backend.del(`${CRED_PREFIX}${providerId}`));
    },
    getOrCreateDeviceId() {
      return serialized(DEVICE_KEY, async () => {
        const raw = await backend.get(DEVICE_KEY);
        if (raw !== undefined) {
          try {
            const existing = JSON.parse(raw);
            if (typeof existing === "string" && existing.length > 0) return existing;
            log.warn("[fastagent] stored device_id is invalid; regenerating");
          } catch (error) {
            log.warn(
              `[fastagent] stored device_id is corrupt; regenerating: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        const generated = randomUUID();
        await backend.put(DEVICE_KEY, JSON.stringify(generated));
        return generated;
      });
    },
    close: () => backend.close(),
  };
}

export function memoryDurableCredentialStore(options: DurableCredentialOptions = {}): ManagedDurableCredentialStore {
  return credentialStoreOver(openMemoryKvStore(), buildCredentialCodec("memory", options.encryptionKey));
}

export function sqliteDurableCredentialStore(
  filePath: string,
  options: DurableCredentialOptions = {},
): ManagedDurableCredentialStore {
  const codec = buildCredentialCodec("sqlite", options.encryptionKey);
  // DELETE journal avoids persistent -wal/-shm sidecar files holding tokens on disk.
  const kv = openSqliteKvStore(filePath, { ...CREDENTIAL_KV_SPEC, journalMode: "DELETE", mode: 0o600 });
  return credentialStoreOver(kv, codec);
}

export function postgresDurableCredentialStore(
  database: PostgresDatabase,
  instance: string,
  options: DurableCredentialOptions = {},
): ManagedDurableCredentialStore {
  const codec = buildCredentialCodec(`pg:${instance}`, options.encryptionKey);
  const kv = openPostgresKvStore(database, instance, CREDENTIAL_KV_SPEC);
  return credentialStoreOver(kv, codec);
}
