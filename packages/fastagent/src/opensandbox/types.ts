/**
 * Public configuration and wire DTO types for `@fastagent-sh/fastagent/opensandbox`,
 * aligned with the AAIF OpenSandbox Lifecycle API (v0.1.0) and Execd API (v1.0.0).
 */
import type * as Redacted from "effect/Redacted";

export type SecretTokenSource =
  | string
  | Redacted.Redacted<string>
  | (() => string | Redacted.Redacted<string> | undefined | Promise<string | Redacted.Redacted<string> | undefined>);

export interface OpenSandboxNetworkRule {
  readonly action: "allow" | "deny";
  readonly target?: string;
  readonly ports?: readonly number[];
}

export interface OpenSandboxNetworkPolicy {
  readonly defaultAction?: "allow" | "deny";
  readonly egress?: readonly OpenSandboxNetworkRule[];
}

export interface OpenSandboxCreateSpec {
  /** Container image specification (mutually exclusive with `snapshotId` and `templateId`). */
  readonly image?: {
    readonly uri: string;
    readonly auth?: { readonly username: string; readonly password: string };
  };
  /** Snapshot identifier to restore from. */
  readonly snapshotId?: string;
  /** FastSandbox microVM template identifier. */
  readonly templateId?: string;
  /** Warm pool name forwarded via `extensions.poolRef`. */
  readonly poolRef?: string;
  /** Entry process command; defaults to `["tail", "-f", "/dev/null"]` when `image` is set. */
  readonly entrypoint?: readonly string[];
  /** Sandbox TTL in seconds (minimum 60), or `null` for manual cleanup. */
  readonly timeout?: number | null;
  /** Resource caps (defaults to `{ cpu: "500m", memory: "512Mi" }` when `image` is set without `poolRef`). */
  readonly resourceLimits?: Readonly<Record<string, string>>;
  readonly resourceRequests?: Readonly<Record<string, string>>;
  readonly networkPolicy?: OpenSandboxNetworkPolicy;
  readonly secureAccess?: boolean;
  readonly metadata?: Readonly<Record<string, string>>;
  readonly extensions?: Readonly<Record<string, string>>;
}

export interface OpenSandboxProviderOptions {
  /**
   * OpenSandbox Lifecycle API base URL (e.g. `"http://localhost:8080/v1"`).
   * Required unless connecting directly via `execdUrl`.
   */
  readonly lifecycleUrl?: string;
  /** API key sent via `OPEN-SANDBOX-API-KEY` header on Lifecycle API requests. */
  readonly apiKey?: SecretTokenSource;
  /** Attach to an existing sandbox ID instead of provisioning a new sandbox on `open()`. */
  readonly sandboxId?: string;
  /** Provisioning spec used when `lifecycleUrl` is set and `sandboxId` is omitted. */
  readonly create?: OpenSandboxCreateSpec;
  /** Port inside the sandbox where `execd` listens. Default: `44772`. */
  readonly execdPort?: number;
  /** Direct `execd` base URL (e.g. `"http://localhost:44772"`), bypassing Lifecycle provisioning. */
  readonly execdUrl?: string;
  /** Access token sent via `X-EXECD-ACCESS-TOKEN` header on `execd` requests. */
  readonly accessToken?: SecretTokenSource;
  /** Working directory inside the remote sandbox. Default: `"/workspace"`. */
  readonly remoteWorkdir?: string;
  /** Max wait (ms) for a newly created or resumed sandbox to reach `"Running"`. Default: `30_000`. */
  readonly readyTimeoutMs?: number;
  /** Poll interval (ms) while waiting for `"Running"`. Default: `250`. */
  readonly pollIntervalMs?: number;
  /** Optional periodic expiration renewal interval (ms) calling `POST /sandboxes/{id}/renew-expiration`. */
  readonly renewIntervalMs?: number;
  /** Seconds ahead of `now` requested on each expiration renewal. Default: `1800`. */
  readonly renewDurationSeconds?: number;
  /** Lifecycle action taken on `close()` for provisioned sandboxes ("delete" default, "pause", or "keep"). */
  readonly onClose?: "delete" | "pause" | "keep";
  /** Optional custom `fetch` implementation for testing or custom TLS/mTLS agents. */
  readonly fetch?: typeof globalThis.fetch;
}
