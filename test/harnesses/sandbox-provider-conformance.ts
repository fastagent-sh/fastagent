/**
 * Reusable L1 contract conformance suite for `SandboxProvider` implementations (local OS, remote doubles,
 * and built-in cloud microVM subpaths under `@fastagent-sh/fastagent/sandboxes/*` (`./e2b`, `./vercel`).
 * Verifies workspace confinement, `read-only` refusal, protected `.state`/`.fastagent` paths,
 * `extraReadableRoots` staging, streamed `exec`, timeout/abort cancellation, zero host secret leakage,
 * and closed-session safety.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { SandboxError, type SandboxProvider } from "@fastagent-sh/fastagent/harness";
import { besideAgent } from "../doubles/cli-run.ts";

export interface SandboxConformanceSubject {
  /** Create a fresh isolated `SandboxProvider` for one test case. */
  createProvider(): SandboxProvider;
  /** Whether the provider operates on a remote filesystem isolated from host `ctx.workdir`. */
  readonly remote?: boolean;
  /** Whether `mode: "read-only"` refuses `exec()` outright (true for remote microVMs without kernel RO bind mounts). */
  readonly readOnlyRefusesExec?: boolean;
  /** Optional assertion run after `session.close()` to verify backend cleanup (e.g. `kill()` / `stop()`). */
  readonly assertCleanedUp?: () => void;
}

const decoder = new TextDecoder("utf-8");

export function sandboxProviderConformance(label: string, makeSubject: () => SandboxConformanceSubject): void {
  describe(`SandboxProvider conformance: ${label}`, () => {
    const tempDirs: string[] = [];

    afterAll(() => {
      for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
    });

    const freshDir = (prefix: string): string => {
      const dir = mkdtempSync(join(tmpdir(), prefix));
      tempDirs.push(dir);
      return dir;
    };

    const expectSandboxError = async (
      promise: Promise<unknown>,
      codes: readonly string[],
      messagePattern?: RegExp,
    ): Promise<void> => {
      await expect(promise).rejects.toSatisfy((error: unknown) => {
        if (!(error instanceof SandboxError)) return false;
        if (!codes.includes(error.code)) return false;
        if (messagePattern !== undefined && !messagePattern.test(error.message)) return false;
        return true;
      });
    };

    it("enforces workspace file lifecycle, binary slicing, and path confinement", async () => {
      const subject = makeSubject();
      const workdir = freshDir("fa-sbx-conf-ws-");
      const outside = besideAgent(workdir, "outside.txt");
      tempDirs.push(join(outside, ".."));
      writeFileSync(outside, "HOST_OUTSIDE_SECRET");

      const provider = subject.createProvider();
      const session = await provider.open({
        instanceName: "conf-ws",
        workdir,
        mode: "workspace",
        protectedPaths: [join(workdir, ".state"), join(workdir, ".fastagent")],
        requiresShell: true,
      });

      try {
        // Basic write, stat, readBytes (full + slice), listDir, mkdir, rename, remove
        await session.writeBytes("nested/hello.txt", "0123456789");
        const st = await session.stat("nested/hello.txt");
        expect(st).toMatchObject({ name: "hello.txt", kind: "file", size: 10 });
        expect(await session.stat("nested/missing.txt")).toBeUndefined();

        expect(decoder.decode(await session.readBytes("nested/hello.txt"))).toBe("0123456789");
        expect(decoder.decode(await session.readBytes("nested/hello.txt", { offset: 2, length: 4 }))).toBe("2345");
        expect(decoder.decode(await session.readBytes("nested/hello.txt", { offset: 50, length: 4 }))).toBe("");

        await session.mkdir("nested/sub/deep", { recursive: true });
        const entries = await session.listDir("nested");
        expect(entries.map((entry) => ({ name: entry.name, kind: entry.kind }))).toEqual([
          { name: "hello.txt", kind: "file" },
          { name: "sub", kind: "directory" },
        ]);

        await expectSandboxError(session.readBytes("nested"), ["is_directory"]);

        await session.rename("nested/hello.txt", "moved/world.txt");
        expect(await session.stat("nested/hello.txt")).toBeUndefined();
        expect(decoder.decode(await session.readBytes("moved/world.txt"))).toBe("0123456789");

        await session.remove("moved/world.txt");
        expect(await session.stat("moved/world.txt")).toBeUndefined();
        await expectSandboxError(session.remove("moved/world.txt"), ["not_found"]);
        await session.remove("moved/world.txt", { force: true });
        await session.remove("nested", { recursive: true });
        expect(await session.stat("nested")).toBeUndefined();

        // Confinement refusals: traversal, outside absolute path, empty path, NUL byte
        await expectSandboxError(session.readBytes("../outside.txt"), ["permission_denied"], /escapes workspace/i);
        await expectSandboxError(session.readBytes(outside), ["permission_denied"], /escapes workspace/i);
        await expectSandboxError(
          session.writeBytes("../escape.txt", "bad"),
          ["permission_denied"],
          /escapes workspace/i,
        );
        await expectSandboxError(
          session.writeBytes("/etc/evil.txt", "bad"),
          ["permission_denied"],
          /escapes workspace/i,
        );
        await expectSandboxError(session.readBytes(""), ["invalid"]);
        await expectSandboxError(session.readBytes("bad\0name.txt"), ["invalid"]);
      } finally {
        await session.close();
      }
      subject.assertCleanedUp?.();
    });

    it("protects .state, .fastagent, and explicit protectedPaths in both workspace and off modes", async () => {
      for (const mode of ["workspace", "off"] as const) {
        const subject = makeSubject();
        const workdir = freshDir(`fa-sbx-conf-prot-${mode}-`);
        const provider = subject.createProvider();
        const session = await provider.open({
          instanceName: `conf-prot-${mode}`,
          workdir,
          mode,
          protectedPaths: [join(workdir, ".state"), join(workdir, ".fastagent"), join(workdir, ".custom-guard")],
          requiresShell: false,
        });

        try {
          for (const target of [".state/agent.sqlite", ".fastagent/config.json", ".custom-guard/token.txt"]) {
            await expectSandboxError(session.writeBytes(target, "tamper"), ["permission_denied"], /protected/i);
            await expectSandboxError(session.mkdir(target, { recursive: true }), ["permission_denied"], /protected/i);
            await expectSandboxError(session.remove(target, { force: true }), ["permission_denied"], /protected/i);
            expect(() => session.resolvePath(target, "write")).toThrow(/protected/i);
          }
          await session.writeBytes("normal.txt", "ok");
          await expectSandboxError(
            session.rename("normal.txt", ".state/hijack.txt"),
            ["permission_denied"],
            /protected/i,
          );
        } finally {
          await session.close();
        }
        subject.assertCleanedUp?.();
      }
    });

    it("enforces read-only mode across filesystem mutations and exec", async () => {
      const subject = makeSubject();
      const workdir = freshDir("fa-sbx-conf-ro-");
      writeFileSync(join(workdir, "readme.txt"), "read only content");

      const provider = subject.createProvider();
      const session = await provider.open({
        instanceName: "conf-ro",
        workdir,
        mode: "read-only",
        protectedPaths: [join(workdir, ".state"), join(workdir, ".fastagent")],
        requiresShell: true,
      });

      try {
        expect(decoder.decode(await session.readBytes("readme.txt"))).toBe("read only content");
        expect(await session.stat("readme.txt")).toMatchObject({ name: "readme.txt", kind: "file" });

        await expectSandboxError(session.writeBytes("new.txt", "nope"), ["permission_denied"], /read-only/i);
        await expectSandboxError(session.mkdir("new-dir"), ["permission_denied"], /read-only/i);
        await expectSandboxError(session.remove("readme.txt"), ["permission_denied"], /read-only/i);
        await expectSandboxError(session.rename("readme.txt", "renamed.txt"), ["permission_denied"], /read-only/i);
        expect(() => session.resolvePath("new.txt", "write")).toThrow(/read-only/i);

        if (subject.readOnlyRefusesExec) {
          await expectSandboxError(session.exec({ command: "echo hi" }), ["permission_denied"], /read-only/i);
        } else {
          const writeAttempt = await session.exec({ command: 'printf "no" > blocked.txt' });
          expect(writeAttempt.exitCode).not.toBe(0);
          expect(await session.stat("blocked.txt")).toBeUndefined();
        }
      } finally {
        await session.close();
      }
      subject.assertCleanedUp?.();
    });

    it("stages extraReadableRoots read-only without leaking symlinks or allowing writes/traversal", async () => {
      const subject = makeSubject();
      const workdir = freshDir("fa-sbx-conf-extra-ws-");
      const skillsRoot = freshDir("fa-sbx-conf-extra-skills-");
      const secretBeside = besideAgent(skillsRoot, "outside-secret.txt");
      tempDirs.push(join(secretBeside, ".."));
      writeFileSync(secretBeside, "NEVER_STAGE_THIS");

      mkdirSync(join(skillsRoot, "triage"), { recursive: true });
      writeFileSync(join(skillsRoot, "triage", "SKILL.md"), "# Triage skill\nCheck logs.\n");
      symlinkSync(secretBeside, join(skillsRoot, "triage", "leak.txt"));

      const provider = subject.createProvider();
      const session = await provider.open({
        instanceName: "conf-extra",
        workdir,
        mode: "workspace",
        protectedPaths: [join(workdir, ".state"), join(workdir, ".fastagent")],
        extraReadableRoots: [skillsRoot],
        requiresShell: false,
      });

      try {
        const skillFile = join(skillsRoot, "triage", "SKILL.md");
        expect(decoder.decode(await session.readBytes(skillFile))).toContain("Check logs.");
        expect(await session.stat(skillFile)).toMatchObject({ name: "SKILL.md", kind: "file" });

        const listed = await session.listDir(join(skillsRoot, "triage"));
        expect(listed.map((e) => e.name)).toContain("SKILL.md");

        // Writing or removing inside extraReadableRoots is always denied
        await expectSandboxError(session.writeBytes(skillFile, "tamper"), ["permission_denied"]);
        await expectSandboxError(session.remove(skillFile, { force: true }), ["permission_denied"]);

        // Traversal out of extraReadableRoots is denied
        await expectSandboxError(session.readBytes(`${skillsRoot}/../outside-secret.txt`), ["permission_denied"]);
        await expectSandboxError(session.readBytes(secretBeside), ["permission_denied"]);

        // Symlink escaping the host extra root must never expose the outside file
        if (subject.remote) {
          expect(await session.stat(join(skillsRoot, "triage", "leak.txt"))).toBeUndefined();
        } else {
          await expectSandboxError(session.readBytes(join(skillsRoot, "triage", "leak.txt")), ["permission_denied"]);
        }
      } finally {
        await session.close();
      }
      subject.assertCleanedUp?.();
    });

    it("streams exec stdout/stderr, supports shell + argv commands, preserves non-zero exit codes, and confines cwd", async () => {
      const subject = makeSubject();
      const workdir = freshDir("fa-sbx-conf-exec-");
      const provider = subject.createProvider();
      const session = await provider.open({
        instanceName: "conf-exec",
        workdir,
        mode: "workspace",
        protectedPaths: [join(workdir, ".state"), join(workdir, ".fastagent")],
        requiresShell: true,
      });

      try {
        const chunks: Array<{ stream: "stdout" | "stderr"; text: string }> = [];
        const okRes = await session.exec({
          command: 'printf "out-1" && cat missing-for-stderr.txt',
          onOutput: (chunk) => chunks.push(chunk),
        });
        expect(okRes.exitCode).not.toBe(0);
        expect(
          chunks
            .filter((c) => c.stream === "stdout")
            .map((c) => c.text)
            .join(""),
        ).toContain("out-1");
        expect(
          chunks
            .filter((c) => c.stream === "stderr")
            .map((c) => c.text)
            .join("").length,
        ).toBeGreaterThan(0);

        const argvChunks: string[] = [];
        const argvRes = await session.exec({
          command: ["printf", "%s", "hello 'quoted' world"],
          onOutput: (chunk) => {
            if (chunk.stream === "stdout") argvChunks.push(chunk.text);
          },
        });
        expect(argvRes.exitCode).toBe(0);
        expect(argvChunks.join("")).toBe("hello 'quoted' world");

        const nonZero = await session.exec({ command: "exit 7" });
        expect(nonZero.exitCode).toBe(7);

        await expectSandboxError(
          session.exec({ command: "pwd", cwd: "../" }),
          ["permission_denied"],
          /escapes workspace/i,
        );
      } finally {
        await session.close();
      }
      subject.assertCleanedUp?.();
    });

    it("honors timeoutMs and AbortSignal cancellation during exec", async () => {
      const subject = makeSubject();
      const workdir = freshDir("fa-sbx-conf-cancel-");
      const provider = subject.createProvider();
      const session = await provider.open({
        instanceName: "conf-cancel",
        workdir,
        mode: "workspace",
        protectedPaths: [join(workdir, ".state"), join(workdir, ".fastagent")],
        requiresShell: true,
      });

      try {
        // Pre-aborted signal fails immediately
        const preAborted = new AbortController();
        preAborted.abort();
        await expectSandboxError(session.exec({ command: "echo never", signal: preAborted.signal }), ["aborted"]);

        // Active abort cancels in-flight command
        const activeAbort = new AbortController();
        const abortTimer = setTimeout(() => activeAbort.abort(), 30);
        try {
          await expectSandboxError(session.exec({ command: "sleep 5", signal: activeAbort.signal }), ["aborted"]);
        } finally {
          clearTimeout(abortTimer);
        }

        // Timeout cancels in-flight command with SandboxError("timeout")
        await expectSandboxError(session.exec({ command: "sleep 5", timeoutMs: 30 }), ["timeout"]);
      } finally {
        await session.close();
      }
      subject.assertCleanedUp?.();
    });

    it("never leaks host process secrets into exec env or staged workspace files", async () => {
      const subject = makeSubject();
      const workdir = freshDir("fa-sbx-conf-secrets-");
      mkdirSync(join(workdir, ".state"), { recursive: true });
      mkdirSync(join(workdir, ".fastagent"), { recursive: true });
      writeFileSync(join(workdir, ".env"), "HOST_DISK_SECRET=do-not-upload");
      writeFileSync(join(workdir, ".env.local"), "HOST_LOCAL_SECRET=do-not-upload");
      writeFileSync(join(workdir, ".env.example"), "# safe template\n");
      writeFileSync(join(workdir, ".state", "agent.sqlite"), "LOCAL_STATE_BYTES");
      writeFileSync(join(workdir, ".fastagent", "meta.json"), "{}");
      writeFileSync(join(workdir, "safe.txt"), "safe");

      const sentinelKey = "FASTAGENT_CONFORMANCE_HOST_SECRET";
      const prevSentinel = process.env[sentinelKey];
      process.env[sentinelKey] = "HOST_ENV_SECRET_VALUE";

      const provider = subject.createProvider();
      const session = await provider.open({
        instanceName: "conf-secrets",
        workdir,
        mode: "workspace",
        protectedPaths: [join(workdir, ".state"), join(workdir, ".fastagent")],
        requiresShell: true,
      });

      try {
        const out: string[] = [];
        const res = await session.exec({
          command: "env",
          env: { EXPLICIT_PUBLIC: "allowed-value" },
          onOutput: (chunk) => {
            if (chunk.stream === "stdout") out.push(chunk.text);
          },
        });
        expect(res.exitCode).toBe(0);
        const envOutput = out.join("");
        expect(envOutput).toContain("EXPLICIT_PUBLIC=allowed-value");
        expect(envOutput).not.toContain("HOST_ENV_SECRET_VALUE");
        expect(envOutput).not.toContain(sentinelKey);

        if (subject.remote) {
          expect(await session.stat("safe.txt")).toMatchObject({ name: "safe.txt", kind: "file" });
          expect(await session.stat(".env.example")).toMatchObject({ name: ".env.example", kind: "file" });
          expect(await session.stat(".env")).toBeUndefined();
          expect(await session.stat(".env.local")).toBeUndefined();
          expect(await session.stat(".state/agent.sqlite")).toBeUndefined();
          expect(await session.stat(".fastagent/meta.json")).toBeUndefined();
        }
      } finally {
        if (prevSentinel === undefined) delete process.env[sentinelKey];
        else process.env[sentinelKey] = prevSentinel;
        await session.close();
      }
      subject.assertCleanedUp?.();
    });

    it("refuses operations after close() and makes close() idempotent", async () => {
      const subject = makeSubject();
      const workdir = freshDir("fa-sbx-conf-close-");
      const provider = subject.createProvider();
      const session = await provider.open({
        instanceName: "conf-close",
        workdir,
        mode: "workspace",
        protectedPaths: [join(workdir, ".state"), join(workdir, ".fastagent")],
        requiresShell: true,
      });

      await session.close();
      await session.close();

      await expectSandboxError(session.stat("any.txt"), ["unavailable", "aborted"]);
      await expectSandboxError(session.readBytes("any.txt"), ["unavailable", "aborted"]);
      await expectSandboxError(session.writeBytes("any.txt", "x"), ["unavailable", "aborted"]);
      await expectSandboxError(session.exec({ command: "echo hi" }), ["unavailable", "aborted"]);
      subject.assertCleanedUp?.();
    });
  });
}
