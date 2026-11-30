/**
 * AAIF OpenSandbox `SandboxProvider` implementation over the Lifecycle API (`sandbox-lifecycle.yml`)
 * and Execd API (`execd-api.yaml`). Keeps all host secrets off the wire unless explicitly passed via
 * FastAgent's sanitized command `env`.
 */
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { posix } from "node:path";
import * as Redacted from "effect/Redacted";
import { agentError } from "@fastagent-sh/client/agent-api";
import {
  SandboxError,
  isPosixProtectedPath,
  resolveConfinedPath,
  resolvePosixConfinedPath,
  resolvePosixReadablePath,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxFileInfo,
  type SandboxFileKind,
  type SandboxOpenContext,
  type SandboxProvider,
  type SandboxSession,
} from "@fastagent-sh/fastagent/harness";
import { consumeExecdEventStream } from "./sse.ts";
import type { OpenSandboxCreateSpec, OpenSandboxProviderOptions, SecretTokenSource } from "./types.ts";

const DEFAULT_EXECD_PORT = 44772;
const DEFAULT_REMOTE_WORKDIR = "/workspace";
const DEFAULT_READY_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_RENEW_DURATION_SECONDS = 1_800;

interface LifecycleSandboxStatus {
  readonly id: string;
  readonly status?: {
    readonly state?: string;
    readonly reason?: string;
    readonly message?: string;
  };
}

interface LifecycleEndpointResponse {
  readonly endpoint: string;
  readonly headers?: Readonly<Record<string, string>>;
}

interface ExecdFileInfo {
  readonly path: string;
  readonly type?: string;
  readonly size: number;
  readonly modified_at?: string;
}

async function resolveSecretToken(source: SecretTokenSource | undefined): Promise<string | undefined> {
  if (source === undefined) return undefined;
  const raw = typeof source === "function" ? await source() : source;
  if (raw === undefined) return undefined;
  const plain = Redacted.isRedacted(raw) ? Redacted.value(raw) : raw;
  return plain === "" ? undefined : plain;
}

function stripTrailingSlash(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end--;
  return url.slice(0, end);
}

function normalizeEndpointUrl(endpoint: string, referenceBaseUrl: string): string {
  const trimmed = stripTrailingSlash(endpoint.trim());
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) return trimmed;
  const scheme = referenceBaseUrl.startsWith("https://") ? "https://" : "http://";
  return `${scheme}${trimmed}`;
}

function isLabelSeparator(ch: string): boolean {
  return ch === "-" || ch === "_" || ch === ".";
}

function sanitizeLabelValue(value: string): string {
  const replaced = value.replace(/[^A-Za-z0-9_.-]+/g, "-");
  let start = 0;
  let end = replaced.length;
  while (start < end && isLabelSeparator(replaced[start] as string)) start++;
  while (end > start && isLabelSeparator(replaced[end - 1] as string)) end--;
  let sliced = replaced.slice(start, Math.min(end, start + 63));
  while (sliced.length > 0 && isLabelSeparator(sliced[sliced.length - 1] as string)) {
    sliced = sliced.slice(0, -1);
  }
  return sliced || "fastagent";
}

function buildCreatePayload(spec: OpenSandboxCreateSpec | undefined, instanceName: string): Record<string, unknown> {
  const effective = spec ?? { image: { uri: "ubuntu:24.04" } };
  const hasPool = effective.poolRef !== undefined || effective.extensions?.poolRef !== undefined;
  const hasSnapshotOrTemplate = effective.snapshotId !== undefined || effective.templateId !== undefined;
  const image = effective.image ?? (!hasPool && !hasSnapshotOrTemplate ? { uri: "ubuntu:24.04" } : undefined);

  const extensions: Record<string, string> = {
    ...(effective.extensions ?? {}),
    ...(effective.poolRef === undefined ? {} : { poolRef: effective.poolRef }),
  };

  const metadata: Record<string, string> = {
    "fastagent-instance": sanitizeLabelValue(instanceName),
    ...(effective.metadata ?? {}),
  };

  const resourceLimits =
    effective.templateId !== undefined
      ? undefined
      : (effective.resourceLimits ?? (!hasPool ? { cpu: "500m", memory: "512Mi" } : undefined));

  return {
    ...(image === undefined ? {} : { image }),
    ...(effective.snapshotId === undefined ? {} : { snapshotId: effective.snapshotId }),
    ...(effective.templateId === undefined ? {} : { templateId: effective.templateId }),
    ...(image !== undefined
      ? { entrypoint: effective.entrypoint ? [...effective.entrypoint] : ["tail", "-f", "/dev/null"] }
      : effective.entrypoint !== undefined
        ? { entrypoint: [...effective.entrypoint] }
        : {}),
    ...(effective.timeout === undefined ? {} : { timeout: effective.timeout }),
    ...(resourceLimits === undefined ? {} : { resourceLimits }),
    ...(effective.resourceRequests === undefined ? {} : { resourceRequests: effective.resourceRequests }),
    ...(effective.networkPolicy === undefined ? {} : { networkPolicy: effective.networkPolicy }),
    ...(effective.secureAccess === undefined ? {} : { secureAccess: effective.secureAccess }),
    metadata,
    ...(Object.keys(extensions).length === 0 ? {} : { extensions }),
  };
}

async function readErrorDetail(res: Response): Promise<string> {
  try {
    const text = await res.text();
    if (!text) return `HTTP ${res.status}`;
    try {
      const parsed = JSON.parse(text) as { code?: unknown; message?: unknown };
      if (typeof parsed.message === "string") {
        return typeof parsed.code === "string" ? `${parsed.code}: ${parsed.message}` : parsed.message;
      }
    } catch {
      // Plain text error body.
    }
    return text.slice(0, 500);
  } catch {
    return `HTTP ${res.status}`;
  }
}

function mapExecdKind(rawType: string | undefined): SandboxFileKind | undefined {
  if (rawType === undefined || rawType === "file") return "file";
  if (rawType === "directory") return "directory";
  if (rawType === "symlink") return "symlink";
  return undefined;
}

function collectLocalFiles(rootDir: string): Array<{ readonly relPosix: string; readonly hostPath: string }> {
  const out: Array<{ readonly relPosix: string; readonly hostPath: string }> = [];
  const walk = (relDir: string): void => {
    const currentHost = relDir === "" ? rootDir : resolveConfinedPath(rootDir, relDir);
    for (const entry of readdirSync(currentHost, { withFileTypes: true })) {
      if (entry.name.startsWith(".env") || entry.name === ".secrets" || entry.name === "node_modules") continue;
      const childRel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
      let confined: string;
      try {
        confined = resolveConfinedPath(rootDir, childRel);
      } catch {
        continue;
      }
      const st = statSync(confined);
      if (st.isDirectory()) walk(childRel);
      else if (st.isFile()) out.push({ relPosix: childRel, hostPath: confined });
    }
  };
  walk("");
  return out;
}

export function createOpenSandboxProvider(options: OpenSandboxProviderOptions): SandboxProvider {
  if (options.execdUrl === undefined && options.lifecycleUrl === undefined) {
    throw new Error("createOpenSandboxProvider requires either lifecycleUrl or execdUrl");
  }
  const remoteWorkdir = options.remoteWorkdir ?? DEFAULT_REMOTE_WORKDIR;
  if (!posix.isAbsolute(remoteWorkdir)) {
    throw new Error(`OpenSandbox remoteWorkdir must be an absolute POSIX path, got ${JSON.stringify(remoteWorkdir)}`);
  }
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const execdPort = options.execdPort ?? DEFAULT_EXECD_PORT;
  const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const onCloseAction = options.onClose ?? "delete";

  return {
    name: "opensandbox",
    async open(ctx: SandboxOpenContext): Promise<SandboxSession> {
      if (ctx.mode !== "off" && ctx.mode !== "workspace" && ctx.mode !== "read-only") {
        throw agentError("invalid_request", `invalid sandbox mode: ${String(ctx.mode)}`);
      }

      const lifecycleBase = options.lifecycleUrl === undefined ? undefined : stripTrailingSlash(options.lifecycleUrl);
      const lifecycleHeaders = async (): Promise<Record<string, string>> => {
        const key = await resolveSecretToken(options.apiKey);
        return key === undefined ? {} : { "OPEN-SANDBOX-API-KEY": key };
      };

      let provisionedSandboxId: string | undefined;
      let targetSandboxId = options.sandboxId;
      let execdBaseUrl: string;
      let endpointHeaders: Record<string, string> = {};

      const cleanupProvisionedOnFailure = async (): Promise<void> => {
        if (provisionedSandboxId === undefined || lifecycleBase === undefined) return;
        const headers = await lifecycleHeaders().catch((): Record<string, string> => ({}));
        await fetchImpl(`${lifecycleBase}/sandboxes/${encodeURIComponent(provisionedSandboxId)}`, {
          method: "DELETE",
          headers,
        }).catch(() => undefined);
      };

      try {
        if (options.execdUrl !== undefined) {
          execdBaseUrl = stripTrailingSlash(options.execdUrl);
        } else {
          if (lifecycleBase === undefined) {
            throw agentError("invalid_request", "OpenSandbox lifecycleUrl is required when execdUrl is omitted");
          }
          if (targetSandboxId === undefined) {
            const createRes = await fetchImpl(`${lifecycleBase}/sandboxes`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                ...(await lifecycleHeaders()),
              },
              body: JSON.stringify(buildCreatePayload(options.create, ctx.instanceName)),
            });
            if (!createRes.ok) {
              const detail = await readErrorDetail(createRes);
              throw agentError(
                createRes.status === 401 || createRes.status === 403 ? "unauthorized" : "unavailable",
                `OpenSandbox create failed (${createRes.status}): ${detail}`,
              );
            }
            const created = (await createRes.json()) as LifecycleSandboxStatus;
            if (typeof created.id !== "string" || created.id === "") {
              throw agentError("unavailable", "OpenSandbox create response omitted sandbox id");
            }
            provisionedSandboxId = created.id;
            targetSandboxId = created.id;
          }

          const deadline = Date.now() + readyTimeoutMs;
          let resumeRequested = false;
          for (;;) {
            const statusRes = await fetchImpl(`${lifecycleBase}/sandboxes/${encodeURIComponent(targetSandboxId)}`, {
              headers: await lifecycleHeaders(),
            });
            if (!statusRes.ok) {
              const detail = await readErrorDetail(statusRes);
              throw agentError("unavailable", `OpenSandbox inspect failed (${statusRes.status}): ${detail}`);
            }
            const info = (await statusRes.json()) as LifecycleSandboxStatus;
            const state = info.status?.state ?? "Running";
            if (state === "Running") break;
            if (state === "Paused" && !resumeRequested) {
              resumeRequested = true;
              const resumeRes = await fetchImpl(
                `${lifecycleBase}/sandboxes/${encodeURIComponent(targetSandboxId)}/resume`,
                { method: "POST", headers: await lifecycleHeaders() },
              );
              if (!resumeRes.ok) {
                throw agentError("unavailable", `OpenSandbox resume failed: ${await readErrorDetail(resumeRes)}`);
              }
            } else if (state === "Failed" || state === "Stopping" || state === "Terminated") {
              throw agentError(
                "unavailable",
                `OpenSandbox "${targetSandboxId}" entered terminal state "${state}"${info.status?.message ? `: ${info.status.message}` : ""}`,
              );
            }
            if (Date.now() >= deadline) {
              throw agentError(
                "unavailable",
                `OpenSandbox "${targetSandboxId}" did not reach Running within ${readyTimeoutMs}ms (last state: ${state})`,
              );
            }
            await new Promise((r) => setTimeout(r, pollIntervalMs));
          }

          const epRes = await fetchImpl(
            `${lifecycleBase}/sandboxes/${encodeURIComponent(targetSandboxId)}/endpoints/${execdPort}`,
            { headers: await lifecycleHeaders() },
          );
          if (!epRes.ok) {
            throw agentError(
              "unavailable",
              `OpenSandbox endpoint resolution failed (${epRes.status}): ${await readErrorDetail(epRes)}`,
            );
          }
          const ep = (await epRes.json()) as LifecycleEndpointResponse;
          if (typeof ep.endpoint !== "string" || ep.endpoint.trim() === "") {
            throw agentError("unavailable", "OpenSandbox endpoint response omitted endpoint URL");
          }
          execdBaseUrl = normalizeEndpointUrl(ep.endpoint, lifecycleBase);
          endpointHeaders = { ...(ep.headers ?? {}) };
        }

        const execdHeaders = async (): Promise<Record<string, string>> => {
          const token = await resolveSecretToken(options.accessToken);
          return {
            ...endpointHeaders,
            ...(token === undefined ? {} : { "X-EXECD-ACCESS-TOKEN": token }),
            "X-FASTAGENT-SANDBOX-MODE": ctx.mode,
          };
        };

        const pingRes = await fetchImpl(`${execdBaseUrl}/ping`, { headers: await execdHeaders() });
        if (!pingRes.ok) {
          throw agentError(
            pingRes.status === 401 || pingRes.status === 403 ? "unauthorized" : "unavailable",
            `OpenSandbox execd /ping failed (${pingRes.status}): ${await readErrorDetail(pingRes)}`,
          );
        }

        const ensureRemoteDirs = async (paths: readonly string[], signal?: AbortSignal): Promise<void> => {
          if (paths.length === 0) return;
          const payload: Record<string, { mode: number }> = {};
          for (const p of paths) payload[p] = { mode: 755 };
          const res = await fetchImpl(`${execdBaseUrl}/directories`, {
            method: "POST",
            headers: { "content-type": "application/json", ...(await execdHeaders()) },
            body: JSON.stringify(payload),
            ...(signal === undefined ? {} : { signal }),
          });
          if (!res.ok) {
            throw new SandboxError("unknown", `OpenSandbox mkdir failed: ${await readErrorDetail(res)}`);
          }
        };

        const uploadRemoteFile = async (
          remotePath: string,
          content: string | Uint8Array,
          mode = 644,
          signal?: AbortSignal,
        ): Promise<void> => {
          const form = new FormData();
          form.append("metadata", new Blob([JSON.stringify({ path: remotePath, mode })], { type: "application/json" }));
          const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
          const copy = new Uint8Array(bytes.byteLength);
          copy.set(bytes);
          form.append(
            "file",
            new Blob([copy], { type: "application/octet-stream" }),
            posix.basename(remotePath) || "file",
          );
          const res = await fetchImpl(`${execdBaseUrl}/files/upload`, {
            method: "POST",
            headers: await execdHeaders(),
            body: form,
            ...(signal === undefined ? {} : { signal }),
          });
          if (!res.ok) {
            throw new SandboxError("unknown", `OpenSandbox file upload failed: ${await readErrorDetail(res)}`, {
              path: remotePath,
            });
          }
        };

        await ensureRemoteDirs([remoteWorkdir]);

        const mappedExtraRoots = new Map<string, string>();
        for (const [idx, hostRoot] of (ctx.extraReadableRoots ?? []).entries()) {
          if (!existsSync(hostRoot) || lstatSync(hostRoot).isSymbolicLink() || !statSync(hostRoot).isDirectory()) {
            continue;
          }
          const remoteSlot = `/tmp/.fastagent-ro/root-${idx}`;
          mappedExtraRoots.set(posix.resolve(hostRoot), remoteSlot);
          const files = collectLocalFiles(hostRoot);
          const dirs = new Set<string>([remoteSlot]);
          for (const file of files) dirs.add(posix.dirname(posix.join(remoteSlot, file.relPosix)));
          await ensureRemoteDirs([...dirs]);
          for (const file of files) {
            await uploadRemoteFile(posix.join(remoteSlot, file.relPosix), readFileSync(file.hostPath), 444);
          }
        }

        let renewTimer: ReturnType<typeof setInterval> | undefined;
        if (
          options.renewIntervalMs !== undefined &&
          options.renewIntervalMs > 0 &&
          lifecycleBase !== undefined &&
          targetSandboxId !== undefined
        ) {
          const renewSeconds = options.renewDurationSeconds ?? DEFAULT_RENEW_DURATION_SECONDS;
          const sbxId = targetSandboxId;
          renewTimer = setInterval(() => {
            void (async () => {
              const expiresAt = new Date(Date.now() + renewSeconds * 1000).toISOString();
              await fetchImpl(`${lifecycleBase}/sandboxes/${encodeURIComponent(sbxId)}/renew-expiration`, {
                method: "POST",
                headers: { "content-type": "application/json", ...(await lifecycleHeaders()) },
                body: JSON.stringify({ expiresAt }),
              });
            })().catch(() => undefined);
          }, options.renewIntervalMs);
          renewTimer.unref?.();
        }

        const remoteProtected = [posix.join(remoteWorkdir, ".state"), posix.join(remoteWorkdir, ".fastagent")];
        const activeAborts = new Set<AbortController>();
        let closed = false;

        const ensureOpen = (signal?: AbortSignal, path?: string): void => {
          if (signal?.aborted) {
            throw new SandboxError("aborted", "Operation aborted", path === undefined ? undefined : { path });
          }
          if (closed) {
            throw new SandboxError(
              "unavailable",
              "Sandbox session is closed",
              path === undefined ? undefined : { path },
            );
          }
        };

        const resolveRemoteRead = (inputPath: string): { remotePath: string; displayPath: string } => {
          if (ctx.mode === "off") {
            if (!inputPath || inputPath.includes("\0")) {
              throw new SandboxError("invalid", "Path must be a non-empty string without NUL bytes");
            }
            const resolved = posix.isAbsolute(inputPath)
              ? posix.resolve(inputPath)
              : posix.resolve(remoteWorkdir, inputPath);
            return { remotePath: resolved, displayPath: resolved };
          }
          const allowed = [...mappedExtraRoots.keys(), ...mappedExtraRoots.values()];
          const resolved = resolvePosixReadablePath(remoteWorkdir, inputPath, allowed);
          for (const [hostPrefix, remoteSlot] of mappedExtraRoots) {
            const rel = posix.relative(hostPrefix, resolved);
            if (rel === "" || (!rel.startsWith("..") && !posix.isAbsolute(rel))) {
              return {
                remotePath: rel === "" ? remoteSlot : posix.join(remoteSlot, rel),
                displayPath: resolved,
              };
            }
          }
          return { remotePath: resolved, displayPath: resolved };
        };

        const resolveRemoteWrite = (inputPath: string, verb = "Write"): string => {
          if (ctx.mode === "read-only") {
            throw new SandboxError("permission_denied", `${verb} denied: sandbox is in read-only mode`, {
              path: inputPath,
            });
          }
          const resolved =
            ctx.mode === "off"
              ? !inputPath || inputPath.includes("\0")
                ? (() => {
                    throw new SandboxError("invalid", "Path must be a non-empty string without NUL bytes");
                  })()
                : posix.isAbsolute(inputPath)
                  ? posix.resolve(inputPath)
                  : posix.resolve(remoteWorkdir, inputPath)
              : resolvePosixConfinedPath(remoteWorkdir, inputPath);
          if (isPosixProtectedPath(resolved, remoteProtected)) {
            throw new SandboxError("permission_denied", `${verb} denied: path is protected (${inputPath})`, {
              path: inputPath,
            });
          }
          return resolved;
        };

        const fetchFileInfo = async (remotePath: string, signal?: AbortSignal): Promise<ExecdFileInfo | undefined> => {
          const url = `${execdBaseUrl}/files/info?path=${encodeURIComponent(remotePath)}`;
          const res = await fetchImpl(url, {
            headers: await execdHeaders(),
            ...(signal === undefined ? {} : { signal }),
          });
          if (res.status === 404) return undefined;
          if (!res.ok) {
            throw new SandboxError("unknown", `OpenSandbox files/info failed: ${await readErrorDetail(res)}`, {
              path: remotePath,
            });
          }
          const map = (await res.json()) as Record<string, ExecdFileInfo | undefined>;
          return map[remotePath] ?? Object.values(map)[0];
        };

        const assertNotSymlinkInConfinedMode = async (
          remotePath: string,
          signal?: AbortSignal,
        ): Promise<ExecdFileInfo | undefined> => {
          const info = await fetchFileInfo(remotePath, signal);
          if (ctx.mode !== "off" && info?.type === "symlink") {
            throw new SandboxError("permission_denied", `Refusing symbolic link in remote sandbox: ${remotePath}`, {
              path: remotePath,
            });
          }
          return info;
        };

        return {
          id: `opensandbox:${targetSandboxId ?? execdBaseUrl}`,
          workdir: remoteWorkdir,
          mode: ctx.mode,

          resolvePath(path: string, access: "read" | "write" = "read"): string {
            return access === "write" ? resolveRemoteWrite(path) : resolveRemoteRead(path).displayPath;
          },

          async stat(path: string, signal?: AbortSignal): Promise<SandboxFileInfo | undefined> {
            ensureOpen(signal, path);
            const { remotePath, displayPath } = resolveRemoteRead(path);
            const info = await fetchFileInfo(remotePath, signal);
            if (info === undefined) return undefined;
            const kind = mapExecdKind(info.type);
            if (kind === undefined) {
              throw new SandboxError("invalid", `Unsupported remote file type: ${String(info.type)}`, { path });
            }
            const mtime = info.modified_at === undefined ? Date.now() : Date.parse(info.modified_at) || Date.now();
            return {
              name: posix.basename(displayPath),
              path: displayPath,
              kind,
              size: info.size,
              mtimeMs: mtime,
            };
          },

          async readBytes(
            path: string,
            readOpts?: { readonly offset?: number; readonly length?: number; readonly signal?: AbortSignal },
          ): Promise<Uint8Array> {
            ensureOpen(readOpts?.signal, path);
            const { remotePath } = resolveRemoteRead(path);
            const info = await assertNotSymlinkInConfinedMode(remotePath, readOpts?.signal);
            if (info === undefined) {
              throw new SandboxError("not_found", `File not found: ${path}`, { path });
            }
            if (info.type === "directory") {
              throw new SandboxError("is_directory", `Cannot read directory: ${path}`, { path });
            }
            const offset = readOpts?.offset ?? 0;
            if (offset >= info.size) return new Uint8Array(0);
            const rangeHeaders: Record<string, string> = {};
            if (readOpts?.offset !== undefined || readOpts?.length !== undefined) {
              const len =
                readOpts?.length === undefined ? info.size - offset : Math.min(readOpts.length, info.size - offset);
              if (len <= 0) return new Uint8Array(0);
              rangeHeaders.Range = `bytes=${offset}-${offset + len - 1}`;
            }
            const res = await fetchImpl(`${execdBaseUrl}/files/download?path=${encodeURIComponent(remotePath)}`, {
              headers: { ...(await execdHeaders()), ...rangeHeaders },
              ...(readOpts?.signal === undefined ? {} : { signal: readOpts.signal }),
            });
            if (res.status === 416) return new Uint8Array(0);
            if (res.status === 404) throw new SandboxError("not_found", `File not found: ${path}`, { path });
            if (!res.ok) {
              throw new SandboxError("unknown", `OpenSandbox download failed: ${await readErrorDetail(res)}`, { path });
            }
            return new Uint8Array(await res.arrayBuffer());
          },

          async writeBytes(path: string, content: string | Uint8Array, signal?: AbortSignal): Promise<void> {
            ensureOpen(signal, path);
            const remotePath = resolveRemoteWrite(path, "Write");
            await assertNotSymlinkInConfinedMode(remotePath, signal);
            const parent = posix.dirname(remotePath);
            if (parent !== "/" && parent !== remoteWorkdir) {
              await ensureRemoteDirs([parent], signal);
            }
            await uploadRemoteFile(remotePath, content, 644, signal);
          },

          async listDir(path: string, signal?: AbortSignal): Promise<readonly SandboxFileInfo[]> {
            ensureOpen(signal, path);
            const { remotePath, displayPath } = resolveRemoteRead(path);
            const res = await fetchImpl(
              `${execdBaseUrl}/directories/list?path=${encodeURIComponent(remotePath)}&depth=1`,
              {
                headers: await execdHeaders(),
                ...(signal === undefined ? {} : { signal }),
              },
            );
            if (res.status === 404) throw new SandboxError("not_found", `Directory not found: ${path}`, { path });
            if (!res.ok) {
              throw new SandboxError("unknown", `OpenSandbox listDir failed: ${await readErrorDetail(res)}`, { path });
            }
            const entries = (await res.json()) as ExecdFileInfo[];
            const out: SandboxFileInfo[] = [];
            for (const entry of entries) {
              const kind = mapExecdKind(entry.type);
              if (kind === undefined) continue;
              const name = posix.basename(entry.path);
              const mtime = entry.modified_at === undefined ? Date.now() : Date.parse(entry.modified_at) || Date.now();
              out.push({
                name,
                path: posix.join(displayPath, name),
                kind,
                size: entry.size,
                mtimeMs: mtime,
              });
            }
            return out.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
          },

          async mkdir(
            path: string,
            mkdirOpts?: { readonly recursive?: boolean; readonly signal?: AbortSignal },
          ): Promise<void> {
            ensureOpen(mkdirOpts?.signal, path);
            const remotePath = resolveRemoteWrite(path, "Create directory");
            await ensureRemoteDirs([remotePath], mkdirOpts?.signal);
          },

          async remove(
            path: string,
            rmOpts?: { readonly recursive?: boolean; readonly force?: boolean; readonly signal?: AbortSignal },
          ): Promise<void> {
            ensureOpen(rmOpts?.signal, path);
            const remotePath = resolveRemoteWrite(path, "Remove");
            const info = await fetchFileInfo(remotePath, rmOpts?.signal);
            if (info === undefined) {
              if (rmOpts?.force) return;
              throw new SandboxError("not_found", `Path not found: ${path}`, { path });
            }
            if (info.type === "directory") {
              if (!rmOpts?.recursive) {
                throw new SandboxError("is_directory", `Cannot remove directory without recursive: ${path}`, { path });
              }
              const res = await fetchImpl(`${execdBaseUrl}/directories?path=${encodeURIComponent(remotePath)}`, {
                method: "DELETE",
                headers: await execdHeaders(),
                ...(rmOpts?.signal === undefined ? {} : { signal: rmOpts.signal }),
              });
              if (!res.ok) {
                throw new SandboxError("unknown", `OpenSandbox removeDirs failed: ${await readErrorDetail(res)}`, {
                  path,
                });
              }
              return;
            }
            const res = await fetchImpl(`${execdBaseUrl}/files?path=${encodeURIComponent(remotePath)}`, {
              method: "DELETE",
              headers: await execdHeaders(),
              ...(rmOpts?.signal === undefined ? {} : { signal: rmOpts.signal }),
            });
            if (!res.ok) {
              throw new SandboxError("unknown", `OpenSandbox removeFiles failed: ${await readErrorDetail(res)}`, {
                path,
              });
            }
          },

          async rename(sourcePath: string, destinationPath: string, signal?: AbortSignal): Promise<void> {
            ensureOpen(signal, sourcePath);
            const src = resolveRemoteWrite(sourcePath, "Rename");
            const dest = resolveRemoteWrite(destinationPath, "Rename");
            const parent = posix.dirname(dest);
            if (parent !== "/" && parent !== remoteWorkdir) {
              await ensureRemoteDirs([parent], signal);
            }
            const res = await fetchImpl(`${execdBaseUrl}/files/mv`, {
              method: "POST",
              headers: { "content-type": "application/json", ...(await execdHeaders()) },
              body: JSON.stringify([{ src, dest }]),
              ...(signal === undefined ? {} : { signal }),
            });
            if (res.status === 404)
              throw new SandboxError("not_found", `Source file not found: ${sourcePath}`, { path: sourcePath });
            if (!res.ok) {
              throw new SandboxError("unknown", `OpenSandbox rename failed: ${await readErrorDetail(res)}`, {
                path: sourcePath,
              });
            }
          },

          async exec(request: SandboxExecRequest): Promise<SandboxExecResult> {
            ensureOpen(request.signal);
            const execCwd = request.cwd === undefined ? remoteWorkdir : resolveRemoteRead(request.cwd).remotePath;
            const cwdInfo = await fetchFileInfo(execCwd, request.signal);
            if (cwdInfo === undefined || cwdInfo.type !== "directory") {
              throw new SandboxError("spawn_error", `Working directory does not exist: ${execCwd}`);
            }

            if (typeof request.command !== "string" && (request.command.length === 0 || !request.command[0])) {
              throw new SandboxError("spawn_error", "Empty argv: no program to run");
            }

            const execController = new AbortController();
            activeAborts.add(execController);
            let remoteExecId: string | undefined;

            const interruptRemoteCommand = (): void => {
              if (remoteExecId === undefined) return;
              const idToInterrupt = remoteExecId;
              remoteExecId = undefined;
              void (async () => {
                await fetchImpl(`${execdBaseUrl}/command?id=${encodeURIComponent(idToInterrupt)}`, {
                  method: "DELETE",
                  headers: await execdHeaders(),
                });
              })().catch(() => undefined);
            };

            const onCallerAbort = () => {
              interruptRemoteCommand();
              execController.abort();
            };
            request.signal?.addEventListener("abort", onCallerAbort, { once: true });
            if (request.signal?.aborted) onCallerAbort();

            let localTimedOut = false;
            const localTimer =
              request.timeoutMs !== undefined && request.timeoutMs > 0
                ? setTimeout(() => {
                    localTimedOut = true;
                    interruptRemoteCommand();
                    execController.abort();
                  }, request.timeoutMs + 2_000)
                : undefined;

            const bodyPayload: Record<string, unknown> = {
              ...(typeof request.command === "string" ? { command: request.command } : { argv: [...request.command] }),
              cwd: execCwd,
              background: false,
              ...(request.timeoutMs === undefined ? {} : { timeout: Math.round(request.timeoutMs) }),
              envs: { ...(request.env ?? {}) },
            };

            try {
              const res = await fetchImpl(`${execdBaseUrl}/command`, {
                method: "POST",
                headers: {
                  accept: "text/event-stream",
                  "content-type": "application/json",
                  ...(await execdHeaders()),
                },
                body: JSON.stringify(bodyPayload),
                signal: execController.signal,
              });

              if (!res.ok) {
                const detail = await readErrorDetail(res);
                throw new SandboxError("spawn_error", `OpenSandbox /command failed (${res.status}): ${detail}`);
              }
              if (res.body === null) {
                throw new SandboxError("spawn_error", "OpenSandbox /command returned an empty response body");
              }

              let exitCode = 0;
              let terminalError: SandboxError | undefined;

              await consumeExecdEventStream(
                res.body,
                (event) => {
                  switch (event.type) {
                    case "init":
                      if (typeof event.text === "string" && event.text !== "") {
                        remoteExecId = event.text;
                        if (request.signal?.aborted || localTimedOut) interruptRemoteCommand();
                      }
                      break;
                    case "stdout":
                      if (typeof event.text === "string" && event.text.length > 0) {
                        request.onOutput?.({ stream: "stdout", text: event.text });
                      }
                      break;
                    case "stderr":
                      if (typeof event.text === "string" && event.text.length > 0) {
                        request.onOutput?.({ stream: "stderr", text: event.text });
                      }
                      break;
                    case "execution_complete":
                      if (typeof event.exit_code === "number") exitCode = event.exit_code;
                      break;
                    case "error":
                      if (event.error?.ename === "CommandTimeout") {
                        terminalError = new SandboxError(
                          "timeout",
                          `Command timed out${request.timeoutMs === undefined ? "" : ` after ${request.timeoutMs}ms`}`,
                        );
                      } else if (typeof event.error?.exit_code === "number") {
                        exitCode = event.error.exit_code;
                      } else {
                        terminalError = new SandboxError(
                          "unknown",
                          event.error?.evalue ?? "OpenSandbox command execution failed",
                        );
                      }
                      break;
                  }
                },
                execController.signal,
              );

              if (localTimedOut) {
                throw new SandboxError("timeout", `Command timed out after ${String(request.timeoutMs)}ms`);
              }
              if (request.signal?.aborted) {
                throw new SandboxError("aborted", "Command aborted");
              }
              if (terminalError !== undefined) throw terminalError;
              return { exitCode };
            } catch (error) {
              if (localTimedOut) {
                throw new SandboxError("timeout", `Command timed out after ${String(request.timeoutMs)}ms`);
              }
              if (request.signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
                throw new SandboxError("aborted", "Command aborted");
              }
              if (error instanceof SandboxError) throw error;
              throw new SandboxError("unknown", error instanceof Error ? error.message : String(error), {
                cause: error,
              });
            } finally {
              if (localTimer !== undefined) clearTimeout(localTimer);
              request.signal?.removeEventListener("abort", onCallerAbort);
              activeAborts.delete(execController);
            }
          },

          async close(): Promise<void> {
            if (closed) return;
            closed = true;
            if (renewTimer !== undefined) {
              clearInterval(renewTimer);
              renewTimer = undefined;
            }
            for (const ctrl of activeAborts) ctrl.abort();
            activeAborts.clear();

            if (provisionedSandboxId !== undefined && lifecycleBase !== undefined && onCloseAction !== "keep") {
              const sbxId = provisionedSandboxId;
              provisionedSandboxId = undefined;
              const headers = await lifecycleHeaders().catch((): Record<string, string> => ({}));
              if (onCloseAction === "pause") {
                await fetchImpl(`${lifecycleBase}/sandboxes/${encodeURIComponent(sbxId)}/pause`, {
                  method: "POST",
                  headers,
                }).catch(() => undefined);
              } else {
                await fetchImpl(`${lifecycleBase}/sandboxes/${encodeURIComponent(sbxId)}`, {
                  method: "DELETE",
                  headers,
                }).catch(() => undefined);
              }
            }
          },
        };
      } catch (error) {
        await cleanupProvisionedOnFailure();
        throw error;
      }
    },
  };
}
