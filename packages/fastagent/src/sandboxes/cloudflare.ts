/**
 * Cloudflare Sandbox `SandboxProvider` adapter (`@fastagent-sh/fastagent/sandboxes/cloudflare`) and paired
 * Worker HTTP gateway (`cloudflareSandboxWorkerHandler`).
 *
 * Aligns with Cloudflare Sandbox SDK 1.0 (`@cloudflare/sandbox@^1.0.0` `Files` + native Durable Object
 * `this.ctx.container.exec`), supporting both:
 * 1. Direct container mode (`createContainer`): drives a `CloudflareContainerLike` + `Files` handle directly
 *    (zero extra network hop; works in Cloudflare Workers with `nodejs_compat` or custom bridges).
 * 2. Remote Worker gateway mode (`url` / `CLOUDFLARE_SANDBOX_URL`): connects any Node/Bun FastAgent host over
 *    authenticated HTTP + NDJSON streaming to a Cloudflare Worker hosting `cloudflareSandboxWorkerHandler()`.
 */
import { posix } from "node:path";
import {
  SandboxError,
  type SandboxErrorCode,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxFileInfo,
  type SandboxFileKind,
  type SandboxOpenContext,
  type SandboxProvider,
  type SandboxSession,
} from "../harness.ts";
import { secretEquals } from "../http/secret.ts";
import { readOptionalEnv } from "../process-env.ts";
import {
  assertValidSandboxMode,
  createRemoteSessionLifecycle,
  loadOptionalSandboxPeer,
  sliceReadBytes,
  stageRemoteWorkspace,
} from "./shared.ts";

const DEFAULT_CLOUDFLARE_WORKDIR = "/workspace";
const DEFAULT_EXTRA_STAGE_ROOT = "/tmp/fastagent-extra-ro";
const CLOUDFLARE_PACKAGE_NAME = "@cloudflare/sandbox";
const SANDBOX_PATH_HEADER = "x-fastagent-sandbox-path";
const SANDBOX_ERROR_CODE_HEADER = "x-fastagent-sandbox-error-code";

export interface CloudflareProcessLike {
  readonly stdout: ReadableStream<Uint8Array> | null;
  readonly stderr: ReadableStream<Uint8Array> | null;
  readonly exitCode: Promise<number>;
  kill?(signal?: number): void;
}

export interface CloudflareExecOptionsLike {
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly signal?: AbortSignal;
}

export interface CloudflareContainerLike {
  exec(command: string[], options?: CloudflareExecOptionsLike): Promise<CloudflareProcessLike>;
  destroy?(error?: unknown): Promise<void> | void;
}

export interface CloudflareFileStatLike {
  readonly type: string;
  readonly size: bigint | number;
  readonly modifiedAt: Date;
}

export interface CloudflareDirectoryEntryLike {
  readonly name: string;
  readonly type: string;
}

export interface CloudflareFilesLike {
  readFile(path: string, options?: { readonly signal?: AbortSignal }): Promise<Response>;
  writeFile(
    path: string,
    content: string | Uint8Array | ArrayBuffer,
    options?: { readonly signal?: AbortSignal },
  ): Promise<void>;
  lstat(path: string, options?: { readonly signal?: AbortSignal }): Promise<CloudflareFileStatLike>;
  readDirectory(
    path: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<readonly CloudflareDirectoryEntryLike[]>;
  mkdir(path: string, options?: { readonly recursive?: boolean; readonly signal?: AbortSignal }): Promise<void>;
  rename(source: string, destination: string, options?: { readonly signal?: AbortSignal }): Promise<void>;
  remove(
    path: string,
    options?: { readonly recursive?: boolean; readonly force?: boolean; readonly signal?: AbortSignal },
  ): Promise<void>;
}

export interface CloudflareSandboxTarget {
  readonly id: string;
  readonly container: CloudflareContainerLike;
  /** Optional pre-built `@cloudflare/sandbox` `Files` instance; lazy-instantiated from `container` when omitted. */
  readonly files?: CloudflareFilesLike;
}

interface CloudflareSandboxModuleLike {
  readonly Files?: new (container: CloudflareContainerLike) => CloudflareFilesLike;
}

export interface CloudflareSandboxProviderOptions {
  /** Remote POSIX workspace path inside the Cloudflare container. Default: `"/workspace"`. */
  readonly workdir?: string;
  /** Remote POSIX root where read-only `extraReadableRoots` (e.g. `skills/`) are staged. */
  readonly extraStageRoot?: string;
  /** Base URL of a Cloudflare Worker exposing `cloudflareSandboxWorkerHandler()` (or `CLOUDFLARE_SANDBOX_URL`). */
  readonly url?: string;
  /** Bearer token authenticating requests to the Worker gateway (or `CLOUDFLARE_SANDBOX_TOKEN`). */
  readonly apiKey?: string;
  /** Optional custom `fetch` implementation for Worker gateway calls (useful for service bindings or L1 tests). */
  readonly fetch?: typeof fetch;
  /** Shell prefix for string commands. Default: `["/bin/sh", "-c"]`. */
  readonly shell?: readonly string[];
  /** Seed host `ctx.workdir` files into the remote workspace on open (excluding `.state`/`.fastagent`/`.env*`/`node_modules`). Default: `true`. */
  readonly syncWorkspace?: boolean;
  /** Destroy the container on `session.close()`. Default: `true`. */
  readonly destroyOnClose?: boolean;
  /** Direct container factory (Cloudflare Sandbox 1.0 `this.ctx.container` + optional `Files`) bypassing the HTTP gateway. */
  readonly createContainer?: (ctx: SandboxOpenContext) => Promise<CloudflareSandboxTarget>;
}

export interface CloudflareSandboxGatewayOptions {
  /** Resolve or start the Durable Object container target for `sessionId` (and optional `instanceName`). */
  readonly getSandbox: (request: {
    readonly sessionId: string;
    readonly instanceName?: string;
  }) => Promise<CloudflareSandboxTarget> | CloudflareSandboxTarget;
  /** Bearer token required in `Authorization: Bearer <token>`. Required unless `allowUnauthenticated: true`. */
  readonly apiKey?: string;
  /** Explicitly opt out of Bearer auth (only for private Cloudflare Service Binding Workers never exposed publicly). */
  readonly allowUnauthenticated?: boolean;
  /** Optional `Files` constructor override (defaults to lazy `@cloudflare/sandbox` `Files` when `target.files` is omitted). */
  readonly Files?: new (
    container: CloudflareContainerLike,
  ) => CloudflareFilesLike;
  /** Shell prefix for string commands. Default: `["/bin/sh", "-c"]`. */
  readonly shell?: readonly string[];
}

interface RemoteFsBackend {
  readonly id: string;
  stat(
    remotePath: string,
    signal?: AbortSignal,
  ): Promise<{ readonly kind: SandboxFileKind; readonly size: number; readonly mtimeMs: number } | undefined>;
  readBytes(remotePath: string, signal?: AbortSignal): Promise<Uint8Array>;
  writeBytes(remotePath: string, content: string | Uint8Array, signal?: AbortSignal): Promise<void>;
  listDir(
    remotePath: string,
    signal?: AbortSignal,
  ): Promise<
    readonly {
      readonly name: string;
      readonly kind: SandboxFileKind;
      readonly size: number;
      readonly mtimeMs: number;
    }[]
  >;
  mkdir(remotePath: string, recursive: boolean, signal?: AbortSignal): Promise<void>;
  remove(remotePath: string, recursive: boolean, force: boolean, signal?: AbortSignal): Promise<void>;
  rename(sourcePath: string, destinationPath: string, signal?: AbortSignal): Promise<void>;
  exec(params: {
    readonly command: string | readonly string[];
    readonly cwd: string;
    readonly env: Record<string, string>;
    readonly signal: AbortSignal;
    readonly onOutput?: (chunk: { readonly stream: "stdout" | "stderr"; readonly text: string }) => void;
  }): Promise<SandboxExecResult>;
  destroy(): Promise<void>;
}

const VALID_SANDBOX_ERROR_CODES: ReadonlySet<string> = new Set<SandboxErrorCode>([
  "aborted",
  "timeout",
  "permission_denied",
  "not_found",
  "not_directory",
  "is_directory",
  "invalid",
  "unavailable",
  "spawn_error",
  "unknown",
]);

function isNotFoundError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown; status?: unknown }).code;
  const status = (error as { status?: unknown }).status;
  if (code === "ENOENT" || status === 404) return true;
  return /\bENOENT\b|no such file|not found/i.test(error.message);
}

function classifyCloudflareError(error: unknown, path?: string): SandboxError {
  if (error instanceof SandboxError) return error;
  const err = error instanceof Error ? error : new Error(String(error));
  const code = (err as { code?: unknown }).code;
  let mapped: SandboxErrorCode = "unknown";
  if (err.name === "AbortError" || code === "ABORT_ERR") {
    mapped = "aborted";
  } else if (err.name === "TimeoutError" || /timed?\s*out/i.test(err.message)) {
    mapped = "timeout";
  } else if (isNotFoundError(err)) {
    mapped = "not_found";
  } else if (code === "EISDIR" || /is a directory/i.test(err.message)) {
    mapped = "is_directory";
  } else if (code === "ENOTDIR" || /not a directory/i.test(err.message)) {
    mapped = "not_directory";
  } else if (code === "EACCES" || code === "EPERM" || code === "EROFS" || /permission denied/i.test(err.message)) {
    mapped = "permission_denied";
  } else if (code === "EINVAL" || err.name === "TypeError") {
    mapped = "invalid";
  } else if (err.name === "SandboxProtocolError" || code === "ENOTEMPTY") {
    mapped = code === "ENOTEMPTY" ? "invalid" : "unavailable";
  }
  return new SandboxError(mapped, err.message, {
    ...(path === undefined ? {} : { path }),
    cause: err,
  });
}

function mapFileKind(type: string | undefined): SandboxFileKind {
  if (type === "directory" || type === "dir") return "directory";
  if (type === "symlink") return "symlink";
  return "file";
}

function toCommandArgv(command: string | readonly string[], shell: readonly string[]): string[] {
  if (typeof command === "string") return [...shell, command];
  if (command.length === 0) throw new SandboxError("invalid", "Command argv must not be empty");
  return [...command];
}

async function drainByteStream(
  stream: ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
  onText: ((text: string) => void) | undefined,
): Promise<void> {
  if (stream === null) return;
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > 0 && onText !== undefined) {
        const text = decoder.decode(value, { stream: true });
        if (text.length > 0) onText(text);
      }
    }
    const tail = decoder.decode();
    if (tail.length > 0 && onText !== undefined) onText(tail);
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

async function resolveFilesInstance(
  target: CloudflareSandboxTarget,
  searchRoots: readonly string[],
  customFilesCtor?: new (container: CloudflareContainerLike) => CloudflareFilesLike,
): Promise<CloudflareFilesLike> {
  if (target.files !== undefined) return target.files;
  if (customFilesCtor !== undefined) return new customFilesCtor(target.container);
  const mod = await loadOptionalSandboxPeer<CloudflareSandboxModuleLike>(
    CLOUDFLARE_PACKAGE_NAME,
    "Cloudflare SandboxProvider",
    searchRoots,
  );
  if (typeof mod.Files !== "function") {
    throw new SandboxError("unavailable", 'Loaded "@cloudflare/sandbox" module does not export Files');
  }
  return new mod.Files(target.container);
}

function createDirectContainerBackend(
  target: CloudflareSandboxTarget,
  files: CloudflareFilesLike,
  shell: readonly string[],
): RemoteFsBackend {
  return {
    id: target.id,

    async stat(remotePath, signal) {
      try {
        const st = await files.lstat(remotePath, signal === undefined ? undefined : { signal });
        return {
          kind: mapFileKind(st.type),
          size: typeof st.size === "bigint" ? Number(st.size) : st.size,
          mtimeMs: st.modifiedAt instanceof Date ? st.modifiedAt.getTime() : 0,
        };
      } catch (error) {
        if (isNotFoundError(error)) return undefined;
        throw classifyCloudflareError(error, remotePath);
      }
    },

    async readBytes(remotePath, signal) {
      const st = await this.stat(remotePath, signal);
      if (st === undefined) {
        throw new SandboxError("not_found", `File not found: ${remotePath}`, { path: remotePath });
      }
      if (st.kind === "directory") {
        throw new SandboxError("is_directory", `Cannot read directory: ${remotePath}`, { path: remotePath });
      }
      try {
        const resp = await files.readFile(remotePath, signal === undefined ? undefined : { signal });
        return new Uint8Array(await resp.arrayBuffer());
      } catch (error) {
        throw classifyCloudflareError(error, remotePath);
      }
    },

    async writeBytes(remotePath, content, signal) {
      try {
        const parent = posix.dirname(remotePath);
        if (parent !== "/" && parent !== ".") {
          await files.mkdir(parent, { recursive: true, ...(signal === undefined ? {} : { signal }) });
        }
        await files.writeFile(remotePath, content, signal === undefined ? undefined : { signal });
      } catch (error) {
        throw classifyCloudflareError(error, remotePath);
      }
    },

    async listDir(remotePath, signal) {
      try {
        const entries = await files.readDirectory(remotePath, signal === undefined ? undefined : { signal });
        const out: {
          readonly name: string;
          readonly kind: SandboxFileKind;
          readonly size: number;
          readonly mtimeMs: number;
        }[] = [];
        for (const entry of entries) {
          const childPath = posix.join(remotePath, entry.name);
          const st = await this.stat(childPath, signal);
          out.push({
            name: entry.name,
            kind: st?.kind ?? mapFileKind(entry.type),
            size: st?.size ?? 0,
            mtimeMs: st?.mtimeMs ?? 0,
          });
        }
        return out.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      } catch (error) {
        throw classifyCloudflareError(error, remotePath);
      }
    },

    async mkdir(remotePath, recursive, signal) {
      try {
        await files.mkdir(remotePath, { recursive, ...(signal === undefined ? {} : { signal }) });
      } catch (error) {
        throw classifyCloudflareError(error, remotePath);
      }
    },

    async remove(remotePath, recursive, force, signal) {
      try {
        const st = await this.stat(remotePath, signal);
        if (st === undefined) {
          if (force) return;
          throw new SandboxError("not_found", `Path not found: ${remotePath}`, { path: remotePath });
        }
        if (st.kind === "directory" && !recursive) {
          throw new SandboxError("is_directory", `Cannot remove directory without recursive: ${remotePath}`, {
            path: remotePath,
          });
        }
        await files.remove(remotePath, { recursive, force, ...(signal === undefined ? {} : { signal }) });
      } catch (error) {
        throw classifyCloudflareError(error, remotePath);
      }
    },

    async rename(sourcePath, destinationPath, signal) {
      try {
        const destParent = posix.dirname(destinationPath);
        if (destParent !== "/" && destParent !== ".") {
          await files.mkdir(destParent, { recursive: true, ...(signal === undefined ? {} : { signal }) });
        }
        await files.rename(sourcePath, destinationPath, signal === undefined ? undefined : { signal });
      } catch (error) {
        throw classifyCloudflareError(error, sourcePath);
      }
    },

    async exec({ command, cwd, env, signal, onOutput }) {
      const argv = toCommandArgv(command, shell);
      const proc = await target.container.exec(argv, { cwd, env, signal });
      const onAbort = () => {
        try {
          proc.kill?.(9);
        } catch {
          // Process may have already exited.
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
      try {
        const [, , exitCode] = await Promise.all([
          drainByteStream(
            proc.stdout,
            signal,
            onOutput === undefined ? undefined : (text) => onOutput({ stream: "stdout", text }),
          ),
          drainByteStream(
            proc.stderr,
            signal,
            onOutput === undefined ? undefined : (text) => onOutput({ stream: "stderr", text }),
          ),
          proc.exitCode,
        ]);
        return { exitCode };
      } catch (error) {
        throw classifyCloudflareError(error);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },

    async destroy() {
      await target.container.destroy?.();
    },
  };
}

function errorStatusOf(code: SandboxErrorCode): number {
  switch (code) {
    case "not_found":
      return 404;
    case "permission_denied":
      return 403;
    case "invalid":
    case "is_directory":
    case "not_directory":
      return 400;
    case "timeout":
      return 504;
    case "unavailable":
      return 503;
    case "aborted":
      return 499;
    default:
      return 500;
  }
}

function gatewayErrorResponse(error: unknown, path?: string): Response {
  const classified = classifyCloudflareError(error, path);
  return Response.json(
    { error: { code: classified.code, message: classified.message } },
    {
      status: errorStatusOf(classified.code),
      headers: { [SANDBOX_ERROR_CODE_HEADER]: classified.code },
    },
  );
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

function requireJsonRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SandboxError("invalid", "Request body must be a JSON object");
  }
  return value as Record<string, unknown>;
}

function requireAbsoluteRemotePath(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0") || !posix.isAbsolute(value)) {
    throw new SandboxError("invalid", `${field} must be a non-empty absolute POSIX path`);
  }
  return value;
}

function requireGatewayCommand(value: unknown): string | readonly string[] {
  if (typeof value === "string") {
    if (value.length === 0) throw new SandboxError("invalid", "command must not be empty");
    return value;
  }
  if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string")) {
    return value as readonly string[];
  }
  throw new SandboxError("invalid", "command must be a non-empty string or string[]");
}

function requireGatewayEnv(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SandboxError("invalid", "env must be a string record");
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== "string") throw new SandboxError("invalid", `env.${k} must be a string`);
    out[k] = v;
  }
  return out;
}

function checkGatewayAuth(request: Request, apiKey: string | undefined): Response | undefined {
  if (apiKey === undefined) return undefined;
  const header = request.headers.get("authorization");
  const match = header ? /^Bearer\s+(\S+)$/i.exec(header.trim()) : null;
  if (!match?.[1] || !secretEquals(match[1], apiKey)) {
    return Response.json(
      { error: { code: "permission_denied", message: "Unauthorized Cloudflare Sandbox gateway request" } },
      { status: 401, headers: { [SANDBOX_ERROR_CODE_HEADER]: "permission_denied" } },
    );
  }
  return undefined;
}

/**
 * Create a Web Standard Fetch handler to deploy inside a Cloudflare Worker alongside your Durable Object container
 * (`this.ctx.container` + `@cloudflare/sandbox` `Files`), allowing Node/Bun FastAgent hosts to connect via
 * `createCloudflareSandboxProvider({ url, apiKey })`.
 */
export function cloudflareSandboxWorkerHandler(
  options: CloudflareSandboxGatewayOptions,
): (request: Request) => Promise<Response> {
  const configuredKey = options.apiKey?.trim() ?? "";
  if (configuredKey === "" && options.allowUnauthenticated !== true) {
    throw new SandboxError(
      "invalid",
      "cloudflareSandboxWorkerHandler requires a non-empty apiKey (or set allowUnauthenticated: true explicitly for private service-binding-only Workers)",
    );
  }
  const activeApiKey = configuredKey === "" ? undefined : configuredKey;
  const shell = options.shell ?? ["/bin/sh", "-c"];

  return async (request: Request): Promise<Response> => {
    const authError = checkGatewayAuth(request, activeApiKey);
    if (authError !== undefined) return authError;

    const url = new URL(request.url);
    const pathname = stripTrailingSlashes(url.pathname) || "/";

    if (request.method === "POST" && pathname === "/v1/sessions") {
      try {
        const body = (await request.json().catch(() => ({}))) as {
          readonly sessionId?: string;
          readonly instanceName?: string;
        };
        const sessionId =
          typeof body.sessionId === "string" && body.sessionId.trim() !== ""
            ? body.sessionId.trim()
            : (body.instanceName ?? "default");
        const target = await options.getSandbox({
          sessionId,
          ...(body.instanceName === undefined ? {} : { instanceName: body.instanceName }),
        });
        return Response.json({ id: target.id });
      } catch (error) {
        return gatewayErrorResponse(error);
      }
    }

    const sessionMatch = /^\/v1\/sessions\/([^/]+)(?:\/(.+))?$/.exec(pathname);
    if (sessionMatch === null) {
      return Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 });
    }
    let sessionId: string;
    try {
      sessionId = decodeURIComponent(sessionMatch[1] as string);
    } catch {
      return gatewayErrorResponse(new SandboxError("invalid", "Invalid sessionId encoding"));
    }
    const action = sessionMatch[2] ?? "";

    let backend: RemoteFsBackend;
    try {
      const target = await options.getSandbox({ sessionId });
      const files = await resolveFilesInstance(target, [], options.Files);
      backend = createDirectContainerBackend(target, files, shell);
    } catch (error) {
      return gatewayErrorResponse(error);
    }

    if (request.method === "DELETE" && action === "") {
      try {
        await backend.destroy();
        return Response.json({ ok: true });
      } catch (error) {
        return gatewayErrorResponse(error);
      }
    }

    if (request.method !== "POST") {
      return Response.json({ error: { code: "invalid", message: "Method not allowed" } }, { status: 405 });
    }

    try {
      if (action === "fs/write") {
        const remotePath = requireAbsoluteRemotePath(request.headers.get(SANDBOX_PATH_HEADER), SANDBOX_PATH_HEADER);
        const bytes = new Uint8Array(await request.arrayBuffer());
        await backend.writeBytes(remotePath, bytes, request.signal);
        return Response.json({ ok: true });
      }

      const body = requireJsonRecord(await request.json());
      switch (action) {
        case "fs/stat": {
          const stat = await backend.stat(requireAbsoluteRemotePath(body.path, "path"), request.signal);
          return Response.json({ stat: stat ?? null });
        }
        case "fs/read": {
          const bytes = await backend.readBytes(requireAbsoluteRemotePath(body.path, "path"), request.signal);
          return new Response(new Uint8Array(bytes), {
            status: 200,
            headers: { "content-type": "application/octet-stream" },
          });
        }
        case "fs/list": {
          const entries = await backend.listDir(requireAbsoluteRemotePath(body.path, "path"), request.signal);
          return Response.json({ entries });
        }
        case "fs/mkdir": {
          await backend.mkdir(requireAbsoluteRemotePath(body.path, "path"), body.recursive !== false, request.signal);
          return Response.json({ ok: true });
        }
        case "fs/remove": {
          await backend.remove(
            requireAbsoluteRemotePath(body.path, "path"),
            body.recursive === true,
            body.force === true,
            request.signal,
          );
          return Response.json({ ok: true });
        }
        case "fs/rename": {
          await backend.rename(
            requireAbsoluteRemotePath(body.source, "source"),
            requireAbsoluteRemotePath(body.destination, "destination"),
            request.signal,
          );
          return Response.json({ ok: true });
        }
        case "exec": {
          const command = requireGatewayCommand(body.command);
          const cwd = body.cwd === undefined ? DEFAULT_CLOUDFLARE_WORKDIR : requireAbsoluteRemotePath(body.cwd, "cwd");
          const env = requireGatewayEnv(body.env);
          const encoder = new TextEncoder();
          const streamAbort = new AbortController();
          const onRequestAbort = () => streamAbort.abort();
          request.signal.addEventListener("abort", onRequestAbort, { once: true });
          if (request.signal.aborted) streamAbort.abort();
          let streamClosed = false;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              const send = (frame: Record<string, unknown>) => {
                if (streamClosed) return;
                try {
                  controller.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`));
                } catch {
                  streamClosed = true;
                }
              };
              const closeStream = () => {
                if (streamClosed) return;
                streamClosed = true;
                try {
                  controller.close();
                } catch {
                  // Stream already cancelled or closed by consumer.
                }
              };
              void backend
                .exec({
                  command,
                  cwd,
                  env,
                  signal: streamAbort.signal,
                  onOutput: (chunk) => send({ type: chunk.stream, text: chunk.text }),
                })
                .then(
                  (result) => {
                    send({ type: "exit", exitCode: result.exitCode });
                    closeStream();
                  },
                  (error: unknown) => {
                    const classified = classifyCloudflareError(error);
                    send({ type: "error", code: classified.code, message: classified.message });
                    closeStream();
                  },
                )
                .finally(() => {
                  request.signal.removeEventListener("abort", onRequestAbort);
                });
            },
            cancel() {
              streamClosed = true;
              streamAbort.abort();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "application/x-ndjson; charset=utf-8" },
          });
        }
        default:
          return Response.json({ error: { code: "not_found", message: `Unknown action: ${action}` } }, { status: 404 });
      }
    } catch (error) {
      return gatewayErrorResponse(error);
    }
  };
}

async function parseGatewayError(response: Response, path?: string): Promise<SandboxError> {
  const headerCode = response.headers.get(SANDBOX_ERROR_CODE_HEADER);
  let code: SandboxErrorCode =
    headerCode !== null && VALID_SANDBOX_ERROR_CODES.has(headerCode) ? (headerCode as SandboxErrorCode) : "unknown";
  let message = `Cloudflare Sandbox gateway returned HTTP ${String(response.status)}`;
  try {
    const body = (await response.json()) as { error?: { code?: string; message?: string } };
    if (body.error?.code && VALID_SANDBOX_ERROR_CODES.has(body.error.code)) {
      code = body.error.code as SandboxErrorCode;
    }
    if (typeof body.error?.message === "string" && body.error.message.length > 0) {
      message = body.error.message;
    }
  } catch {
    // Non-JSON error body
  }
  if (code === "unknown") {
    if (response.status === 401 || response.status === 403) code = "permission_denied";
    else if (response.status === 404) code = "not_found";
    else if (response.status === 400) code = "invalid";
    else if (response.status === 503) code = "unavailable";
    else if (response.status === 504) code = "timeout";
  }
  return new SandboxError(code, message, path === undefined ? undefined : { path });
}

async function createHttpGatewayBackend(options: {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly fetchFn: typeof fetch;
  readonly instanceName: string;
}): Promise<RemoteFsBackend> {
  const rootUrl = stripTrailingSlashes(options.baseUrl);
  const authHeaders = (): Record<string, string> =>
    options.apiKey === undefined || options.apiKey === "" ? {} : { authorization: `Bearer ${options.apiKey}` };

  const createdResp = await options.fetchFn(`${rootUrl}/v1/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...authHeaders() },
    body: JSON.stringify({ instanceName: options.instanceName }),
  });
  if (!createdResp.ok) throw await parseGatewayError(createdResp);
  const created = (await createdResp.json()) as { id?: string };
  const sessionId = created.id ?? options.instanceName;
  const sessionUrl = `${rootUrl}/v1/sessions/${encodeURIComponent(sessionId)}`;

  const postJson = async <T>(
    action: string,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
    path?: string,
  ): Promise<T> => {
    const resp = await options.fetchFn(`${sessionUrl}/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify(payload),
      ...(signal === undefined ? {} : { signal }),
    });
    if (!resp.ok) throw await parseGatewayError(resp, path);
    return (await resp.json()) as T;
  };

  return {
    id: sessionId,

    async stat(remotePath, signal) {
      const data = await postJson<{
        stat: { readonly kind: SandboxFileKind; readonly size: number; readonly mtimeMs: number } | null;
      }>("fs/stat", { path: remotePath }, signal, remotePath);
      return data.stat ?? undefined;
    },

    async readBytes(remotePath, signal) {
      const resp = await options.fetchFn(`${sessionUrl}/fs/read`, {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders() },
        body: JSON.stringify({ path: remotePath }),
        ...(signal === undefined ? {} : { signal }),
      });
      if (!resp.ok) throw await parseGatewayError(resp, remotePath);
      return new Uint8Array(await resp.arrayBuffer());
    },

    async writeBytes(remotePath, content, signal) {
      const body = typeof content === "string" ? new TextEncoder().encode(content) : new Uint8Array(content);
      const resp = await options.fetchFn(`${sessionUrl}/fs/write`, {
        method: "POST",
        headers: {
          "content-type": "application/octet-stream",
          [SANDBOX_PATH_HEADER]: remotePath,
          ...authHeaders(),
        },
        body,
        ...(signal === undefined ? {} : { signal }),
      });
      if (!resp.ok) throw await parseGatewayError(resp, remotePath);
    },

    async listDir(remotePath, signal) {
      const data = await postJson<{
        entries: readonly {
          readonly name: string;
          readonly kind: SandboxFileKind;
          readonly size: number;
          readonly mtimeMs: number;
        }[];
      }>("fs/list", { path: remotePath }, signal, remotePath);
      return data.entries;
    },

    async mkdir(remotePath, recursive, signal) {
      await postJson("fs/mkdir", { path: remotePath, recursive }, signal, remotePath);
    },

    async remove(remotePath, recursive, force, signal) {
      await postJson("fs/remove", { path: remotePath, recursive, force }, signal, remotePath);
    },

    async rename(sourcePath, destinationPath, signal) {
      await postJson("fs/rename", { source: sourcePath, destination: destinationPath }, signal, sourcePath);
    },

    async exec({ command, cwd, env, signal, onOutput }) {
      const resp = await options.fetchFn(`${sessionUrl}/exec`, {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders() },
        body: JSON.stringify({ command, cwd, env }),
        signal,
      });
      if (!resp.ok) throw await parseGatewayError(resp);
      if (resp.body === null) {
        throw new SandboxError("unavailable", "Cloudflare Sandbox gateway returned an empty exec stream");
      }
      const reader = resp.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";
      let exitCode: number | undefined;
      const processLine = (line: string): void => {
        const trimmed = line.trim();
        if (trimmed === "") return;
        const frame = JSON.parse(trimmed) as {
          type?: string;
          text?: string;
          exitCode?: number;
          code?: string;
          message?: string;
        };
        if (frame.type === "stdout" || frame.type === "stderr") {
          if (typeof frame.text === "string" && frame.text.length > 0) {
            onOutput?.({ stream: frame.type, text: frame.text });
          }
        } else if (frame.type === "exit" && typeof frame.exitCode === "number") {
          exitCode = frame.exitCode;
        } else if (frame.type === "error") {
          const code =
            typeof frame.code === "string" && VALID_SANDBOX_ERROR_CODES.has(frame.code)
              ? (frame.code as SandboxErrorCode)
              : "unknown";
          throw new SandboxError(code, frame.message ?? "Cloudflare Sandbox exec failed");
        }
      };
      const onAbort = () => {
        void reader.cancel().catch(() => undefined);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let newline = buffer.indexOf("\n");
          while (newline !== -1) {
            processLine(buffer.slice(0, newline));
            buffer = buffer.slice(newline + 1);
            newline = buffer.indexOf("\n");
          }
        }
        buffer += decoder.decode();
        if (buffer.trim() !== "") processLine(buffer);
      } finally {
        signal.removeEventListener("abort", onAbort);
        reader.releaseLock();
      }
      if (exitCode === undefined) {
        throw new SandboxError("unavailable", "Cloudflare Sandbox exec stream ended without an exit frame");
      }
      return { exitCode };
    },

    async destroy() {
      const resp = await options.fetchFn(sessionUrl, {
        method: "DELETE",
        headers: authHeaders(),
      });
      if (!resp.ok && resp.status !== 404) {
        throw await parseGatewayError(resp);
      }
    },
  };
}

/** Create a Cloudflare Sandbox `SandboxProvider` compatible with both `pi-durable` and `dsh`. */
export function createCloudflareSandboxProvider(options: CloudflareSandboxProviderOptions = {}): SandboxProvider {
  const remoteWorkdir = options.workdir ?? DEFAULT_CLOUDFLARE_WORKDIR;
  const extraStageRoot = options.extraStageRoot ?? DEFAULT_EXTRA_STAGE_ROOT;
  const shell = options.shell ?? ["/bin/sh", "-c"];
  const syncWorkspace = options.syncWorkspace ?? true;
  const destroyOnClose = options.destroyOnClose ?? true;

  if (!posix.isAbsolute(remoteWorkdir)) {
    throw new SandboxError("invalid", `Cloudflare Sandbox workdir must be an absolute POSIX path: ${remoteWorkdir}`);
  }
  if (!posix.isAbsolute(extraStageRoot)) {
    throw new SandboxError(
      "invalid",
      `Cloudflare Sandbox extraStageRoot must be an absolute POSIX path: ${extraStageRoot}`,
    );
  }

  return {
    name: "cloudflare",
    secretNames: ["CLOUDFLARE_SANDBOX_URL", "CLOUDFLARE_SANDBOX_TOKEN"],

    async open(ctx: SandboxOpenContext): Promise<SandboxSession> {
      assertValidSandboxMode(ctx.mode);

      let backend: RemoteFsBackend;
      if (options.createContainer !== undefined) {
        const target = await options.createContainer(ctx);
        try {
          const files = await resolveFilesInstance(target, [ctx.workdir, ...(ctx.extraReadableRoots ?? [])]);
          backend = createDirectContainerBackend(target, files, shell);
        } catch (error) {
          if (destroyOnClose) await Promise.resolve(target.container.destroy?.()).catch(() => undefined);
          throw classifyCloudflareError(error);
        }
      } else {
        const resolvedUrl =
          options.url ?? ctx.secrets?.CLOUDFLARE_SANDBOX_URL ?? readOptionalEnv("CLOUDFLARE_SANDBOX_URL");
        if (resolvedUrl === undefined || resolvedUrl.trim() === "") {
          throw new SandboxError(
            "unavailable",
            "Cloudflare SandboxProvider requires CLOUDFLARE_SANDBOX_URL (a Cloudflare Worker exposing cloudflareSandboxWorkerHandler()) or a direct createContainer() callback",
          );
        }
        const resolvedApiKey =
          options.apiKey ?? ctx.secrets?.CLOUDFLARE_SANDBOX_TOKEN ?? readOptionalEnv("CLOUDFLARE_SANDBOX_TOKEN");
        try {
          backend = await createHttpGatewayBackend({
            baseUrl: resolvedUrl,
            ...(resolvedApiKey === undefined ? {} : { apiKey: resolvedApiKey }),
            fetchFn: options.fetch ?? fetch,
            instanceName: ctx.instanceName,
          });
        } catch (error) {
          throw classifyCloudflareError(error);
        }
      }

      try {
        const router = await stageRemoteWorkspace({
          ctx,
          remoteWorkdir,
          extraStageRoot,
          syncWorkspace,
          makeDir: (remotePath) => backend.mkdir(remotePath, true),
          uploadFiles: async (staged) => {
            for (const file of staged) {
              await backend.writeBytes(file.remotePath, file.bytes);
            }
          },
        });
        const lifecycle = createRemoteSessionLifecycle(destroyOnClose ? () => backend.destroy() : undefined);

        return {
          id: `cloudflare:${backend.id}`,
          workdir: router.workdir,
          mode: ctx.mode,

          resolvePath(path: string, access: "read" | "write" = "read"): string {
            return access === "write" ? router.resolveWrite(path).virtualPath : router.resolveRead(path).virtualPath;
          },

          async stat(path: string, signal?: AbortSignal): Promise<SandboxFileInfo | undefined> {
            lifecycle.ensureOpen(signal, path);
            const { virtualPath, remotePath } = router.resolveRead(path);
            const st = await backend.stat(remotePath, signal);
            if (st === undefined) return undefined;
            return {
              name: posix.basename(virtualPath),
              path: virtualPath,
              kind: st.kind,
              size: st.size,
              mtimeMs: st.mtimeMs,
            };
          },

          async readBytes(
            path: string,
            readOpts?: { readonly offset?: number; readonly length?: number; readonly signal?: AbortSignal },
          ): Promise<Uint8Array> {
            lifecycle.ensureOpen(readOpts?.signal, path);
            const { remotePath } = router.resolveRead(path);
            const bytes = await backend.readBytes(remotePath, readOpts?.signal);
            return sliceReadBytes(bytes, readOpts?.offset, readOpts?.length);
          },

          async writeBytes(path: string, content: string | Uint8Array, signal?: AbortSignal): Promise<void> {
            lifecycle.ensureOpen(signal, path);
            const { remotePath } = router.resolveWrite(path, "Write");
            await backend.writeBytes(remotePath, content, signal);
          },

          async listDir(path: string, signal?: AbortSignal): Promise<readonly SandboxFileInfo[]> {
            lifecycle.ensureOpen(signal, path);
            const { virtualPath, remotePath } = router.resolveRead(path);
            const entries = await backend.listDir(remotePath, signal);
            return entries.map((entry) => ({
              name: entry.name,
              path: posix.join(virtualPath, entry.name),
              kind: entry.kind,
              size: entry.size,
              mtimeMs: entry.mtimeMs,
            }));
          },

          async mkdir(
            path: string,
            mkdirOpts?: { readonly recursive?: boolean; readonly signal?: AbortSignal },
          ): Promise<void> {
            lifecycle.ensureOpen(mkdirOpts?.signal, path);
            const { remotePath } = router.resolveWrite(path, "Create directory");
            await backend.mkdir(remotePath, mkdirOpts?.recursive ?? true, mkdirOpts?.signal);
          },

          async remove(
            path: string,
            rmOpts?: { readonly recursive?: boolean; readonly force?: boolean; readonly signal?: AbortSignal },
          ): Promise<void> {
            lifecycle.ensureOpen(rmOpts?.signal, path);
            const { remotePath } = router.resolveWrite(path, "Remove");
            await backend.remove(remotePath, rmOpts?.recursive === true, rmOpts?.force === true, rmOpts?.signal);
          },

          async rename(sourcePath: string, destinationPath: string, signal?: AbortSignal): Promise<void> {
            lifecycle.ensureOpen(signal, sourcePath);
            const src = router.resolveWrite(sourcePath, "Rename");
            const dest = router.resolveWrite(destinationPath, "Rename");
            await backend.rename(src.remotePath, dest.remotePath, signal);
          },

          async exec(request: SandboxExecRequest): Promise<SandboxExecResult> {
            lifecycle.ensureOpen(request.signal);
            if (ctx.mode === "read-only") {
              throw new SandboxError("permission_denied", "Command execution denied: sandbox is in read-only mode");
            }
            const execCwd = router.resolveCwd(request.cwd);
            const env: Record<string, string> = request.env === undefined ? {} : { ...request.env };
            return lifecycle.runExec(
              request,
              (signal) =>
                backend.exec({
                  command: request.command,
                  cwd: execCwd,
                  env,
                  signal,
                  ...(request.onOutput === undefined ? {} : { onOutput: request.onOutput }),
                }),
              (error) => {
                throw classifyCloudflareError(error);
              },
            );
          },

          close: () => lifecycle.close(),
        };
      } catch (error) {
        if (destroyOnClose) await backend.destroy().catch(() => undefined);
        throw classifyCloudflareError(error);
      }
    },
  };
}
