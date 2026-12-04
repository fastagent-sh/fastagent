/**
 * `pi-durable` `ExecutionEnv` implementation bridging FastAgent's `SandboxSession` (local OS sandbox,
 * L1 test double, or remote `SandboxProvider`) onto `pi-durable`'s `FileSystem` + `Shell` contract
 * with zero host-env leakage.
 */
import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context } from "@earendil-works/chord/context";
import {
  type BinaryReader,
  type DirReader,
  ExecutionError,
  type ExecutionEnv,
  type FileChange,
  FileError,
  type FileErrorCode,
  type FileInfo,
  type FileWatcher,
  LineScanner,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
  type TextLine,
  type TextLineReader,
  type WatchTarget,
  err,
  ok,
  toError,
} from "@earendil-works/pi-durable/env";
import { SandboxError, type SandboxFileInfo, type SandboxSession } from "../../harness.ts";
import { log } from "../../log.ts";

export type ProcessEnvSource = Readonly<Record<string, string>> | (() => Readonly<Record<string, string>>);

const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_TIMEOUT_SECONDS = MAX_TIMEOUT_MS / 1000;
const SCAN_CHUNK_BYTES = 64 * 1024;
const MAX_SPILL_BYTES = 4 * 1024 * 1024;

function toFileError(error: unknown, path?: string): FileError {
  if (error instanceof FileError) return error;
  if (error instanceof SandboxError) {
    const codeMap: Record<SandboxError["code"], FileErrorCode> = {
      aborted: "aborted",
      not_found: "not_found",
      permission_denied: "permission_denied",
      not_directory: "not_directory",
      is_directory: "is_directory",
      invalid: "invalid",
      unavailable: "permission_denied",
      timeout: "unknown",
      spawn_error: "unknown",
      unknown: "unknown",
    };
    return new FileError(codeMap[error.code], error.message, path ?? error.path, error);
  }
  const cause = toError(error);
  return new FileError("unknown", cause.message, path, cause);
}

function toPiFileInfo(info: SandboxFileInfo): FileInfo {
  return {
    name: info.name,
    path: info.path,
    kind: info.kind,
    size: info.size,
    mtimeMs: info.mtimeMs,
  };
}

function resolveSessionPath(cwd: string, rawPath: string, usePosix: boolean): string {
  let normalized = rawPath;
  if (normalized.startsWith("file://")) {
    try {
      normalized = fileURLToPath(normalized);
    } catch {
      // Keep malformed file:// URL as literal path so FileSystem returns Result rather than throwing.
    }
  }
  if (usePosix) {
    return posix.isAbsolute(normalized) ? posix.resolve(normalized) : posix.resolve(cwd, normalized);
  }
  return isAbsolute(normalized) ? resolve(normalized) : resolve(cwd, normalized);
}

export class SandboxedExecutionEnv implements ExecutionEnv {
  readonly id: string;
  cwd: string;
  readonly #session: SandboxSession;
  readonly #processEnv: ProcessEnvSource;
  readonly #usePosix: boolean;
  readonly #tempPaths = new Set<string>();
  readonly #hostTempPaths = new Set<string>();

  constructor(options: { session: SandboxSession; cwd?: string; processEnv: ProcessEnvSource }) {
    this.#session = options.session;
    this.#processEnv = options.processEnv;
    this.#usePosix = options.session.id !== "local:host";
    this.id = options.session.id;
    this.cwd = options.cwd ?? options.session.workdir;
  }

  #resolve(path: string): string {
    return resolveSessionPath(this.cwd, path, this.#usePosix);
  }

  #join(parts: readonly string[]): string {
    return this.#usePosix ? posix.join(...parts) : join(...parts);
  }

  async absolutePath(path: string, context: Context): Promise<Result<string, FileError>> {
    if (context.abortSignal?.aborted) return err(new FileError("aborted", "aborted", path));
    return ok(this.#resolve(path));
  }

  async joinPath(parts: string[], _context: Context): Promise<Result<string, FileError>> {
    return ok(this.#join(parts));
  }

  async readBinaryFile(path: string, context: Context): Promise<Result<Uint8Array, FileError>> {
    const resolved = this.#resolve(path);
    try {
      const bytes = await this.#session.readBytes(resolved, {
        ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
      });
      return ok(bytes);
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async readTextFile(path: string, context: Context): Promise<Result<string, FileError>> {
    const bin = await this.readBinaryFile(path, context);
    if (!bin.ok) return bin;
    return ok(new TextDecoder("utf-8").decode(bin.value));
  }

  async readTextLines(
    path: string,
    options: { maxLines?: number } | undefined,
    context: Context,
  ): Promise<Result<string[], FileError>> {
    const textRes = await this.readTextFile(path, context);
    if (!textRes.ok) return textRes;
    const lines = textRes.value.split(/\r?\n/);
    return ok(options?.maxLines !== undefined ? lines.slice(0, options.maxLines) : lines);
  }

  async openTextLineReader(path: string, context: Context): Promise<Result<TextLineReader, FileError>> {
    const textRes = await this.readTextFile(path, context);
    if (!textRes.ok) return textRes;
    const content = textRes.value;
    let offset = 0;
    let closed = false;
    const reader: TextLineReader = {
      async readLine(ctx: Context): Promise<Result<TextLine | undefined, FileError>> {
        if (ctx.abortSignal?.aborted) return err(new FileError("aborted", "aborted", path));
        if (closed) return err(new FileError("invalid", "Line reader is closed", path));
        if (offset >= content.length) return ok(undefined);
        const nl = content.indexOf("\n", offset);
        if (nl === -1) {
          const rest = content.slice(offset);
          offset = content.length;
          return ok({ text: rest.endsWith("\r") ? rest.slice(0, -1) : rest, terminated: false });
        }
        const raw = content.slice(offset, nl);
        offset = nl + 1;
        return ok({ text: raw.endsWith("\r") ? raw.slice(0, -1) : raw, terminated: true });
      },
      async close(): Promise<void> {
        closed = true;
      },
    };
    return ok(reader);
  }

  async openBinaryReader(
    path: string,
    options: { noFollow?: boolean } | undefined,
    context: Context,
  ): Promise<Result<BinaryReader, FileError>> {
    const resolved = this.#resolve(path);
    try {
      const initial = await this.#session.stat(resolved, context.abortSignal);
      if (initial === undefined) {
        return err(new FileError("not_found", `File not found: ${path}`, resolved));
      }
      if (initial.kind === "directory") {
        return err(new FileError("is_directory", `Cannot read directory: ${path}`, resolved));
      }
      if (options?.noFollow && initial.kind === "symlink") {
        return err(new FileError("invalid", "Refusing to follow a symbolic link", resolved));
      }

      const session = this.#session;
      let closed = false;

      const reader: BinaryReader = {
        async info(ctx: Context): Promise<Result<FileInfo, FileError>> {
          if (ctx.abortSignal?.aborted) return err(new FileError("aborted", "aborted", resolved));
          if (closed) return err(new FileError("invalid", "Binary reader is closed", resolved));
          try {
            const st = await session.stat(resolved, ctx.abortSignal);
            if (st === undefined) return ok(toPiFileInfo(initial));
            return ok(toPiFileInfo({ ...st, kind: "file" }));
          } catch (error) {
            return err(toFileError(error, resolved));
          }
        },
        async read(offset: number, length: number, ctx: Context): Promise<Result<Uint8Array, FileError>> {
          if (ctx.abortSignal?.aborted) return err(new FileError("aborted", "aborted", resolved));
          if (closed) return err(new FileError("invalid", "Binary reader is closed", resolved));
          if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
            return err(new FileError("invalid", "Invalid offset or length", resolved));
          }
          if (length === 0) return ok(new Uint8Array(0));
          try {
            const bytes = await session.readBytes(resolved, {
              offset,
              length,
              ...(ctx.abortSignal === undefined ? {} : { signal: ctx.abortSignal }),
            });
            return ok(bytes);
          } catch (error) {
            return err(toFileError(error, resolved));
          }
        },
        async scanLines(
          scanOpts: { startLine: number; endLine?: number },
          ctx: Context,
        ): Promise<Result<ReturnType<LineScanner["finish"]>, FileError>> {
          if (ctx.abortSignal?.aborted) return err(new FileError("aborted", "aborted", resolved));
          if (closed) return err(new FileError("invalid", "Binary reader is closed", resolved));
          let scanner: LineScanner;
          try {
            scanner = new LineScanner(scanOpts.startLine, scanOpts.endLine);
          } catch {
            return err(new FileError("invalid", "Invalid line range", resolved));
          }
          try {
            for (let position = 0; ; ) {
              const chunk = await session.readBytes(resolved, {
                offset: position,
                length: SCAN_CHUNK_BYTES,
                ...(ctx.abortSignal === undefined ? {} : { signal: ctx.abortSignal }),
              });
              if (ctx.abortSignal?.aborted) return err(new FileError("aborted", "aborted", resolved));
              if (chunk.byteLength === 0) return ok(scanner.finish());
              scanner.push(chunk);
              position += chunk.byteLength;
              if (chunk.byteLength < SCAN_CHUNK_BYTES) return ok(scanner.finish());
            }
          } catch (error) {
            return err(toFileError(error, resolved));
          }
        },
        async close(): Promise<void> {
          closed = true;
        },
      };
      return ok(reader);
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async writeFile(path: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> {
    const resolved = this.#resolve(path);
    try {
      await this.#session.writeBytes(resolved, content, context.abortSignal);
      return ok(undefined);
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async appendFile(path: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> {
    const resolved = this.#resolve(path);
    try {
      let existing: Uint8Array = new Uint8Array(0);
      try {
        existing = await this.#session.readBytes(resolved, {
          ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
        });
      } catch (readErr) {
        if (!(readErr instanceof SandboxError && readErr.code === "not_found")) throw readErr;
      }
      const addition = typeof content === "string" ? new TextEncoder().encode(content) : content;
      const merged = new Uint8Array(existing.byteLength + addition.byteLength);
      merged.set(existing, 0);
      merged.set(addition, existing.byteLength);
      await this.#session.writeBytes(resolved, merged, context.abortSignal);
      return ok(undefined);
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async truncateFile(path: string, size: number, context: Context): Promise<Result<void, FileError>> {
    const resolved = this.#resolve(path);
    if (!Number.isSafeInteger(size) || size < 0) {
      return err(new FileError("invalid", "Invalid truncate size", resolved));
    }
    try {
      const existing = await this.#session.readBytes(resolved, {
        ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
      });
      const next = new Uint8Array(size);
      next.set(existing.subarray(0, Math.min(existing.byteLength, size)), 0);
      await this.#session.writeBytes(resolved, next, context.abortSignal);
      return ok(undefined);
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async flushFile(_path: string, context: Context): Promise<Result<void, FileError>> {
    if (context.abortSignal?.aborted) return err(new FileError("aborted", "aborted"));
    return ok(undefined);
  }

  async flushDir(path: string, context: Context): Promise<Result<void, FileError>> {
    const resolved = this.#resolve(path);
    if (context.abortSignal?.aborted) return err(new FileError("aborted", "aborted", resolved));
    try {
      const st = await this.#session.stat(resolved, context.abortSignal);
      if (st === undefined) return err(new FileError("not_found", `Directory not found: ${path}`, resolved));
      if (st.kind === "symlink") {
        await this.#session.listDir(resolved, context.abortSignal);
      } else if (st.kind !== "directory") {
        return err(new FileError("not_directory", `Not a directory: ${path}`, resolved));
      }
      if (context.abortSignal?.aborted) return err(new FileError("aborted", "aborted", resolved));
      return ok(undefined);
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async renameFile(sourcePath: string, destinationPath: string, context: Context): Promise<Result<void, FileError>> {
    const src = this.#resolve(sourcePath);
    const dest = this.#resolve(destinationPath);
    try {
      await this.#session.rename(src, dest, context.abortSignal);
      return ok(undefined);
    } catch (error) {
      return err(toFileError(error, src));
    }
  }

  async fileInfo(path: string, context: Context): Promise<Result<FileInfo, FileError>> {
    const resolved = this.#resolve(path);
    try {
      const st = await this.#session.stat(resolved, context.abortSignal);
      if (st === undefined) return err(new FileError("not_found", `File not found: ${path}`, resolved));
      return ok(toPiFileInfo(st));
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async listDir(path: string, context: Context): Promise<Result<FileInfo[], FileError>> {
    const resolved = this.#resolve(path);
    try {
      const list = await this.#session.listDir(resolved, context.abortSignal);
      return ok(list.map(toPiFileInfo));
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async openDirReader(path: string, context: Context): Promise<Result<DirReader, FileError>> {
    const listed = await this.listDir(path, context);
    if (!listed.ok) return listed;
    const all = listed.value;
    let index = 0;
    let closed = false;
    const reader: DirReader = {
      async next(maxEntries: number, ctx: Context) {
        if (ctx.abortSignal?.aborted) return err(new FileError("aborted", "aborted", path));
        if (closed) return err(new FileError("invalid", "Directory reader is closed", path));
        if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
          return err(new FileError("invalid", "maxEntries must be a positive safe integer", path));
        }
        const entries = all.slice(index, index + maxEntries);
        index += entries.length;
        return ok({ entries, done: index >= all.length });
      },
      async close() {
        closed = true;
      },
    };
    return ok(reader);
  }

  async watch(
    _targets: readonly WatchTarget[],
    _onChange: (change: FileChange) => void,
    context: Context,
  ): Promise<Result<FileWatcher, FileError>> {
    if (context.abortSignal?.aborted) return err(new FileError("aborted", "aborted"));
    return ok({
      mode: "polling",
      async stop() {},
    });
  }

  async canonicalPath(path: string, context: Context): Promise<Result<string, FileError>> {
    const resolved = this.#resolve(path);
    if (context.abortSignal?.aborted) return err(new FileError("aborted", "aborted", resolved));
    try {
      return ok(await this.#session.resolvePath(resolved, "read"));
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async exists(path: string, context: Context): Promise<Result<boolean, FileError>> {
    const resolved = this.#resolve(path);
    try {
      const st = await this.#session.stat(resolved, context.abortSignal);
      return ok(st !== undefined);
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async createDir(
    path: string,
    options: { recursive?: boolean } | undefined,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const resolved = this.#resolve(path);
    try {
      await this.#session.mkdir(resolved, {
        recursive: options?.recursive ?? false,
        ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
      });
      return ok(undefined);
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async remove(
    path: string,
    options: { recursive?: boolean; force?: boolean } | undefined,
    context: Context,
  ): Promise<Result<void, FileError>> {
    const resolved = this.#resolve(path);
    try {
      await this.#session.remove(resolved, {
        recursive: options?.recursive ?? false,
        force: options?.force ?? false,
        ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
      });
      return ok(undefined);
    } catch (error) {
      return err(toFileError(error, resolved));
    }
  }

  async createTempDir(prefix: string | undefined, context: Context): Promise<Result<string, FileError>> {
    const dir = this.#join([this.#session.workdir, ".fastagent-tmp", `${prefix ?? "dir-"}${randomUUID()}`]);
    try {
      await this.#session.mkdir(dir, {
        recursive: true,
        ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
      });
      this.#tempPaths.add(dir);
      return ok(dir);
    } catch (error) {
      return err(toFileError(error, dir));
    }
  }

  async createTempFile(
    options: { prefix?: string; suffix?: string } | undefined,
    context: Context,
  ): Promise<Result<string, FileError>> {
    const file = this.#join([
      this.#session.workdir,
      ".fastagent-tmp",
      `${options?.prefix ?? "tmp-"}${randomUUID()}${options?.suffix ?? ""}`,
    ]);
    try {
      await this.#session.writeBytes(file, new Uint8Array(0), context.abortSignal);
      this.#tempPaths.add(file);
      return ok(file);
    } catch (error) {
      return err(toFileError(error, file));
    }
  }

  async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    if (context.abortSignal?.aborted) {
      return err(new ExecutionError("aborted", "aborted"));
    }
    let timeoutMs: number | undefined;
    if (options?.timeout !== undefined) {
      if (!Number.isFinite(options.timeout) || options.timeout <= 0) {
        return err(new ExecutionError("timeout", "Invalid timeout: must be a finite number of seconds"));
      }
      timeoutMs = options.timeout * 1000;
      if (timeoutMs > MAX_TIMEOUT_MS) {
        return err(new ExecutionError("timeout", `Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`));
      }
    }

    const baseEnv = typeof this.#processEnv === "function" ? this.#processEnv() : this.#processEnv;
    const mergedEnv: Record<string, string> = { ...baseEnv, ...options?.env };
    const execCwd = options?.cwd === undefined ? this.cwd : this.#resolve(options.cwd);

    let callbackError: ExecutionError | undefined;
    const execAbort = new AbortController();
    const forwardAbort = () => execAbort.abort();
    context.abortSignal?.addEventListener("abort", forwardAbort, { once: true });
    if (context.abortSignal?.aborted) execAbort.abort();

    const spillChunks: string[] = [];
    let bufferedSpillBytes = 0;
    let spillCapped = false;
    let seenBytes = 0;
    let seenNewlines = 0;
    let shouldSpill = false;
    const canSpill =
      options?.spill !== undefined && (this.#session.mode === "workspace" || this.#session.mode === "off");

    const persistSpillIfNeeded = async (): Promise<string | undefined> => {
      if (!shouldSpill || !canSpill || spillChunks.length === 0) return undefined;
      const body = spillCapped
        ? `${spillChunks.join("")}\n[spill output capped at ${MAX_SPILL_BYTES} bytes]\n`
        : spillChunks.join("");
      if (!this.#usePosix) {
        const hostTarget = join(tmpdir(), `fastagent-bash-${randomUUID()}.log`);
        try {
          await writeFile(hostTarget, body, "utf8");
          this.#hostTempPaths.add(hostTarget);
          return hostTarget;
        } catch (error) {
          log.warn(`[fastagent] failed writing bash spill file ${hostTarget}: ${String(error)}`);
          return undefined;
        }
      }
      const target = this.#join([this.#session.workdir, ".fastagent-tmp", `bash-output-${randomUUID()}.log`]);
      try {
        await this.#session.writeBytes(target, body);
        this.#tempPaths.add(target);
        return target;
      } catch (error) {
        log.warn(`[fastagent] failed writing sandbox bash spill file ${target}: ${String(error)}`);
        return undefined;
      }
    };

    try {
      const outcome = await this.#session.exec({
        command,
        cwd: execCwd,
        env: mergedEnv,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        signal: execAbort.signal,
        onOutput: ({ stream, text }) => {
          if (text.length === 0 || callbackError !== undefined) return;
          if (canSpill && options?.spill !== undefined) {
            const chunkBytes = Buffer.byteLength(text, "utf8");
            if (bufferedSpillBytes < MAX_SPILL_BYTES) {
              const remaining = MAX_SPILL_BYTES - bufferedSpillBytes;
              spillChunks.push(
                chunkBytes <= remaining ? text : Buffer.from(text, "utf8").subarray(0, remaining).toString("utf8"),
              );
              bufferedSpillBytes += Math.min(chunkBytes, remaining);
              if (chunkBytes > remaining) spillCapped = true;
            } else {
              spillCapped = true;
            }
            if (!shouldSpill) {
              seenBytes += chunkBytes;
              for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) seenNewlines++;
              if (seenBytes > options.spill.afterBytes || seenNewlines > options.spill.afterLines) {
                shouldSpill = true;
              }
            }
          }
          if (options?.onOutput !== undefined) {
            try {
              options.onOutput(text, context, { stream });
            } catch (cbErr) {
              const cause = toError(cbErr);
              callbackError = new ExecutionError("callback_error", cause.message, cause);
              execAbort.abort();
            }
          }
        },
      });

      if (callbackError !== undefined) return err(callbackError);
      const spillPath = await persistSpillIfNeeded();
      return ok({
        exitCode: outcome.exitCode,
        ...(spillPath === undefined ? {} : { spillPath }),
      });
    } catch (error) {
      if (callbackError !== undefined) return err(callbackError);
      const spillPath = await persistSpillIfNeeded();
      if (error instanceof SandboxError) {
        const execCode =
          error.code === "aborted"
            ? "aborted"
            : error.code === "timeout"
              ? "timeout"
              : error.code === "unavailable" || error.code === "spawn_error"
                ? "spawn_error"
                : "unknown";
        const execErr = new ExecutionError(execCode, error.message, error);
        if (spillPath !== undefined) execErr.spillPath = spillPath;
        return err(execErr);
      }
      const cause = toError(error);
      const execErr = new ExecutionError("unknown", cause.message, cause);
      if (spillPath !== undefined) execErr.spillPath = spillPath;
      return err(execErr);
    } finally {
      context.abortSignal?.removeEventListener("abort", forwardAbort);
    }
  }

  async cleanup(_context: Context): Promise<void> {
    const paths = [...this.#tempPaths];
    this.#tempPaths.clear();
    for (const tempPath of paths) {
      await this.#session.remove(tempPath, { recursive: true, force: true }).catch((error: unknown) => {
        log.warn(`[fastagent] removing sandbox temp path ${tempPath} failed: ${String(error)}`);
      });
    }
    const hostPaths = [...this.#hostTempPaths];
    this.#hostTempPaths.clear();
    for (const hostPath of hostPaths) {
      await rm(hostPath, { force: true }).catch((error: unknown) => {
        log.warn(`[fastagent] removing host temp file ${hostPath} failed: ${String(error)}`);
      });
    }
  }
}
