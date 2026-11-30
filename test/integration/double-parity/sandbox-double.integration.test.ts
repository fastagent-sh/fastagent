/**
 * Parity integration test holding `test/doubles/sandbox-double.ts` (`createSandboxDouble()`)
 * against the real `localSandboxProvider` (`sandbox-exec` on macOS, `bwrap` / `landlock-run` on Linux).
 * Always verifies identical filesystem confinement on every host, and verifies kernel shell confinement
 * on hosts with a supported OS sandbox (or fail-closed `unavailable` refusal on restricted Linux hosts).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { SandboxError, localSandboxProvider, type SandboxProvider } from "@fastagent-sh/fastagent/harness";
import { besideAgent } from "../../doubles/cli-run.ts";
import { createSandboxDouble } from "../../doubles/sandbox-double.ts";

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

let cachedShellSupport: Promise<boolean> | undefined;
function hostSupportsLocalOsShellSandbox(): Promise<boolean> {
  cachedShellSupport ??= (async () => {
    const dir = freshDir("fa-sbx-probe-");
    try {
      const s = await localSandboxProvider.open({
        instanceName: "probe",
        workdir: dir,
        mode: "read-only",
        requiresShell: true,
      });
      await s.close();
      return true;
    } catch {
      return false;
    }
  })();
  return cachedShellSupport;
}

const SUBJECTS: ReadonlyArray<{
  readonly label: string;
  readonly provider: SandboxProvider;
  readonly isReal: boolean;
}> = [
  { label: "sandbox-double", provider: createSandboxDouble(), isReal: false },
  { label: "real localSandboxProvider", provider: localSandboxProvider, isReal: true },
];

describe.each(SUBJECTS)("SandboxProvider double parity: $label", ({ provider, isReal }) => {
  it("enforces workspace confinement, extraReadableRoots, protectedPaths, and shell confinement identically", async () => {
    const workdir = freshDir("fa-sbx-parity-ws-");
    const stateDir = join(workdir, ".state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "agent.sqlite"), "protected-db");

    const externalSkills = freshDir("fa-sbx-parity-skills-");
    mkdirSync(join(externalSkills, "triage"), { recursive: true });
    writeFileSync(join(externalSkills, "triage", "SKILL.md"), "Runbook body\n");

    const outsideSecret = besideAgent(workdir, "secret.txt");
    tempDirs.push(join(outsideSecret, ".."));
    writeFileSync(outsideSecret, "top-secret");
    symlinkSync(outsideSecret, join(workdir, "escape-link.txt"));

    const outsideWriteTarget = besideAgent(workdir, "escaped-write.txt");
    const canRunShellSandbox = !isReal || (await hostSupportsLocalOsShellSandbox());

    if (isReal && !canRunShellSandbox) {
      await expect(
        provider.open({
          instanceName: "parity-ws-fail-closed",
          workdir,
          mode: "workspace",
          requiresShell: true,
        }),
      ).rejects.toMatchObject({ code: "unavailable" });
    }

    const session = await provider.open({
      instanceName: "parity-ws",
      workdir,
      mode: "workspace",
      protectedPaths: [stateDir, join(workdir, ".fastagent")],
      extraReadableRoots: [externalSkills],
      requiresShell: canRunShellSandbox,
    });

    try {
      await session.writeBytes("notes/hello.txt", "alpha\nbeta\ngamma\n");
      const fullText = new TextDecoder().decode(await session.readBytes("notes/hello.txt"));
      expect(fullText).toBe("alpha\nbeta\ngamma\n");

      const sliceText = new TextDecoder().decode(await session.readBytes("notes/hello.txt", { offset: 6, length: 4 }));
      expect(sliceText).toBe("beta");

      const st = await session.stat("notes/hello.txt");
      expect(st).toMatchObject({ name: "hello.txt", kind: "file", size: 17 });

      const skillBytes = await session.readBytes(join(externalSkills, "triage", "SKILL.md"));
      expect(new TextDecoder().decode(skillBytes)).toBe("Runbook body\n");

      await expect(session.writeBytes(join(externalSkills, "triage", "SKILL.md"), "tamper")).rejects.toMatchObject({
        code: "permission_denied",
      });
      await expect(session.writeBytes(".state/agent.sqlite", "corrupt")).rejects.toMatchObject({
        code: "permission_denied",
      });
      await expect(session.writeBytes("../outside.txt", "escape")).rejects.toMatchObject({
        code: "permission_denied",
      });
      await expect(session.readBytes("escape-link.txt")).rejects.toMatchObject({
        code: "permission_denied",
      });

      await session.rename("notes/hello.txt", "notes/renamed.txt");
      const entries = await session.listDir("notes");
      expect(entries.map((e) => e.name)).toEqual(["renamed.txt"]);
      await session.remove("notes/renamed.txt");
      expect(await session.stat("notes/renamed.txt")).toBeUndefined();

      if (canRunShellSandbox) {
        let shellOut = "";
        const okExec = await session.exec({
          command: `printf "%s" "$DECLARED_TOKEN" > "${join(workdir, "from-bash.txt")}" && cat "${join(workdir, "from-bash.txt")}"`,
          env: { PATH: "/usr/local/bin:/usr/bin:/bin", DECLARED_TOKEN: "tok-42" },
          onOutput: ({ stream, text }) => {
            if (stream === "stdout") shellOut += text;
          },
        });
        expect(okExec.exitCode).toBe(0);
        expect(shellOut).toBe("tok-42");
        expect(readFileSync(join(workdir, "from-bash.txt"), "utf8")).toBe("tok-42");

        const deniedExec = await session.exec({
          command: `printf "bad" > "${outsideWriteTarget}"`,
          env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
        });
        expect(deniedExec.exitCode).not.toBe(0);
        expect(existsSync(outsideWriteTarget)).toBe(false);
      }
    } finally {
      await session.close();
    }
  });

  it("enforces read-only mode, command timeouts, and AbortSignal cancellation identically", async () => {
    const workdir = freshDir("fa-sbx-parity-ro-");
    writeFileSync(join(workdir, "existing.txt"), "immutable");
    const canRunShellSandbox = !isReal || (await hostSupportsLocalOsShellSandbox());

    const session = await provider.open({
      instanceName: "parity-ro",
      workdir,
      mode: "read-only",
      requiresShell: canRunShellSandbox,
    });

    try {
      expect(new TextDecoder().decode(await session.readBytes("existing.txt"))).toBe("immutable");

      await expect(session.writeBytes("new.txt", "denied")).rejects.toMatchObject({
        code: "permission_denied",
        message: expect.stringContaining("read-only"),
      });

      if (canRunShellSandbox) {
        const roReadExec = await session.exec({
          command: `cat "${join(workdir, "existing.txt")}"`,
          env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
        });
        expect(roReadExec.exitCode).toBe(0);

        const roWriteExec = await session.exec({
          command: `printf "mutated" > "${join(workdir, "blocked.txt")}"`,
          env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
        });
        expect(roWriteExec.exitCode).not.toBe(0);
        expect(existsSync(join(workdir, "blocked.txt"))).toBe(false);

        await expect(
          session.exec({
            command: "sleep 5",
            env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
            timeoutMs: 120,
          }),
        ).rejects.toSatisfy((err: unknown) => err instanceof SandboxError && err.code === "timeout");

        const controller = new AbortController();
        const abortTimer = setTimeout(() => controller.abort(), 80);
        try {
          await expect(
            session.exec({
              command: "sleep 5",
              env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
              signal: controller.signal,
            }),
          ).rejects.toSatisfy((err: unknown) => err instanceof SandboxError && err.code === "aborted");
        } finally {
          clearTimeout(abortTimer);
        }
      }
    } finally {
      await session.close();
    }
  });
});
