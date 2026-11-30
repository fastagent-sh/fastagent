/**
 * Canonical storage identity and same-process close-to-reopen serialization for instance storage
 * (SQLite file locks and PostgreSQL single-writer leases).
 */
import { join } from "node:path";
import { INSTANCE_NAME_ENV } from "../instance-name.ts";
import { DATABASE_URL_ENV } from "../paths.ts";
import { type PostgresDatabase, describeDatabase } from "../postgres.ts";
import { canonicalizePath } from "./sandbox.ts";

export type ServingStorage = "instance" | { file: string; holders?: string } | "memory";

export interface InstancePlace {
  stateRoot: string;
  env: Readonly<Record<string, string | undefined>>;
  /** The name it was given, which opens it in a database: never a default there. */
  name?: string;
  /** The agent it runs (its package's name), which an instance in a database belongs to. */
  agent?: string;
  /** Its database, given: over the one `FASTAGENT_DATABASE_URL` names. */
  database?: PostgresDatabase;
}

/** The database the instance's storage is in: the one given, or the one `FASTAGENT_DATABASE_URL` names, or none. */
export function databaseOf(place: InstancePlace): PostgresDatabase | undefined {
  if (place.database !== undefined) return place.database;
  const url = place.env[DATABASE_URL_ENV];
  return url ? { url } : undefined;
}

const inFlightCloses = new Map<string, Set<Promise<void>>>();

export function storageKeyOf(
  chosen: ServingStorage,
  place: InstancePlace,
  rawDatabase: PostgresDatabase | undefined,
): string | undefined {
  if (chosen === "memory") return undefined;
  if (chosen !== "instance") return `sqlite:${canonicalizePath(chosen.file)}`;
  if (rawDatabase !== undefined) {
    if (place.name === undefined) return undefined;
    return `pg:${describeDatabase(rawDatabase.url)}:${place.name}`;
  }
  return `sqlite:${canonicalizePath(join(place.stateRoot, "agent.sqlite"))}`;
}

export function trackInFlightClose(key: string | undefined, closing: Promise<void>): void {
  if (key === undefined) return;
  let active = inFlightCloses.get(key);
  if (active === undefined) {
    active = new Set();
    inFlightCloses.set(key, active);
  }
  const settled = closing.then(
    () => undefined,
    () => undefined,
  );
  active.add(settled);
  void settled.finally(() => {
    active.delete(settled);
    if (active.size === 0 && inFlightCloses.get(key) === active) {
      inFlightCloses.delete(key);
    }
  });
}

export async function awaitInFlightCloses(key: string | undefined): Promise<void> {
  if (key === undefined) return;
  for (;;) {
    const active = inFlightCloses.get(key);
    if (active === undefined || active.size === 0) return;
    await Promise.all([...active]);
  }
}

/** Where the instance's storage is, as a person reads it: the database (without credentials), or the file. */
export function describeInstanceStorage(place: InstancePlace): string {
  const url = databaseOf(place)?.url;
  if (!url) return join(place.stateRoot, "agent.sqlite");
  const instance = place.name === undefined ? `no instance: set ${INSTANCE_NAME_ENV}` : `instance "${place.name}"`;
  return `PostgreSQL ${describeDatabase(url)}, ${instance}`;
}
