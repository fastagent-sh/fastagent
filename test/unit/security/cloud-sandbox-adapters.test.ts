/**
 * L1 contract and conformance tests for built-in commercial cloud `SandboxProvider` subpaths
 * (`@fastagent-sh/fastagent/sandboxes/e2b` and `@fastagent-sh/fastagent/sandboxes/vercel`), plus shared conformance across local and remote doubles.
 * Uses deterministic in-memory SDK mocks (zero network, zero child processes) matching `e2b@2.x` and `@vercel/sandbox@5.x`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { openAgent } from "@fastagent-sh/fastagent";
import {
  cloudflareSandboxWorkerHandler,
  createCloudflareSandboxProvider,
  type CloudflareSandboxTarget,
} from "@fastagent-sh/fastagent/sandboxes/cloudflare";
import {
  createE2bSandboxProvider,
  type E2bSandboxLike,
  type E2bSandboxProviderOptions,
} from "@fastagent-sh/fastagent/sandboxes/e2b";
import {
  createModalSandboxProvider,
  type ModalSandboxLike,
  type ModalSandboxProviderOptions,
} from "@fastagent-sh/fastagent/sandboxes/modal";
import {
  createOpenSandboxProvider,
  type OpenSandboxLike,
  type OpenSandboxProviderOptions,
} from "@fastagent-sh/fastagent/sandboxes/opensandbox";
import {
  createSandboxPleaseSandboxProvider,
  type SandboxPleaseSandboxLike,
} from "@fastagent-sh/fastagent/sandboxes/sandboxplease";
import {
  createVercelSandboxProvider,
  type VercelSandboxLike,
  type VercelSandboxProviderOptions,
} from "@fastagent-sh/fastagent/sandboxes/vercel";
import { SandboxError } from "@fastagent-sh/fastagent/harness";
import { loadSourceDefinition } from "../../../packages/fastagent/src/harnesses/assembly.ts";
import { createRemoteSandboxDouble, createSandboxDouble } from "../../doubles/sandbox-double.ts";
import { sandboxProviderConformance } from "../../harnesses/sandbox-provider-conformance.ts";

interface MemNode {
  kind: "file" | "directory";
  bytes?: Uint8Array;
  mtimeMs: number;
}

class InMemoryPosixFs {
  readonly #nodes = new Map<string, MemNode>();

  constructor(initialDirs: readonly string[]) {
    this.#nodes.set("/", { kind: "directory", mtimeMs: Date.now() });
    for (const dir of initialDirs) this.mkdir(dir, true);
  }

  private norm(path: string): string {
    return posix.resolve(path);
  }

  get(path: string): MemNode | undefined {
    return this.#nodes.get(this.norm(path));
  }

  mkdir(path: string, recursive: boolean): void {
    const target = this.norm(path);
    const existing = this.#nodes.get(target);
    if (existing !== undefined) {
      if (existing.kind !== "directory") {
        const err = new Error(`Not a directory: ${target}`) as NodeJS.ErrnoException;
        err.code = "ENOTDIR";
        throw err;
      }
      return;
    }
    const parent = posix.dirname(target);
    if (parent !== target && !this.#nodes.has(parent)) {
      if (!recursive) {
        const err = new Error(`ENOENT: no such file or directory: ${parent}`) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      this.mkdir(parent, true);
    }
    this.#nodes.set(target, { kind: "directory", mtimeMs: Date.now() });
  }

  write(path: string, data: string | Uint8Array): void {
    const target = this.norm(path);
    const existing = this.#nodes.get(target);
    if (existing?.kind === "directory") {
      const err = new Error(`EISDIR: illegal operation on a directory: ${target}`) as NodeJS.ErrnoException;
      err.code = "EISDIR";
      throw err;
    }
    this.mkdir(posix.dirname(target), true);
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
    this.#nodes.set(target, { kind: "file", bytes, mtimeMs: Date.now() });
  }

  read(path: string): Uint8Array {
    const target = this.norm(path);
    const node = this.#nodes.get(target);
    if (node === undefined) {
      const err = new Error(`ENOENT: no such file or directory: ${target}`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    }
    if (node.kind === "directory") {
      const err = new Error(`EISDIR: illegal operation on a directory: ${target}`) as NodeJS.ErrnoException;
      err.code = "EISDIR";
      throw err;
    }
    return new Uint8Array(node.bytes ?? new Uint8Array(0));
  }

  list(path: string): Array<{ name: string; path: string; node: MemNode }> {
    const target = this.norm(path);
    const dir = this.#nodes.get(target);
    if (dir === undefined) {
      const err = new Error(`ENOENT: no such file or directory: ${target}`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    }
    if (dir.kind !== "directory") {
      const err = new Error(`ENOTDIR: not a directory: ${target}`) as NodeJS.ErrnoException;
      err.code = "ENOTDIR";
      throw err;
    }
    const out: Array<{ name: string; path: string; node: MemNode }> = [];
    for (const [key, node] of this.#nodes) {
      if (key === target) continue;
      if (posix.dirname(key) === target) {
        out.push({ name: posix.basename(key), path: key, node });
      }
    }
    return out.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  remove(path: string, recursive: boolean, force: boolean): void {
    const target = this.norm(path);
    const node = this.#nodes.get(target);
    if (node === undefined) {
      if (force) return;
      const err = new Error(`ENOENT: no such file or directory: ${target}`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    }
    if (node.kind === "directory" && !recursive) {
      const err = new Error(`EISDIR: cannot remove directory without recursive: ${target}`) as NodeJS.ErrnoException;
      err.code = "EISDIR";
      throw err;
    }
    const prefix = target === "/" ? "/" : `${target}/`;
    for (const key of [...this.#nodes.keys()]) {
      if (key === target || key.startsWith(prefix)) this.#nodes.delete(key);
    }
  }

  rename(src: string, dest: string): void {
    const from = this.norm(src);
    const to = this.norm(dest);
    const node = this.#nodes.get(from);
    if (node === undefined) {
      const err = new Error(`ENOENT: no such file or directory: ${from}`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    }
    this.mkdir(posix.dirname(to), true);
    const prefix = `${from}/`;
    const moves: Array<[string, MemNode]> = [];
    for (const [key, val] of this.#nodes) {
      if (key === from) moves.push([to, val]);
      else if (key.startsWith(prefix)) moves.push([posix.join(to, key.slice(prefix.length)), val]);
    }
    for (const [key] of [...this.#nodes]) {
      if (key === from || key.startsWith(prefix)) this.#nodes.delete(key);
    }
    for (const [newKey, val] of moves) this.#nodes.set(newKey, val);
  }
}

function splitShellArgs(input: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let active = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      else current += ch;
      active = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = undefined;
      else if (ch === "\\" && i + 1 < input.length) current += input[++i]!;
      else current += ch;
      active = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (active) {
        args.push(current);
        current = "";
        active = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      active = true;
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      current += input[++i]!;
      active = true;
      continue;
    }
    current += ch;
    active = true;
  }
  if (active) args.push(current);
  return args;
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<"done" | "aborted"> {
  if (signal?.aborted) return Promise.resolve("aborted");
  return new Promise((resolvePromise) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolvePromise("aborted");
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolvePromise("done");
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function runMockShell(params: {
  readonly fs: InMemoryPosixFs;
  readonly command: string | readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly emit: (stream: "stdout" | "stderr", text: string) => void;
}): Promise<number> {
  if (params.signal?.aborted) {
    const abortErr = new Error("Command aborted");
    abortErr.name = "AbortError";
    throw abortErr;
  }

  const runTokens = async (tokens: readonly string[]): Promise<number> => {
    if (tokens.length === 0) return 0;
    const [cmd, ...rest] = tokens;
    switch (cmd) {
      case "echo":
        params.emit("stdout", `${rest.join(" ")}\n`);
        return 0;
      case "printf": {
        const fmt = rest[0] ?? "";
        const val = rest[1] ?? "";
        const rendered = fmt.replace("%s", val).replaceAll("\\n", "\n");
        params.emit("stdout", rendered);
        return 0;
      }
      case "pwd":
        params.emit("stdout", `${params.cwd}\n`);
        return 0;
      case "env": {
        const lines = Object.entries(params.env)
          .map(([k, v]) => `${k}=${v}`)
          .join("\n");
        if (lines.length > 0) params.emit("stdout", `${lines}\n`);
        return 0;
      }
      case "cat": {
        for (const target of rest) {
          const resolved = posix.isAbsolute(target) ? target : posix.resolve(params.cwd, target);
          try {
            params.emit("stdout", new TextDecoder().decode(params.fs.read(resolved)));
          } catch (err) {
            params.emit("stderr", `cat: ${target}: ${(err as Error).message}\n`);
            return 1;
          }
        }
        return 0;
      }
      case "exit":
        return Number.parseInt(rest[0] ?? "0", 10) || 0;
      case "sleep": {
        const secs = Number(rest[0] ?? "0");
        const state = await waitAbortable(Math.max(0, secs * 1000), params.signal);
        if (state === "aborted") {
          const abortErr = new Error("Command aborted");
          abortErr.name = "AbortError";
          throw abortErr;
        }
        return 0;
      }
      default:
        params.emit("stderr", `${cmd}: command not found\n`);
        return 127;
    }
  };

  if (typeof params.command !== "string") {
    return runTokens(params.command);
  }
  const segments = params.command
    .split("&&")
    .map((segment) => segment.trim())
    .filter(Boolean);
  let lastCode = 0;
  for (const segment of segments) {
    lastCode = await runTokens(splitShellArgs(segment));
    if (lastCode !== 0) return lastCode;
  }
  return lastCode;
}

function createFakeE2bSandbox(opts?: { readonly failOnWrite?: boolean }): {
  readonly sandbox: E2bSandboxLike;
  readonly getKillCount: () => number;
  readonly getObservedEnvs: () => readonly Readonly<Record<string, string>>[];
} {
  const fs = new InMemoryPosixFs(["/home/user"]);
  let killCount = 0;
  const observedEnvs: Array<Readonly<Record<string, string>>> = [];

  const notFound = (path: string): Error => {
    const err = new Error(`Not found: ${path}`);
    err.name = "NotFoundError";
    return err;
  };

  const sandbox: E2bSandboxLike = {
    sandboxId: "sbx_e2b_mock_1",
    files: {
      async getInfo(path) {
        const node = fs.get(path);
        if (node === undefined) throw notFound(path);
        return {
          name: posix.basename(path),
          path: posix.resolve(path),
          type: node.kind === "directory" ? "dir" : "file",
          size: node.bytes?.byteLength ?? 0,
          modifiedTime: new Date(node.mtimeMs),
        };
      },
      async read(path): Promise<Uint8Array> {
        return fs.read(path);
      },
      async write(path, data): Promise<void> {
        if (opts?.failOnWrite) throw new Error("Simulated E2B staging upload error");
        fs.write(path, data);
      },
      async list(path) {
        return fs.list(path).map(({ name, path: p, node }) => ({
          name,
          path: p,
          type: node.kind === "directory" ? "dir" : "file",
          size: node.bytes?.byteLength ?? 0,
          modifiedTime: new Date(node.mtimeMs),
        }));
      },
      async makeDir(path): Promise<boolean> {
        const existed = fs.get(path) !== undefined;
        fs.mkdir(path, true);
        return !existed;
      },
      async rename(oldPath, newPath): Promise<void> {
        fs.rename(oldPath, newPath);
      },
      async remove(path): Promise<void> {
        fs.remove(path, true, false);
      },
    },
    commands: {
      async run(cmd, runOpts) {
        const env = runOpts?.envs ?? {};
        observedEnvs.push({ ...env });
        const exitCode = await runMockShell({
          fs,
          command: cmd,
          cwd: runOpts?.cwd ?? "/home/user/workspace",
          env,
          ...(runOpts?.signal === undefined ? {} : { signal: runOpts.signal }),
          emit: (stream, text) => {
            if (stream === "stdout") void runOpts?.onStdout?.(text);
            else void runOpts?.onStderr?.(text);
          },
        });
        // Real E2B SDK throws CommandExitError when exitCode !== 0.
        if (exitCode !== 0) {
          const exitError = Object.assign(new Error(`command exited with status ${exitCode}`), {
            name: "CommandExitError",
            exitCode,
          });
          throw exitError;
        }
        return { exitCode };
      },
    },
    async kill(): Promise<boolean> {
      killCount += 1;
      return true;
    },
  };

  return {
    sandbox,
    getKillCount: () => killCount,
    getObservedEnvs: () => observedEnvs,
  };
}

function createFakeVercelSandbox(opts?: { readonly failOnWrite?: boolean }): {
  readonly sandbox: VercelSandboxLike;
  readonly getStopCount: () => number;
  readonly getObservedEnvs: () => readonly Readonly<Record<string, string>>[];
} {
  const fs = new InMemoryPosixFs(["/vercel/sandbox"]);
  let stopCount = 0;
  const observedEnvs: Array<Readonly<Record<string, string>>> = [];

  const toStats = (node: MemNode) => ({
    isFile: () => node.kind === "file",
    isDirectory: () => node.kind === "directory",
    isSymbolicLink: () => false,
    size: node.bytes?.byteLength ?? 0,
    mtimeMs: node.mtimeMs,
  });

  const sandbox: VercelSandboxLike = {
    name: "sbx_vercel_mock_1",
    cwd: "/vercel/sandbox",
    fs: {
      async lstat(path) {
        const node = fs.get(path);
        if (node === undefined) {
          const err = new Error(`ENOENT: no such file or directory: ${path}`) as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        }
        return toStats(node);
      },
      async readFile(path): Promise<Uint8Array> {
        return fs.read(path);
      },
      async writeFile(path, data): Promise<void> {
        if (opts?.failOnWrite) throw new Error("Simulated Vercel write error");
        fs.write(path, data);
      },
      async mkdir(path, mkdirOpts): Promise<void> {
        fs.mkdir(path, mkdirOpts?.recursive ?? false);
      },
      async readdir(path) {
        return fs.list(path).map(({ name, node }) => ({
          name,
          isFile: () => node.kind === "file",
          isDirectory: () => node.kind === "directory",
          isSymbolicLink: () => false,
        }));
      },
      async rm(path, rmOpts): Promise<void> {
        fs.remove(path, rmOpts?.recursive ?? false, rmOpts?.force ?? false);
      },
      async rename(oldPath, newPath): Promise<void> {
        fs.rename(oldPath, newPath);
      },
    },
    async writeFiles(files): Promise<void> {
      if (opts?.failOnWrite) throw new Error("Simulated Vercel batch write error");
      for (const file of files) fs.write(file.path, file.content);
    },
    async runCommand(params) {
      const env = params.env ?? {};
      observedEnvs.push({ ...env });
      const command =
        params.cmd === "/bin/sh" && params.args?.[0] === "-c" && params.args[1] !== undefined
          ? params.args[1]
          : [params.cmd, ...(params.args ?? [])];
      const exitCode = await runMockShell({
        fs,
        command,
        cwd: params.cwd ?? "/vercel/sandbox",
        env,
        ...(params.signal === undefined ? {} : { signal: params.signal }),
        emit: (stream, text) => {
          if (stream === "stdout") params.stdout?.write(text);
          else params.stderr?.write(text);
        },
      });
      return { exitCode };
    },
    async stop(): Promise<void> {
      stopCount += 1;
    },
  };

  return {
    sandbox,
    getStopCount: () => stopCount,
    getObservedEnvs: () => observedEnvs,
  };
}

function createFakeModalSandbox(opts?: { readonly failOnWrite?: boolean }): {
  readonly sandbox: ModalSandboxLike;
  readonly getTerminateCount: () => number;
} {
  const fs = new InMemoryPosixFs(["/workspace"]);
  let terminateCount = 0;

  const notFound = (path: string): Error => {
    const err = new Error(`Not found: ${path}`);
    err.name = "SandboxFilesystemNotFoundError";
    return err;
  };

  const textStreamOf = (chunks: readonly string[]): ReadableStream<string> =>
    new ReadableStream<string>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });

  const sandbox: ModalSandboxLike = {
    sandboxId: "sb_modal_mock_1",
    filesystem: {
      async stat(remotePath) {
        const node = fs.get(remotePath);
        if (node === undefined) throw notFound(remotePath);
        return {
          name: posix.basename(remotePath),
          path: posix.resolve(remotePath),
          type: node.kind === "directory" ? "directory" : "file",
          size: node.bytes?.byteLength ?? 0,
          modifiedTime: Math.floor(node.mtimeMs / 1000),
        };
      },
      async readBytes(remotePath): Promise<Uint8Array> {
        return fs.read(remotePath);
      },
      async writeBytes(data, remotePath): Promise<void> {
        if (opts?.failOnWrite) throw new Error("Simulated Modal staging upload error");
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
        fs.write(remotePath, bytes);
      },
      async listFiles(remotePath) {
        return fs.list(remotePath).map(({ name, path: p, node }) => ({
          name,
          path: p,
          type: node.kind === "directory" ? "directory" : "file",
          size: node.bytes?.byteLength ?? 0,
          modifiedTime: Math.floor(node.mtimeMs / 1000),
        }));
      },
      async makeDirectory(remotePath, mkdirOpts): Promise<void> {
        fs.mkdir(remotePath, mkdirOpts?.createParents ?? true);
      },
      async remove(remotePath, rmOpts): Promise<void> {
        fs.remove(remotePath, rmOpts?.recursive ?? false, false);
      },
    },
    async exec(argv, execParams) {
      if (argv[0] === "mv" && argv[1] === "--" && argv.length === 4) {
        try {
          fs.rename(argv[2] as string, argv[3] as string);
          return { stdout: textStreamOf([]), stderr: textStreamOf([]), wait: async () => 0 };
        } catch (err) {
          return {
            stdout: textStreamOf([]),
            stderr: textStreamOf([err instanceof Error ? err.message : String(err)]),
            wait: async () => 1,
          };
        }
      }

      const cwd = execParams?.workdir ?? "/workspace";
      const env = execParams?.env ?? {};
      const command = argv[0] === "/bin/sh" && argv[1] === "-c" ? (argv[2] ?? "") : argv;

      let outController!: ReadableStreamDefaultController<string>;
      let errController!: ReadableStreamDefaultController<string>;
      const stdout = new ReadableStream<string>({
        start(c) {
          outController = c;
        },
      });
      const stderr = new ReadableStream<string>({
        start(c) {
          errController = c;
        },
      });

      let abortWait!: () => void;
      const execAbort = new AbortController();
      abortWait = () => execAbort.abort();

      const done = runMockShell({
        fs,
        command,
        cwd,
        env,
        signal: execAbort.signal,
        emit: (stream, text) => {
          if (stream === "stdout") outController.enqueue(text);
          else errController.enqueue(text);
        },
      }).finally(() => {
        try {
          outController.close();
        } catch {
          // closed on cancel
        }
        try {
          errController.close();
        } catch {
          // closed on cancel
        }
      });

      return {
        stdout,
        stderr,
        wait: () => done,
        _wait: async (signal) => {
          if (signal?.aborted) {
            abortWait();
            const err = new Error("Aborted");
            err.name = "AbortError";
            throw err;
          }
          const onAbort = () => abortWait();
          signal?.addEventListener("abort", onAbort, { once: true });
          try {
            return await done;
          } finally {
            signal?.removeEventListener("abort", onAbort);
          }
        },
      };
    },
    async terminate(): Promise<void> {
      terminateCount += 1;
    },
  };

  return { sandbox, getTerminateCount: () => terminateCount };
}

function createFakeOpenSandbox(opts?: { readonly failOnWrite?: boolean }): {
  readonly sandbox: OpenSandboxLike;
  readonly getKillCount: () => number;
  readonly getCloseCount: () => number;
} {
  const fs = new InMemoryPosixFs(["/workspace"]);
  let killCount = 0;
  let closeCount = 0;

  const sandbox: OpenSandboxLike = {
    id: "osb_mock_1",
    files: {
      async getFileInfo(paths) {
        const out: Record<
          string,
          { readonly path: string; readonly type: string; readonly size: number; readonly modifiedAt: Date }
        > = {};
        for (const p of paths) {
          const node = fs.get(p);
          if (node !== undefined) {
            out[p] = {
              path: posix.resolve(p),
              type: node.kind === "directory" ? "directory" : "file",
              size: node.bytes?.byteLength ?? 0,
              modifiedAt: new Date(node.mtimeMs),
            };
          }
        }
        return out;
      },
      async listDirectory({ path }) {
        const selfNode = fs.get(path);
        const selfEntry =
          selfNode !== undefined
            ? [
                {
                  path: posix.resolve(path),
                  type: "directory",
                  size: 0,
                  modifiedAt: new Date(selfNode.mtimeMs),
                },
              ]
            : [];
        return [
          ...selfEntry,
          ...fs.list(path).map(({ path: p, node }) => ({
            path: p,
            type: node.kind === "directory" ? "directory" : "file",
            size: node.bytes?.byteLength ?? 0,
            modifiedAt: new Date(node.mtimeMs),
          })),
        ];
      },
      async createDirectories(entries) {
        for (const entry of entries) fs.mkdir(entry.path, true);
      },
      async deleteDirectories(paths) {
        for (const p of paths) fs.remove(p, true, false);
      },
      async deleteFiles(paths) {
        for (const p of paths) fs.remove(p, false, false);
      },
      async writeFiles(entries) {
        if (opts?.failOnWrite) throw new Error("Simulated OpenSandbox staging upload error");
        for (const entry of entries) {
          fs.write(entry.path, entry.data ?? new Uint8Array(0));
        }
      },
      async readBytes(path) {
        return fs.read(path);
      },
      async moveFiles(entries) {
        for (const entry of entries) fs.rename(entry.src, entry.dest);
      },
    },
    commands: {
      async run(command, runOpts, handlers, signal) {
        const exitCode = await runMockShell({
          fs,
          command,
          cwd: runOpts?.workingDirectory ?? "/workspace",
          env: runOpts?.envs ?? {},
          ...(signal === undefined ? {} : { signal }),
          emit: (stream, text) => {
            if (stream === "stdout") void handlers?.onStdout?.({ text });
            else void handlers?.onStderr?.({ text });
          },
        });
        if (exitCode !== 0) {
          return {
            exitCode,
            error: { name: "CommandExecError", value: `exit status ${String(exitCode)}`, exitCode },
          };
        }
        return { exitCode: 0 };
      },
    },
    async kill(): Promise<void> {
      killCount += 1;
    },
    async close(): Promise<void> {
      closeCount += 1;
    },
  };

  return { sandbox, getKillCount: () => killCount, getCloseCount: () => closeCount };
}

function createFakeCloudflareTarget(opts?: { readonly failOnWrite?: boolean }): {
  readonly target: CloudflareSandboxTarget;
  readonly getDestroyCount: () => number;
} {
  const fs = new InMemoryPosixFs(["/workspace"]);
  const encoder = new TextEncoder();
  let destroyCount = 0;

  const target: CloudflareSandboxTarget = {
    id: "cf_do_mock_1",
    container: {
      async exec(argv, execOpts) {
        const command = argv[0] === "/bin/sh" && argv[1] === "-c" ? (argv[2] ?? "") : argv;
        const cwd = execOpts?.cwd ?? "/workspace";
        const env = execOpts?.env ?? {};
        const execAbort = new AbortController();
        const forward = () => execAbort.abort();
        execOpts?.signal?.addEventListener("abort", forward, { once: true });
        if (execOpts?.signal?.aborted) execAbort.abort();

        let outController!: ReadableStreamDefaultController<Uint8Array>;
        let errController!: ReadableStreamDefaultController<Uint8Array>;
        const stdout = new ReadableStream<Uint8Array>({
          start(c) {
            outController = c;
          },
        });
        const stderr = new ReadableStream<Uint8Array>({
          start(c) {
            errController = c;
          },
        });

        const exitCode = runMockShell({
          fs,
          command,
          cwd,
          env,
          signal: execAbort.signal,
          emit: (stream, text) => {
            const bytes = encoder.encode(text);
            if (stream === "stdout") outController.enqueue(bytes);
            else errController.enqueue(bytes);
          },
        }).finally(() => {
          execOpts?.signal?.removeEventListener("abort", forward);
          try {
            outController.close();
          } catch {
            // already cancelled
          }
          try {
            errController.close();
          } catch {
            // already cancelled
          }
        });

        return {
          stdout,
          stderr,
          exitCode,
          kill: () => execAbort.abort(),
        };
      },
      async destroy() {
        destroyCount += 1;
      },
    },
    files: {
      async lstat(path) {
        const node = fs.get(path);
        if (node === undefined) {
          const err = new Error(`ENOENT: ${path}`) as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        }
        return {
          type: node.kind === "directory" ? "directory" : "file",
          size: BigInt(node.bytes?.byteLength ?? 0),
          modifiedAt: new Date(node.mtimeMs),
        };
      },
      async readFile(path) {
        const bytes = fs.read(path);
        return new Response(new Uint8Array(bytes));
      },
      async writeFile(path, content) {
        if (opts?.failOnWrite) throw new Error("Simulated Cloudflare staging upload error");
        const bytes =
          typeof content === "string" ? content : content instanceof Uint8Array ? content : new Uint8Array(content);
        fs.write(path, bytes);
      },
      async readDirectory(path) {
        return fs.list(path).map(({ name, node }) => ({
          name,
          type: node.kind === "directory" ? "directory" : "file",
        }));
      },
      async mkdir(path, mkdirOpts) {
        fs.mkdir(path, mkdirOpts?.recursive ?? false);
      },
      async rename(source, destination) {
        fs.rename(source, destination);
      },
      async remove(path, rmOpts) {
        fs.remove(path, rmOpts?.recursive ?? false, rmOpts?.force ?? false);
      },
    },
  };

  return { target, getDestroyCount: () => destroyCount };
}

// 1. Run shared SandboxProvider conformance suite across doubles and all 5 cloud adapters (including Cloudflare direct + gateway).
function createFakeSandboxPleaseSandbox(opts?: { readonly failOnWrite?: boolean }): {
  readonly sandbox: SandboxPleaseSandboxLike;
  readonly getKillCount: () => number;
} {
  const fs = new InMemoryPosixFs(["/home/user"]);
  let killCount = 0;
  const killed = new AbortController();

  const runHelper = (tokens: readonly string[]): { stdout: string; stderr: string; exitCode: number } | undefined => {
    const [cmd, ...rest] = tokens;
    const args = rest.filter((arg) => arg !== "--");
    const fail = (err: unknown) => ({
      stdout: "",
      stderr: `${cmd}: ${err instanceof Error ? err.message : String(err)}\n`,
      exitCode: 1,
    });
    try {
      switch (cmd) {
        case "stat": {
          const target = args.at(-1) ?? "";
          const node = fs.get(target);
          if (node === undefined) return fail(`cannot statx '${target}': No such file or directory`);
          const type = node.kind === "directory" ? "directory" : "regular file";
          return {
            stdout: `${type}\t${node.bytes?.byteLength ?? 0}\t${node.mtimeMs / 1000}\n`,
            stderr: "",
            exitCode: 0,
          };
        }
        case "find": {
          const entries = fs.list(args[0] ?? "");
          const stdout = entries
            .map(
              ({ name, node }) =>
                `${node.kind === "directory" ? "d" : "f"}\t${node.bytes?.byteLength ?? 0}\t${node.mtimeMs / 1000}\t${name}\0`,
            )
            .join("");
          return { stdout, stderr: "", exitCode: 0 };
        }
        case "mkdir":
          fs.mkdir(args.at(-1) ?? "", args.includes("-p"));
          return { stdout: "", stderr: "", exitCode: 0 };
        case "rm":
          fs.remove(args.at(-1) ?? "", args.includes("-r"), args.includes("-f"));
          return { stdout: "", stderr: "", exitCode: 0 };
        case "mv":
          fs.rename(args[0] ?? "", args[1] ?? "");
          return { stdout: "", stderr: "", exitCode: 0 };
        default:
          return undefined;
      }
    } catch (err) {
      return fail(err);
    }
  };

  const sandbox: SandboxPleaseSandboxLike = {
    id: "sbx_sandboxplease_mock_1",
    files: {
      async write(path, content): Promise<void> {
        if (opts?.failOnWrite) throw new Error("Simulated SandboxPlease staging upload error");
        fs.write(path, content);
      },
      async readBytes(path): Promise<Uint8Array> {
        return fs.read(path);
      },
    },
    async exec(cmd, execOpts) {
      const helper = runHelper(splitShellArgs(cmd));
      if (helper !== undefined) return helper;
      let stdout = "";
      let stderr = "";
      const exitCode = await runMockShell({
        fs,
        command: cmd,
        cwd: execOpts?.cwd ?? "/home/user/workspace",
        env: execOpts?.env ?? {},
        signal: killed.signal,
        emit: (stream, text) => {
          if (stream === "stdout") {
            stdout += text;
            execOpts?.onStdout?.(text);
          } else {
            stderr += text;
            execOpts?.onStderr?.(text);
          }
        },
      });
      return { stdout, stderr, exitCode };
    },
    async kill(): Promise<void> {
      killCount += 1;
      killed.abort();
    },
  };

  return { sandbox, getKillCount: () => killCount };
}

sandboxProviderConformance("local sandbox double", () => ({
  createProvider: () => createSandboxDouble(),
  remote: false,
  readOnlyRefusesExec: false,
}));

sandboxProviderConformance("remote sandbox double", () => ({
  createProvider: () => createRemoteSandboxDouble(),
  remote: true,
  readOnlyRefusesExec: false,
}));

sandboxProviderConformance("@fastagent-sh/fastagent/sandboxes/e2b", () => {
  let latestKillCount = () => 0;
  return {
    createProvider: () => {
      const opts: E2bSandboxProviderOptions = {
        createSandbox: async () => {
          const fake = createFakeE2bSandbox();
          latestKillCount = fake.getKillCount;
          return fake.sandbox;
        },
      };
      return createE2bSandboxProvider(opts);
    },
    remote: true,
    readOnlyRefusesExec: true,
    assertCleanedUp: () => {
      expect(latestKillCount()).toBe(1);
    },
  };
});

sandboxProviderConformance("@fastagent-sh/fastagent/sandboxes/vercel", () => {
  let latestStopCount = () => 0;
  return {
    createProvider: () => {
      const opts: VercelSandboxProviderOptions = {
        createSandbox: async () => {
          const fake = createFakeVercelSandbox();
          latestStopCount = fake.getStopCount;
          return fake.sandbox;
        },
      };
      return createVercelSandboxProvider(opts);
    },
    remote: true,
    readOnlyRefusesExec: true,
    assertCleanedUp: () => {
      expect(latestStopCount()).toBe(1);
    },
  };
});

sandboxProviderConformance("@fastagent-sh/fastagent/sandboxes/modal", () => {
  let latestTerminateCount = () => 0;
  return {
    createProvider: () => {
      const opts: ModalSandboxProviderOptions = {
        createSandbox: async () => {
          const fake = createFakeModalSandbox();
          latestTerminateCount = fake.getTerminateCount;
          return fake.sandbox;
        },
      };
      return createModalSandboxProvider(opts);
    },
    remote: true,
    readOnlyRefusesExec: true,
    assertCleanedUp: () => {
      expect(latestTerminateCount()).toBe(1);
    },
  };
});

sandboxProviderConformance("@fastagent-sh/fastagent/sandboxes/opensandbox", () => {
  let latestKillCount = () => 0;
  let latestCloseCount = () => 0;
  return {
    createProvider: () => {
      const opts: OpenSandboxProviderOptions = {
        createSandbox: async () => {
          const fake = createFakeOpenSandbox();
          latestKillCount = fake.getKillCount;
          latestCloseCount = fake.getCloseCount;
          return fake.sandbox;
        },
      };
      return createOpenSandboxProvider(opts);
    },
    remote: true,
    readOnlyRefusesExec: true,
    assertCleanedUp: () => {
      expect(latestKillCount()).toBe(1);
      expect(latestCloseCount()).toBe(1);
    },
  };
});

sandboxProviderConformance("@fastagent-sh/fastagent/sandboxes/cloudflare (direct container)", () => {
  let latestDestroyCount = () => 0;
  return {
    createProvider: () =>
      createCloudflareSandboxProvider({
        createContainer: async () => {
          const fake = createFakeCloudflareTarget();
          latestDestroyCount = fake.getDestroyCount;
          return fake.target;
        },
      }),
    remote: true,
    readOnlyRefusesExec: true,
    assertCleanedUp: () => {
      expect(latestDestroyCount()).toBe(1);
    },
  };
});

sandboxProviderConformance("@fastagent-sh/fastagent/sandboxes/cloudflare (Worker HTTP gateway)", () => {
  let latestDestroyCount = () => 0;
  return {
    createProvider: () => {
      const fake = createFakeCloudflareTarget();
      latestDestroyCount = fake.getDestroyCount;
      const handler = cloudflareSandboxWorkerHandler({
        apiKey: "cf-gateway-secret",
        getSandbox: () => fake.target,
      });
      return createCloudflareSandboxProvider({
        url: "https://sandbox.example.workers.dev",
        apiKey: "cf-gateway-secret",
        fetch: (input, init) => handler(new Request(input, init)),
      });
    },
    remote: true,
    readOnlyRefusesExec: true,
    assertCleanedUp: () => {
      expect(latestDestroyCount()).toBe(1);
    },
  };
});

sandboxProviderConformance("@fastagent-sh/fastagent/sandboxes/sandboxplease", () => {
  let latestKillCount = () => 0;
  return {
    createProvider: () =>
      createSandboxPleaseSandboxProvider({
        createSandbox: async () => {
          const fake = createFakeSandboxPleaseSandbox();
          latestKillCount = fake.getKillCount;
          return fake.sandbox;
        },
      }),
    remote: true,
    readOnlyRefusesExec: true,
    assertCleanedUp: () => {
      expect(latestKillCount()).toBe(1);
    },
  };
});

// 2. Adapter-specific lifecycle, rollback, missing peerDependency, and cross-harness integration tests.
describe("commercial cloud sandbox adapters: rollback, peerDependency errors, and cross-harness openAgent()", () => {
  const tempDirs: string[] = [];
  afterAll(() => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });

  const freshDir = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  it("rolls back (kill/stop) created cloud microVM if staging fails during open()", async () => {
    const workdir = freshDir("fa-cloud-rollback-");
    writeFileSync(join(workdir, "seed.txt"), "trigger-upload");

    const fakeE2b = createFakeE2bSandbox({ failOnWrite: true });
    const e2bProvider = createE2bSandboxProvider({ createSandbox: async () => fakeE2b.sandbox });
    await expect(
      e2bProvider.open({ instanceName: "rb-e2b", workdir, mode: "workspace", requiresShell: true }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof SandboxError && err.message.includes("Simulated E2B staging upload error"),
    );
    expect(fakeE2b.getKillCount()).toBe(1);

    const fakeVercel = createFakeVercelSandbox({ failOnWrite: true });
    const vercelProvider = createVercelSandboxProvider({ createSandbox: async () => fakeVercel.sandbox });
    await expect(
      vercelProvider.open({ instanceName: "rb-vercel", workdir, mode: "workspace", requiresShell: true }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof SandboxError && err.message.includes("Simulated Vercel batch write error"),
    );
    expect(fakeVercel.getStopCount()).toBe(1);

    const fakeModal = createFakeModalSandbox({ failOnWrite: true });
    const modalProvider = createModalSandboxProvider({ createSandbox: async () => fakeModal.sandbox });
    await expect(
      modalProvider.open({ instanceName: "rb-modal", workdir, mode: "workspace", requiresShell: true }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof SandboxError && err.message.includes("Simulated Modal staging upload error"),
    );
    expect(fakeModal.getTerminateCount()).toBe(1);

    const fakeOpenSandbox = createFakeOpenSandbox({ failOnWrite: true });
    const openSandboxProvider = createOpenSandboxProvider({ createSandbox: async () => fakeOpenSandbox.sandbox });
    await expect(
      openSandboxProvider.open({ instanceName: "rb-osb", workdir, mode: "workspace", requiresShell: true }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SandboxError && err.message.includes("Simulated OpenSandbox staging upload error"),
    );
    expect(fakeOpenSandbox.getKillCount()).toBe(1);
    expect(fakeOpenSandbox.getCloseCount()).toBe(1);

    const fakeCloudflare = createFakeCloudflareTarget({ failOnWrite: true });
    const cfProvider = createCloudflareSandboxProvider({ createContainer: async () => fakeCloudflare.target });
    await expect(
      cfProvider.open({ instanceName: "rb-cf", workdir, mode: "workspace", requiresShell: true }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SandboxError && err.message.includes("Simulated Cloudflare staging upload error"),
    );
    expect(fakeCloudflare.getDestroyCount()).toBe(1);

    const fakeSandboxPlease = createFakeSandboxPleaseSandbox({ failOnWrite: true });
    const sandboxPleaseProvider = createSandboxPleaseSandboxProvider({
      createSandbox: async () => fakeSandboxPlease.sandbox,
    });
    await expect(
      sandboxPleaseProvider.open({ instanceName: "rb-sp", workdir, mode: "workspace", requiresShell: true }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SandboxError && err.message.includes("Simulated SandboxPlease staging upload error"),
    );
    expect(fakeSandboxPlease.getKillCount()).toBe(1);
  });

  it("fails visibly with install instructions when optional peerDependencies are missing", async () => {
    const workdir = freshDir("fa-cloud-missing-peer-");

    await expect(
      createE2bSandboxProvider().open({ instanceName: "no-e2b", workdir, mode: "workspace", requiresShell: true }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SandboxError && err.code === "unavailable" && err.message.includes("npm install e2b"),
    );

    await expect(
      createVercelSandboxProvider().open({
        instanceName: "no-vercel",
        workdir,
        mode: "workspace",
        requiresShell: true,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SandboxError &&
        err.code === "unavailable" &&
        err.message.includes("npm install @vercel/sandbox"),
    );

    await expect(
      createModalSandboxProvider().open({
        instanceName: "no-modal",
        workdir,
        mode: "workspace",
        requiresShell: true,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SandboxError && err.code === "unavailable" && err.message.includes("npm install modal"),
    );

    await expect(
      createOpenSandboxProvider().open({
        instanceName: "no-osb",
        workdir,
        mode: "workspace",
        requiresShell: true,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SandboxError &&
        err.code === "unavailable" &&
        err.message.includes("npm install @alibaba-group/opensandbox"),
    );

    await expect(
      createSandboxPleaseSandboxProvider().open({
        instanceName: "no-sp",
        workdir,
        mode: "workspace",
        requiresShell: true,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SandboxError && err.code === "unavailable" && err.message.includes("npm install sandboxplease"),
    );
  });

  it.each([
    { adapter: "e2b", harness: "pi-durable" as const },
    { adapter: "e2b", harness: "dsh" as const },
    { adapter: "vercel-sandbox", harness: "pi-durable" as const },
    { adapter: "vercel-sandbox", harness: "dsh" as const },
    { adapter: "modal", harness: "pi-durable" as const },
    { adapter: "modal", harness: "dsh" as const },
    { adapter: "opensandbox", harness: "pi-durable" as const },
    { adapter: "opensandbox", harness: "dsh" as const },
    { adapter: "cloudflare", harness: "pi-durable" as const },
    { adapter: "cloudflare", harness: "dsh" as const },
    { adapter: "sandboxplease", harness: "pi-durable" as const },
    { adapter: "sandboxplease", harness: "dsh" as const },
  ])(
    "runs $adapter end-to-end inside openAgent() on harness=$harness (read, write, bash, skills, protected paths)",
    async ({ adapter, harness }) => {
      const agentDir = freshDir(`fa-cloud-agent-${adapter}-${harness}-`);
      mkdirSync(join(agentDir, "skills", "triage"), { recursive: true });
      writeFileSync(
        join(agentDir, "skills", "triage", "SKILL.md"),
        "---\nname: triage\ndescription: Triage alerts.\n---\nCloud skill instructions.\n",
      );
      writeFileSync(join(agentDir, "AGENTS.md"), "Cloud sandbox test agent.\n");
      writeFileSync(join(agentDir, "package.json"), JSON.stringify({ name: "cloud-test-agent", type: "module" }));
      writeFileSync(
        join(agentDir, "fastagent.config.ts"),
        `import { createFauxCore, createProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { defineAgent } from "@fastagent-sh/fastagent";
const core = createFauxCore({ provider: "cloud", api: "cloud" });
const stream = (...args) => {
  const last = args[1].messages.at(-1);
  if (last?.role === "toolResult") {
    const text = Array.isArray(last.content) ? (last.content[0]?.text ?? "") : String(last.content);
    core.appendResponses([fauxAssistantMessage((last.isError ? "ERR:" : "OK:") + text)]);
  } else {
    const raw = typeof last?.content === "string"
      ? last.content
      : Array.isArray(last?.content)
        ? last.content.map((p) => (p && typeof p === "object" && "text" in p ? p.text : "")).join("")
        : "";
    const parsed = JSON.parse(raw);
    core.appendResponses([fauxAssistantMessage([fauxToolCall(parsed.tool, parsed.args)], { stopReason: "toolUse" })]);
  }
  return core.streamSimple(...args);
};
export default defineAgent({
  model: "cloud/" + core.getModel().id,
  codingTools: ["read", "write", "edit", "bash"],
  providers: [
    createProvider({
      id: "cloud",
      auth: { apiKey: { name: "CLOUD", resolve: async () => ({ auth: {} }) } },
      models: core.models,
      api: { stream, streamSimple: stream },
    }),
  ],
});
`,
      );

      const definition = await loadSourceDefinition(agentDir);
      const root = freshDir(`fa-cloud-root-${adapter}-${harness}-`);
      writeFileSync(join(root, "seeded.txt"), "from-host-workspace\n");

      const sandboxProvider =
        adapter === "e2b"
          ? createE2bSandboxProvider({ createSandbox: async () => createFakeE2bSandbox().sandbox })
          : adapter === "vercel-sandbox"
            ? createVercelSandboxProvider({ createSandbox: async () => createFakeVercelSandbox().sandbox })
            : adapter === "modal"
              ? createModalSandboxProvider({ createSandbox: async () => createFakeModalSandbox().sandbox })
              : adapter === "opensandbox"
                ? createOpenSandboxProvider({ createSandbox: async () => createFakeOpenSandbox().sandbox })
                : adapter === "sandboxplease"
                  ? createSandboxPleaseSandboxProvider({
                      createSandbox: async () => createFakeSandboxPleaseSandbox().sandbox,
                    })
                  : (() => {
                      const fake = createFakeCloudflareTarget();
                      const handler = cloudflareSandboxWorkerHandler({
                        apiKey: "cf-e2e-token",
                        getSandbox: () => fake.target,
                      });
                      return createCloudflareSandboxProvider({
                        url: "https://sandbox.example.workers.dev",
                        apiKey: "cf-e2e-token",
                        fetch: (input, init) => handler(new Request(input, init)),
                      });
                    })();

      const agent = await openAgent(definition, {
        root,
        harness,
        sandbox: sandboxProvider,
        env: { SAFE_ENV: "cloud-ok" },
      });

      try {
        const session = await agent.sessions.create();
        const sendTool = async (tool: string, args: Record<string, unknown>) =>
          (await agent.messages.send({ sessionId: session.id, content: JSON.stringify({ tool, args }) }, { wait: 15 }))
            .answer?.text ?? "";

        expect(await sendTool("read", { path: "seeded.txt" })).toContain("from-host-workspace");
        expect(await sendTool("read", { path: join(agentDir, "skills", "triage", "SKILL.md") })).toContain(
          "Cloud skill instructions.",
        );
        expect(await sendTool("write", { path: "remote-only.txt", content: "written-in-vm" })).toMatch(/^OK:/);
        expect(await sendTool("read", { path: "remote-only.txt" })).toContain("written-in-vm");
        expect(await sendTool("bash", { command: "env" })).toContain("SAFE_ENV=cloud-ok");
        expect(await sendTool("write", { path: ".state/tamper.txt", content: "no" })).toMatch(/^ERR:[\s\S]*protected/);
        expect(await sendTool("read", { path: "../escape.txt" })).toMatch(/^ERR:[\s\S]*Path escapes workspace/);
      } finally {
        await agent.close();
      }
    },
  );

  it("shares one close promise across concurrent close() calls on both E2B and Vercel adapters", async () => {
    const workdir = freshDir("fa-cloud-concurrent-close-");

    // E2B slow kill()
    let releaseKill!: () => void;
    let killCalls = 0;
    const baseE2b = createFakeE2bSandbox().sandbox;
    const e2bSession = await createE2bSandboxProvider({
      createSandbox: async () => ({
        ...baseE2b,
        kill: async () => {
          killCalls += 1;
          await new Promise<void>((resolve) => {
            releaseKill = resolve;
          });
        },
      }),
    }).open({ instanceName: "cc-e2b", workdir, mode: "workspace", requiresShell: false });

    let e2bSecondResolved = false;
    const e2bFirst = e2bSession.close();
    const e2bSecond = Promise.resolve(e2bSession.close()).then(() => {
      e2bSecondResolved = true;
    });
    await Promise.resolve();
    expect(killCalls).toBe(1);
    expect(e2bSecondResolved).toBe(false);
    releaseKill();
    await Promise.all([e2bFirst, e2bSecond]);
    expect(e2bSecondResolved).toBe(true);
    expect(killCalls).toBe(1);

    // Vercel slow stop()
    let releaseStop!: () => void;
    let stopCalls = 0;
    const baseVercel = createFakeVercelSandbox().sandbox;
    const vercelSession = await createVercelSandboxProvider({
      createSandbox: async () => ({
        ...baseVercel,
        stop: async () => {
          stopCalls += 1;
          await new Promise<void>((resolve) => {
            releaseStop = resolve;
          });
        },
      }),
    }).open({ instanceName: "cc-vercel", workdir, mode: "workspace", requiresShell: false });

    let vercelSecondResolved = false;
    const vercelFirst = vercelSession.close();
    const vercelSecond = Promise.resolve(vercelSession.close()).then(() => {
      vercelSecondResolved = true;
    });
    await Promise.resolve();
    expect(stopCalls).toBe(1);
    expect(vercelSecondResolved).toBe(false);
    releaseStop();
    await Promise.all([vercelFirst, vercelSecond]);
    expect(vercelSecondResolved).toBe(true);
    expect(stopCalls).toBe(1);
  });

  it("flushes split multi-byte UTF-8 chunks before Vercel exec() resolves and uses E2B batch writeFiles() for staging", async () => {
    const workdir = freshDir("fa-cloud-stream-batch-");
    writeFileSync(join(workdir, "a.txt"), "alpha");
    writeFileSync(join(workdir, "b.txt"), "beta");

    // 1. Vercel exec flushes trailing multi-byte UTF-8 before returning
    const baseVercel = createFakeVercelSandbox().sandbox;
    const emojiBytes = Buffer.from("ok:🚀", "utf8");
    const vercelSession = await createVercelSandboxProvider({
      createSandbox: async () => ({
        ...baseVercel,
        runCommand: async (params) => {
          // Split the 4-byte UTF-8 rocket emoji across two writes so TextDecoder holds trailing bytes until final()
          params.stdout?.write(emojiBytes.subarray(0, 5));
          params.stdout?.write(emojiBytes.subarray(5));
          return { exitCode: 0 };
        },
      }),
    }).open({ instanceName: "utf8-vercel", workdir, mode: "workspace", requiresShell: true });
    try {
      const received: string[] = [];
      const res = await vercelSession.exec({
        command: "echo emoji",
        onOutput: (chunk) => {
          if (chunk.stream === "stdout") received.push(chunk.text);
        },
      });
      expect(res.exitCode).toBe(0);
      expect(received.join("")).toBe("ok:🚀");
    } finally {
      await vercelSession.close();
    }

    // 2. E2B stages multiple files via batch writeFiles() when available instead of serial write() calls
    const baseE2b = createFakeE2bSandbox().sandbox;
    let batchCalls = 0;
    let singleWriteCalls = 0;
    const e2bSession = await createE2bSandboxProvider({
      createSandbox: async () => ({
        ...baseE2b,
        files: {
          ...baseE2b.files,
          write: async (path, data, opts) => {
            singleWriteCalls += 1;
            return baseE2b.files.write(path, data, opts);
          },
          writeFiles: async (entries) => {
            batchCalls += 1;
            for (const entry of entries) await baseE2b.files.write(entry.path, entry.data);
          },
        },
      }),
    }).open({ instanceName: "batch-e2b", workdir, mode: "workspace", requiresShell: false });
    try {
      expect(batchCalls).toBe(1);
      expect(singleWriteCalls).toBe(0);
      expect(new TextDecoder().decode(await e2bSession.readBytes("a.txt"))).toBe("alpha");
      expect(new TextDecoder().decode(await e2bSession.readBytes("b.txt"))).toBe("beta");
    } finally {
      await e2bSession.close();
    }
  });

  it("falls back to resolving optional e2b and @vercel/sandbox peers from ctx.workdir when absent from fastagent's own tree", async () => {
    const e2bProject = freshDir("fa-cloud-peer-e2b-");
    mkdirSync(join(e2bProject, "node_modules", "e2b"), { recursive: true });
    writeFileSync(
      join(e2bProject, "node_modules", "e2b", "package.json"),
      JSON.stringify({ name: "e2b", type: "module", exports: "./index.mjs" }),
    );
    writeFileSync(
      join(e2bProject, "node_modules", "e2b", "index.mjs"),
      `export const Sandbox = {
  async create() {
    return {
      sandboxId: "proj-e2b-1",
      files: {
        read: async () => new Uint8Array(),
        write: async () => {},
        list: async () => [],
        makeDir: async () => true,
        rename: async () => {},
        remove: async () => {},
        getInfo: async () => ({ name: "workspace", path: "/home/user/workspace", type: "dir", size: 0 }),
      },
      commands: { run: async () => ({ exitCode: 0 }) },
      kill: async () => {},
    };
  },
};
`,
    );
    const e2bSession = await createE2bSandboxProvider({ syncWorkspace: false }).open({
      instanceName: "peer-e2b",
      workdir: e2bProject,
      mode: "workspace",
      requiresShell: false,
    });
    try {
      expect(e2bSession.id).toBe("e2b:proj-e2b-1");
    } finally {
      await e2bSession.close();
    }

    const vercelProject = freshDir("fa-cloud-peer-vercel-");
    mkdirSync(join(vercelProject, "node_modules", "@vercel", "sandbox"), { recursive: true });
    writeFileSync(
      join(vercelProject, "node_modules", "@vercel", "sandbox", "package.json"),
      JSON.stringify({ name: "@vercel/sandbox", type: "module", exports: "./index.mjs" }),
    );
    writeFileSync(
      join(vercelProject, "node_modules", "@vercel", "sandbox", "index.mjs"),
      `export const Sandbox = {
  async create() {
    return {
      name: "proj-vercel-1",
      cwd: "/vercel/sandbox",
      fs: {
        readFile: async () => new Uint8Array(),
        writeFile: async () => {},
        mkdir: async () => {},
        readdir: async () => [],
        lstat: async () => ({ isFile: () => false, isDirectory: () => true, isSymbolicLink: () => false, size: 0, mtimeMs: 0 }),
        rm: async () => {},
        rename: async () => {},
      },
      runCommand: async () => ({ exitCode: 0 }),
      stop: async () => {},
    };
  },
};
`,
    );
    const vercelSession = await createVercelSandboxProvider({ syncWorkspace: false }).open({
      instanceName: "peer-vercel",
      workdir: vercelProject,
      mode: "workspace",
      requiresShell: false,
    });
    try {
      expect(vercelSession.id).toBe("vercel-sandbox:proj-vercel-1");
    } finally {
      await vercelSession.close();
    }

    // Missing peer error walks up from nested workdirs (e.g. `.fastagent/dev`) to detect the project package manager.
    const pnpmProject = freshDir("fa-cloud-peer-pnpm-");
    const nestedDevWorkdir = join(pnpmProject, ".fastagent", "dev");
    mkdirSync(nestedDevWorkdir, { recursive: true });
    writeFileSync(join(pnpmProject, "package.json"), JSON.stringify({ name: "pnpm-sbx", type: "module" }));
    writeFileSync(join(pnpmProject, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    await expect(
      createE2bSandboxProvider({ syncWorkspace: false }).open({
        instanceName: "peer-pnpm",
        workdir: nestedDevWorkdir,
        mode: "workspace",
        requiresShell: false,
      }),
    ).rejects.toThrow(/pnpm add e2b/);
  });

  it("never misreports failed OpenSandbox errors as exitCode 0 and merges ctx.secrets into plain connectionConfig objects", async () => {
    const workdir = freshDir("fa-osb-regressions-");

    // 1. Legacy error.value containing "0" or unrelated port numbers must never report exitCode 0 or 8080
    const baseOsb = createFakeOpenSandbox().sandbox;
    const osbSession = await createOpenSandboxProvider({
      syncWorkspace: false,
      createSandbox: async () => ({
        ...baseOsb,
        commands: {
          run: async (cmd) => {
            if (cmd === "zero-msg") {
              return { error: { name: "CommandExecError", value: "0 bytes written before failure" } };
            }
            if (cmd === "port-msg") {
              return { error: { name: "CommandExecError", value: "failed connecting to port 8080" } };
            }
            return { error: { name: "CommandExecError", value: "exit status 42" } };
          },
        },
      }),
    }).open({ instanceName: "osb-exit", workdir, mode: "workspace", requiresShell: true });
    try {
      expect((await osbSession.exec({ command: "zero-msg" })).exitCode).toBe(1);
      expect((await osbSession.exec({ command: "port-msg" })).exitCode).toBe(1);
      expect((await osbSession.exec({ command: "status-42" })).exitCode).toBe(42);
    } finally {
      await osbSession.close();
    }

    // 2. Plain createParams.connectionConfig object merges ctx.secrets OPEN_SANDBOX_API_KEY / OPEN_SANDBOX_DOMAIN
    const osbProject = freshDir("fa-osb-conn-merge-");
    mkdirSync(join(osbProject, "node_modules", "@alibaba-group", "opensandbox"), { recursive: true });
    writeFileSync(
      join(osbProject, "node_modules", "@alibaba-group", "opensandbox", "package.json"),
      JSON.stringify({ name: "@alibaba-group/opensandbox", type: "module", exports: "./index.mjs" }),
    );
    writeFileSync(
      join(osbProject, "node_modules", "@alibaba-group", "opensandbox", "index.mjs"),
      `export class ConnectionConfig {
  constructor(opts) { this.opts = opts; }
  getBaseUrl() { return this.opts?.domain ?? ""; }
}
export const Sandbox = {
  async create(opts) {
    return {
      id: JSON.stringify(opts.connectionConfig?.opts ?? {}),
      files: {
        getFileInfo: async () => ({}),
        listDirectory: async () => [],
        createDirectories: async () => {},
        deleteDirectories: async () => {},
        deleteFiles: async () => {},
        writeFiles: async () => {},
        readBytes: async () => new Uint8Array(),
        moveFiles: async () => {},
      },
      commands: { run: async () => ({ exitCode: 0 }) },
      kill: async () => {},
      close: async () => {},
    };
  },
};
`,
    );
    const mergedSession = await createOpenSandboxProvider({
      syncWorkspace: false,
      createParams: { connectionConfig: { protocol: "http", requestTimeoutSeconds: 60 } },
    }).open({
      instanceName: "osb-merge",
      workdir: osbProject,
      mode: "workspace",
      requiresShell: false,
      secrets: { OPEN_SANDBOX_API_KEY: "osb-secret-key", OPEN_SANDBOX_DOMAIN: "osb.internal:8080" },
    });
    try {
      expect(JSON.parse(mergedSession.id.replace(/^opensandbox:/, ""))).toEqual({
        domain: "osb.internal:8080",
        apiKey: "osb-secret-key",
        protocol: "http",
        requestTimeoutSeconds: 60,
      });
    } finally {
      await mergedSession.close();
    }
  });

  it("enforces Cloudflare gateway auth, reports missing CLOUDFLARE_SANDBOX_URL clearly, and lazy-loads @cloudflare/sandbox Files", async () => {
    const workdir = freshDir("fa-cf-specific-");

    // 1. Missing CLOUDFLARE_SANDBOX_URL fails visibly
    await expect(
      createCloudflareSandboxProvider({ syncWorkspace: false }).open({
        instanceName: "no-cf-url",
        workdir,
        mode: "workspace",
        requiresShell: false,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SandboxError && err.code === "unavailable" && err.message.includes("CLOUDFLARE_SANDBOX_URL"),
    );

    // 2. Gateway fails closed when apiKey is missing/empty unless allowUnauthenticated: true is explicit,
    // rejects wrong Bearer tokens, and validates malformed sessionId / path / command / env inputs.
    const fake = createFakeCloudflareTarget();
    expect(() => cloudflareSandboxWorkerHandler({ getSandbox: () => fake.target })).toThrow(
      /requires a non-empty apiKey/,
    );
    expect(() => cloudflareSandboxWorkerHandler({ apiKey: "   ", getSandbox: () => fake.target })).toThrow(
      /requires a non-empty apiKey/,
    );
    const handler = cloudflareSandboxWorkerHandler({
      apiKey: "expected-cf-token",
      getSandbox: () => fake.target,
    });
    await expect(
      createCloudflareSandboxProvider({
        syncWorkspace: false,
        url: "https://sandbox.example.workers.dev",
        apiKey: "wrong-token",
        fetch: (input, init) => handler(new Request(input, init)),
      }).open({ instanceName: "bad-auth", workdir, mode: "workspace", requiresShell: false }),
    ).rejects.toSatisfy((err: unknown) => err instanceof SandboxError && err.code === "permission_denied");

    const authHeaders = { authorization: "Bearer expected-cf-token", "content-type": "application/json" };
    const badEncoding = await handler(
      new Request("https://sandbox.example.workers.dev/v1/sessions/%ZZ/fs/stat", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ path: "/workspace/a.txt" }),
      }),
    );
    expect(badEncoding.status).toBe(400);

    const relativePath = await handler(
      new Request("https://sandbox.example.workers.dev/v1/sessions/s1/fs/stat", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ path: "relative.txt" }),
      }),
    );
    expect(relativePath.status).toBe(400);

    const badCommand = await handler(
      new Request("https://sandbox.example.workers.dev/v1/sessions/s1/exec", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ command: 123 }),
      }),
    );
    expect(badCommand.status).toBe(400);

    const badEnv = await handler(
      new Request("https://sandbox.example.workers.dev/v1/sessions/s1/exec", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ command: "echo hi", env: { BAD: 42 } }),
      }),
    );
    expect(badEnv.status).toBe(400);

    // 3. Direct container without `files` resolves @cloudflare/sandbox Files from project node_modules
    const cfProject = freshDir("fa-cf-peer-files-");
    mkdirSync(join(cfProject, "node_modules", "@cloudflare", "sandbox"), { recursive: true });
    writeFileSync(
      join(cfProject, "node_modules", "@cloudflare", "sandbox", "package.json"),
      JSON.stringify({ name: "@cloudflare/sandbox", type: "module", exports: "./index.mjs" }),
    );
    writeFileSync(
      join(cfProject, "node_modules", "@cloudflare", "sandbox", "index.mjs"),
      `export class Files {
  constructor() {}
  async lstat() { return { type: "directory", size: 0n, modifiedAt: new Date() }; }
  async readFile() { return new Response("ok"); }
  async writeFile() {}
  async readDirectory() { return []; }
  async mkdir() {}
  async rename() {}
  async remove() {}
}
`,
    );
    const cfPeerSession = await createCloudflareSandboxProvider({
      syncWorkspace: false,
      createContainer: async () => ({ id: "cf-peer-1", container: fake.target.container }),
    }).open({ instanceName: "cf-peer", workdir: cfProject, mode: "workspace", requiresShell: false });
    try {
      expect(cfPeerSession.id).toBe("cloudflare:cf-peer-1");
    } finally {
      await cfPeerSession.close();
    }
  });

  it("fails closed across all 6 cloud sandbox providers when ctx.secrets is scoped and credentials are missing", async () => {
    const project = freshDir("fa-cloud-fail-closed-");
    const writeFakePkg = (pkgPath: string[], pkgName: string, body: string) => {
      const dir = join(project, "node_modules", ...pkgPath);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: pkgName, type: "module", exports: "./index.mjs" }),
      );
      writeFileSync(join(dir, "index.mjs"), body);
    };

    writeFakePkg(
      ["e2b"],
      "e2b",
      `export const Sandbox = {
  async create(opts) {
    if (!opts?.apiKey) throw new Error("SDK_CALLED_WITHOUT_EXPLICIT_KEY");
    return {
      sandboxId: "e2b-scoped",
      files: {
        read: async () => new Uint8Array(),
        write: async () => {},
        list: async () => [],
        makeDir: async () => true,
        rename: async () => {},
        remove: async () => {},
        getInfo: async () => ({ name: "workspace", path: "/home/user/workspace", type: "dir", size: 0 }),
      },
      commands: { run: async () => ({ exitCode: 0 }) },
      kill: async () => {},
    };
  },
};
`,
    );
    writeFakePkg(
      ["@vercel", "sandbox"],
      "@vercel/sandbox",
      `export const Sandbox = {
  async create(opts) {
    if (opts?.token === "trigger-oidc-err") {
      const err = new Error("Could not get credentials from OIDC context.");
      err.name = "LocalOidcContextError";
      throw err;
    }
    if (!opts?.token || !opts?.teamId || !opts?.projectId) throw new Error("SDK_CALLED_WITHOUT_TOP_LEVEL_AUTH");
    return {
      name: \`vercel-scoped-\${opts.teamId}-\${opts.projectId}\`,
      cwd: "/vercel/sandbox",
      fs: {
        readFile: async () => new Uint8Array(),
        writeFile: async () => {},
        mkdir: async () => {},
        readdir: async () => [],
        lstat: async () => ({ isFile: () => false, isDirectory: () => true, isSymbolicLink: () => false, size: 0, mtimeMs: 0 }),
        rm: async () => {},
        rename: async () => {},
      },
      runCommand: async () => ({ exitCode: 0 }),
      stop: async () => {},
    };
  },
};
`,
    );
    writeFakePkg(
      ["modal"],
      "modal",
      `export class ModalClient {
  constructor(opts) {
    if (!opts?.tokenId || !opts?.tokenSecret) throw new Error("SDK_CALLED_WITHOUT_EXPLICIT_TOKENS");
  }
  apps = { fromName: async () => ({}) };
  images = { fromRegistry: () => ({}), fromName: async () => ({}) };
  sandboxes = {
    create: async () => ({
      sandboxId: "modal-scoped",
      filesystem: {
        stat: async () => ({ name: "workspace", path: "/workspace", type: "directory", size: 0, modifiedTime: 0 }),
        readBytes: async () => new Uint8Array(),
        writeBytes: async () => {},
        listFiles: async () => [],
        makeDirectory: async () => {},
        remove: async () => {},
      },
      exec: async () => ({
        stdout: new ReadableStream({ start(c) { c.close(); } }),
        stderr: new ReadableStream({ start(c) { c.close(); } }),
        wait: async () => 0,
      }),
      terminate: async () => {},
    }),
  };
}
`,
    );
    writeFakePkg(
      ["@alibaba-group", "opensandbox"],
      "@alibaba-group/opensandbox",
      `export class ConnectionConfig {
  constructor(opts) { this.opts = opts; }
  getBaseUrl() { return this.opts?.domain ?? ""; }
}
export const Sandbox = {
  async create(opts) {
    if (!opts?.connectionConfig) throw new Error("SDK_CALLED_WITHOUT_EXPLICIT_CONFIG");
    return {
      id: JSON.stringify(opts.connectionConfig.opts ?? {}),
      files: {
        getFileInfo: async () => ({}),
        listDirectory: async () => [],
        createDirectories: async () => {},
        deleteDirectories: async () => {},
        deleteFiles: async () => {},
        writeFiles: async () => {},
        readBytes: async () => new Uint8Array(),
        moveFiles: async () => {},
      },
      commands: { run: async () => ({ exitCode: 0 }) },
      kill: async () => {},
      close: async () => {},
    };
  },
};
`,
    );

    writeFakePkg(
      ["sandboxplease"],
      "sandboxplease",
      `export class SandboxPlease {
  constructor(opts) {
    if (!opts?.apiKey) throw new Error("SDK_CALLED_WITHOUT_EXPLICIT_KEY");
    this.opts = opts;
  }
  sandboxes = {
    create: async (params) => ({
      id: JSON.stringify({ baseURL: this.opts.baseURL ?? null, ...params }),
      files: { write: async () => {}, readBytes: async () => new Uint8Array() },
      exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      kill: async () => {},
    }),
  };
}
`,
    );

    const prevCfUrl = process.env.CLOUDFLARE_SANDBOX_URL;
    const prevCfToken = process.env.CLOUDFLARE_SANDBOX_TOKEN;
    const fakeCf = createFakeCloudflareTarget();
    const cfHandler = cloudflareSandboxWorkerHandler({
      apiKey: "host-cf-token",
      getSandbox: () => fakeCf.target,
    });
    const cfFetch: typeof fetch = (input, init) => cfHandler(new Request(input, init));
    process.env.CLOUDFLARE_SANDBOX_URL = "https://host-ambient.workers.dev";
    process.env.CLOUDFLARE_SANDBOX_TOKEN = "host-cf-token";

    try {
      const scopedEmpty = {
        instanceName: "tenant-b",
        workdir: project,
        mode: "workspace" as const,
        requiresShell: false,
        secrets: {},
      };

      // All 6 providers must fail closed on empty scoped `ctx.secrets: {}` without invoking vendor SDKs or host process.env.
      await expect(createE2bSandboxProvider({ syncWorkspace: false }).open(scopedEmpty)).rejects.toSatisfy(
        (err: unknown) => err instanceof SandboxError && err.code === "unavailable" && /E2B_API_KEY/.test(err.message),
      );
      await expect(createVercelSandboxProvider({ syncWorkspace: false }).open(scopedEmpty)).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof SandboxError && err.code === "unavailable" && /VERCEL_OIDC_TOKEN/.test(err.message),
      );
      await expect(createModalSandboxProvider({ syncWorkspace: false }).open(scopedEmpty)).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof SandboxError && err.code === "unavailable" && /MODAL_TOKEN_ID/.test(err.message),
      );
      await expect(createOpenSandboxProvider({ syncWorkspace: false }).open(scopedEmpty)).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof SandboxError && err.code === "unavailable" && /OPEN_SANDBOX_API_KEY/.test(err.message),
      );
      await expect(
        createCloudflareSandboxProvider({ syncWorkspace: false, fetch: cfFetch }).open(scopedEmpty),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof SandboxError && err.code === "unavailable" && /CLOUDFLARE_SANDBOX_URL/.test(err.message),
      );

      await expect(createSandboxPleaseSandboxProvider({ syncWorkspace: false }).open(scopedEmpty)).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof SandboxError && err.code === "unavailable" && /SANDBOXPLEASE_API_KEY/.test(err.message),
      );

      // Whitespace-only or malformed Vercel OIDC credentials must also fail closed under scoped `ctx.secrets`.
      await expect(
        createVercelSandboxProvider({ syncWorkspace: false }).open({
          ...scopedEmpty,
          secrets: { VERCEL_OIDC_TOKEN: "   " },
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof SandboxError && err.code === "unavailable" && /VERCEL_OIDC_TOKEN/.test(err.message),
      );
      await expect(
        createVercelSandboxProvider({ syncWorkspace: false }).open({
          ...scopedEmpty,
          secrets: { VERCEL_OIDC_TOKEN: "not-a-jwt" },
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof SandboxError && err.code === "unavailable" && /Invalid VERCEL_OIDC_TOKEN/.test(err.message),
      );

      // Even when tenant provides CLOUDFLARE_SANDBOX_URL without CLOUDFLARE_SANDBOX_TOKEN, host process.env token must NOT leak.
      await expect(
        createCloudflareSandboxProvider({ syncWorkspace: false, fetch: cfFetch }).open({
          ...scopedEmpty,
          secrets: { CLOUDFLARE_SANDBOX_URL: "https://host-ambient.workers.dev" },
        }),
      ).rejects.toSatisfy((err: unknown) => err instanceof SandboxError && err.code === "permission_denied");

      // OpenSandbox with only a domain (via ctx.secrets or plain createParams.connectionConfig) must pass explicit
      // `apiKey: ""` so `@alibaba-group/opensandbox` never inherits ambient host OPEN_SANDBOX_API_KEY.
      const osbDomainOnly = await createOpenSandboxProvider({ syncWorkspace: false }).open({
        ...scopedEmpty,
        secrets: { OPEN_SANDBOX_DOMAIN: "localhost:8080" },
      });
      try {
        expect(JSON.parse(osbDomainOnly.id.replace(/^opensandbox:/, ""))).toEqual({
          domain: "localhost:8080",
          apiKey: "",
        });
      } finally {
        await osbDomainOnly.close();
      }
      const osbExistingDomainOnly = await createOpenSandboxProvider({
        syncWorkspace: false,
        createParams: { connectionConfig: { domain: "localhost:8080" } },
      }).open(scopedEmpty);
      try {
        expect(JSON.parse(osbExistingDomainOnly.id.replace(/^opensandbox:/, ""))).toEqual({
          domain: "localhost:8080",
          apiKey: "",
        });
        // Driver errors rewrite internal remotePath back to the caller-supplied path.
        await expect(osbExistingDomainOnly.remove("missing.txt")).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof SandboxError &&
            err.code === "not_found" &&
            err.path === "missing.txt" &&
            !err.message.includes("/workspace/"),
        );
      } finally {
        await osbExistingDomainOnly.close();
      }

      // Passing explicit scoped credentials succeeds across all 6 providers.
      const s1 = await createE2bSandboxProvider({ syncWorkspace: false }).open({
        ...scopedEmpty,
        secrets: { E2B_API_KEY: "tenant-e2b" },
      });
      await s1.close();
      const fakeOidcJwt = [
        Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url"),
        Buffer.from(JSON.stringify({ owner_id: "team_tenant1", project_id: "prj_tenant1" })).toString("base64url"),
        "sig",
      ].join(".");
      const s2 = await createVercelSandboxProvider({ syncWorkspace: false }).open({
        ...scopedEmpty,
        secrets: { VERCEL_OIDC_TOKEN: fakeOidcJwt },
      });
      expect(s2.id).toBe("vercel-sandbox:vercel-scoped-team_tenant1-prj_tenant1");
      await s2.close();

      // LocalOidcContextError from @vercel/sandbox classifies cleanly as SandboxError("unavailable").
      await expect(
        createVercelSandboxProvider({ syncWorkspace: false }).open({
          ...scopedEmpty,
          secrets: { VERCEL_TOKEN: "trigger-oidc-err", VERCEL_TEAM_ID: "team_1", VERCEL_PROJECT_ID: "prj_1" },
        }),
      ).rejects.toSatisfy((err: unknown) => err instanceof SandboxError && err.code === "unavailable");
      const s3 = await createModalSandboxProvider({ syncWorkspace: false }).open({
        ...scopedEmpty,
        secrets: { MODAL_TOKEN_ID: "ak-1", MODAL_TOKEN_SECRET: "as-1" },
      });
      await s3.close();
      const s4 = await createOpenSandboxProvider({ syncWorkspace: false }).open({
        ...scopedEmpty,
        secrets: { OPEN_SANDBOX_API_KEY: "osb-key" },
      });
      await s4.close();
      const s5 = await createCloudflareSandboxProvider({ syncWorkspace: false, fetch: cfFetch }).open({
        ...scopedEmpty,
        secrets: {
          CLOUDFLARE_SANDBOX_URL: "https://host-ambient.workers.dev",
          CLOUDFLARE_SANDBOX_TOKEN: "host-cf-token",
        },
      });
      await s5.close();

      const s6 = await createSandboxPleaseSandboxProvider({
        syncWorkspace: false,
        provider: { only: ["e2b"], allow_fallbacks: false },
        size: "small",
        timeoutMs: 120_500,
      }).open({
        ...scopedEmpty,
        secrets: { SANDBOXPLEASE_API_KEY: "sp-tenant", SANDBOXPLEASE_BASE_URL: "https://sp.example" },
      });
      try {
        expect(JSON.parse(s6.id.replace(/^sandboxplease:/, ""))).toEqual({
          baseURL: "https://sp.example",
          provider: { only: ["e2b"], allow_fallbacks: false },
          size: "small",
          timeout: 121,
        });
      } finally {
        await s6.close();
      }

      // Standalone `provider.open()` without `ctx.secrets` still inherits ambient CLOUDFLARE_SANDBOX_URL/TOKEN.
      const standaloneCf = await createCloudflareSandboxProvider({ syncWorkspace: false, fetch: cfFetch }).open({
        instanceName: "standalone-cf",
        workdir: project,
        mode: "workspace",
        requiresShell: false,
      });
      try {
        expect(standaloneCf.id).toBe(`cloudflare:${fakeCf.target.id}`);
      } finally {
        await standaloneCf.close();
      }
    } finally {
      if (prevCfUrl === undefined) delete process.env.CLOUDFLARE_SANDBOX_URL;
      else process.env.CLOUDFLARE_SANDBOX_URL = prevCfUrl;
      if (prevCfToken === undefined) delete process.env.CLOUDFLARE_SANDBOX_TOKEN;
      else process.env.CLOUDFLARE_SANDBOX_TOKEN = prevCfToken;
    }
  });
});
