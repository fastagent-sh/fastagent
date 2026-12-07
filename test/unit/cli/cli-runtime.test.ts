import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { reachOwner } from "../../../packages/fastagent/src/cli/owner.ts";
import { resolveStateRoot } from "../../../packages/fastagent/src/paths.ts";
import { detectRuntime, unsupportedRuntime } from "../../../packages/fastagent/src/runtime.ts";
import { agentWorkspace, fauxAgent as agent, runInProcess, whileServed } from "../../doubles/cli-run.ts";
import { openSource } from "../../harnesses/open-source.ts";
import { servedPostgres } from "../../doubles/postgres-double.ts";

vi.mock(
  "../../../packages/fastagent/src/harnesses/pi-durable/storage.ts",
  () => import("../../doubles/storage-no-wait.ts"),
);

/** The session id an invoke printed on stderr; a run that printed none says how it ended. */
function sessionOf(run: { code: number | null; stdout: string; stderr: string }): string {
  const id = /\[fastagent\] session (\S+) \(continue it with (?:--(?:url|remote) \S+ )?--session \1\)/.exec(
    run.stderr,
  )?.[1];
  if (id === undefined) {
    throw new Error(
      `no session id: exit ${run.code}, stdout ${JSON.stringify(run.stdout)}, stderr ${JSON.stringify(run.stderr)}`,
    );
  }
  return id;
}

describe("the runtime the CLI runs on", () => {
  it("accepts Node >= 22.22.0 and Bun >= 1.4.4, and refuses older versions of either", () => {
    expect(unsupportedRuntime({ node: "22.22.0" })).toBeUndefined();
    expect(unsupportedRuntime({ node: "24.15.0" })).toBeUndefined();
    expect(unsupportedRuntime({ node: "26.0.0" })).toBeUndefined();
    expect(unsupportedRuntime({ node: "22.18.0" })).toBe("fastagent needs Node 22.22.0 or later; this is 22.18.0");
    expect(unsupportedRuntime({ node: "24.15.0", bun: "1.4.4" })).toBeUndefined();
    expect(unsupportedRuntime({ node: "24.15.0", bun: "1.5.0" })).toBeUndefined();
    expect(unsupportedRuntime({ node: "24.15.0", bun: "1.4.0" })).toBe(
      "fastagent needs Bun 1.4.4 or later; this is 1.4.0",
    );
    expect(unsupportedRuntime({ node: "24.15.0", bun: "1.3.13" })).toBe(
      "fastagent needs Bun 1.4.4 or later; this is 1.3.13",
    );
  });

  it("detects Node/Bun runtimes and npm/pnpm/yarn/bun package managers from lockfiles, packageManager, and userAgent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fa-detect-runtime-"));
    try {
      expect(detectRuntime(dir, {})).toEqual({ runtime: "node", packageManager: "npm", hasLockfile: false });
      expect(detectRuntime(dir, {}, "pnpm/10.5.0 npm/? node/v24.0.0")).toEqual({
        runtime: "node",
        packageManager: "pnpm",
        hasLockfile: false,
      });
      expect(detectRuntime(dir, {}, "yarn/4.5.0 npm/? node/v24.0.0")).toEqual({
        runtime: "node",
        packageManager: "yarn",
        yarnBerry: true,
        hasLockfile: false,
      });
      expect(detectRuntime(dir, {}, "yarn/1.22.22 npm/? node/v24.0.0")).toEqual({
        runtime: "node",
        packageManager: "yarn",
        yarnBerry: false,
        hasLockfile: false,
      });
      await writeFile(join(dir, "package-lock.json"), "{}\n");
      expect(detectRuntime(dir, {})).toEqual({ runtime: "node", packageManager: "npm", hasLockfile: true });
      await writeFile(join(dir, "yarn.lock"), "# yarn lockfile\n");
      expect(detectRuntime(dir, {})).toEqual({
        runtime: "node",
        packageManager: "yarn",
        yarnBerry: false,
        hasLockfile: true,
      });
      await writeFile(join(dir, ".yarnrc.yml"), "nodeLinker: node-modules\n");
      expect(detectRuntime(dir, {})).toEqual({
        runtime: "node",
        packageManager: "yarn",
        yarnBerry: true,
        hasLockfile: true,
      });
      expect(detectRuntime(dir, { packageManager: "yarn@1.22.22" })).toEqual({
        runtime: "node",
        packageManager: "yarn",
        yarnBerry: false,
        hasLockfile: true,
      });
      await writeFile(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      expect(detectRuntime(dir, {})).toEqual({ runtime: "node", packageManager: "pnpm", hasLockfile: true });
      expect(detectRuntime(dir, { packageManager: "bun@1.4.4+sha256.deadbeef" })).toEqual({
        runtime: "bun",
        packageManager: "bun",
        bunVersion: "1.4.4",
        hasLockfile: false,
      });
      await writeFile(join(dir, "bun.lock"), "{}\n");
      expect(detectRuntime(dir, {})).toEqual({ runtime: "bun", packageManager: "bun", hasLockfile: true });
      expect(detectRuntime(dir, { packageManager: "bun@1.4.4" })).toEqual({
        runtime: "bun",
        packageManager: "bun",
        bunVersion: "1.4.4",
        hasLockfile: true,
      });
      expect(detectRuntime(dir, { packageManager: "bun@^1.4.4" })).toEqual({
        runtime: "bun",
        packageManager: "bun",
        hasLockfile: true,
      });
      expect(detectRuntime(dir, { packageManager: "bun@1.4.4\nRUN evil" })).toEqual({
        runtime: "bun",
        packageManager: "bun",
        hasLockfile: true,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cli: invoke", () => {
  it("goes through the serve that owns the instance, and --session continues a session an earlier run printed", async () => {
    const dir = await agent("fa-invoke-session-");
    await whileServed(dir, async () => {
      const first = await runInProcess(["-C", dir, "invoke", "hello"]);
      expect([first.code, first.stdout.trim()], first.stderr).toEqual([0, "seen 1"]);
      expect(first.stderr).toContain("through its serve at http://127.0.0.1:");
      const sessionId = sessionOf(first);
      const second = await runInProcess(["-C", dir, "invoke", "--session", sessionId, "again"]);
      expect([second.code, second.stdout.trim(), sessionOf(second)], second.stderr).toEqual([0, "seen 2", sessionId]);
    });
  });

  it("goes through a running serve before asking for a model of its own: the serve answers with its own", async () => {
    const dir = await agent("fa-invoke-owner-model-");
    const config = join(dir, "fastagent.config.ts");
    await writeFile(config, (await readFile(config, "utf8")).replace('model: "gw/m1", ', ""));
    const env = { ...process.env };
    delete env.FASTAGENT_MODEL;
    await whileServed(
      dir,
      async () => {
        const sent = await runInProcess(["-C", dir, "invoke", "hello", "--no-input"], undefined, env);
        expect([sent.code, sent.stdout.trim()], sent.stderr).toEqual([0, "seen 1"]);
      },
      { model: "gw/m1" },
    );
  });

  it("opens the instance itself when the owner it finds answers with another key: a stale claim, another serve", async () => {
    const dir = await agent("fa-invoke-stale-owner-");
    const other = await agent("fa-invoke-other-serve-");
    await whileServed(other, async (url) => {
      await mkdir(resolveStateRoot(dir), { recursive: true });
      await writeFile(join(resolveStateRoot(dir), "owner.json"), JSON.stringify({ url, key: "a killed owner's key" }));
      const sent = await runInProcess(["-C", dir, "invoke", "hello"]);
      expect([sent.code, sent.stdout.trim()], sent.stderr).toEqual([0, "seen 1"]);
      expect(sent.stderr).not.toContain("through its serve");
    });
  });

  it("warns on unexpected owner probe timeout while remaining silent on dead ECONNREFUSED ports", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fa-owner-probe-"));
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    const hanging = createServer(() => {});
    try {
      await new Promise<void>((resolve) => hanging.listen(0, "127.0.0.1", resolve));
      const { port } = hanging.address() as AddressInfo;
      const hangUrl = `http://127.0.0.1:${port}`;
      await writeFile(join(dir, "owner.json"), JSON.stringify({ url: hangUrl, key: "k" }));
      expect(await reachOwner(dir, { timeoutMs: 25 })).toBeUndefined();
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`could not reach local owner at ${hangUrl}`));

      stderr.mockClear();
      await new Promise<void>((resolve) => hanging.close(() => resolve()));
      expect(await reachOwner(dir, { timeoutMs: 25 })).toBeUndefined();
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
      if (hanging.listening) await new Promise<void>((resolve) => hanging.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("without --session, each run starts a session of its own", async () => {
    const dir = await agent("fa-invoke-fresh-");
    await whileServed(dir, async () => {
      const first = await runInProcess(["-C", dir, "invoke", "hello"]);
      const fresh = await runInProcess(["-C", dir, "invoke", "hello"]);
      expect([first.code, fresh.code], `${first.stderr}\n${fresh.stderr}`).toEqual([0, 0]);
      expect([first.stdout.trim(), fresh.stdout.trim()]).toEqual(["seen 1", "seen 1"]);
      expect(sessionOf(fresh)).not.toBe(sessionOf(first));
    });
  });

  it("with --json in a TTY and no configured model, exits 2 without opening the interactive picker", async () => {
    const dir = await agentWorkspace("fa-invoke-json-tty-");
    const env = { ...process.env };
    delete env.FASTAGENT_MODEL;
    const refused = await runInProcess(["-C", dir, "invoke", "hello", "--json"], undefined, env, { tty: true });
    expect([refused.code, refused.stdout]).toEqual([2, ""]);
    expect(refused.stderr).toMatch(/missing model/);
    expect(refused.stderr).not.toContain("Choose a model");

    const configured = await agent("fa-invoke-json-tty-ok-");
    const ok = await runInProcess(["-C", configured, "invoke", "hello", "--json"], undefined, env, { tty: true });
    expect(ok.code, ok.stderr).toBe(0);
    const events = ok.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string });
    expect(events.map((e) => e.type)).toContain("message");
    expect(events.at(-1)?.type).toBe("done");
  });
});

describe("cli: an instance in PostgreSQL", () => {
  it("is not opened without the name it is given: exit 2, naming what to set", async () => {
    const dir = await agent("fa-invoke-postgres-unnamed-");
    const env: NodeJS.ProcessEnv = { ...process.env, FASTAGENT_DATABASE_URL: "postgres://agent@127.0.0.1:1/agents" };
    delete env.FASTAGENT_NAME;
    const run = await runInProcess(["-C", dir, "invoke", "hello"], undefined, env);
    expect([run.code, run.stdout]).toEqual([2, ""]);
    expect(run.stderr).toContain(
      "FASTAGENT_DATABASE_URL keeps the sessions in a database that instances share by name: name this one with --name <name> or FASTAGENT_NAME",
    );
  });

  it("keeps its sessions in the database FASTAGENT_DATABASE_URL names, by its name, whatever its state root", async () => {
    const postgres = await servedPostgres();
    try {
      const dir = await agent("fa-invoke-postgres-");
      const inRoot = (root: string) => ({
        ...process.env,
        FASTAGENT_DATABASE_URL: postgres.url,
        FASTAGENT_NAME: "support",
        FASTAGENT_ROOT: root,
      });
      const [rootA, rootB] = [
        mkdtempSync(join(tmpdir(), "fa-postgres-root-a-")),
        mkdtempSync(join(tmpdir(), "fa-postgres-root-b-")),
      ];
      const first = await runInProcess(["-C", dir, "invoke", "hello"], undefined, inRoot(rootA));
      expect([first.code, first.stdout.trim()], first.stderr).toEqual([0, "seen 1"]);
      // A new machine's empty state root: the session is in the database.
      const next = await runInProcess(
        ["-C", dir, "invoke", "--session", sessionOf(first), "again"],
        undefined,
        inRoot(rootB),
      );
      expect([next.code, next.stdout.trim()], next.stderr).toEqual([0, "seen 2"]);
      expect(existsSync(join(rootA, ".state", "agent.sqlite"))).toBe(false);
      const info = JSON.parse((await runInProcess(["-C", dir, "info", "--json"], undefined, inRoot(rootB))).stdout) as {
        storage: string;
      };
      expect(info.storage).toBe(`PostgreSQL ${new URL(postgres.url).host}/postgres, instance "support"`);
    } finally {
      await postgres.close();
    }
  });
});

async function withServedAgent(
  during: (dir: string, url: string, opened: Awaited<ReturnType<typeof openSource>>) => Promise<void>,
): Promise<void> {
  const dir = await agent("fa-invoke-url-");
  const opened = await openSource(dir);
  try {
    const service = await opened.serve({ apiKeys: ["the-key", "the-next-key"] });
    const url = `http://127.0.0.1:${await service.listen(0, "127.0.0.1")}`;
    await during(dir, url, opened);
  } finally {
    await opened.close();
  }
}

describe("cli: invoke --url", () => {
  it("runs with and without --model while loading no local harness", async () => {
    await withServedAgent(async (dir, url) => {
      const blocker = join(dir, "refuse-harness.mjs");
      await writeFile(
        blocker,
        `import { registerHooks } from "node:module";
registerHooks({
  load(url, context, nextLoad) {
    if (url.includes("/harnesses/") || url.includes("/node_modules/@earendil-works/")) {
      throw new Error("Remote invoke loaded a local harness: " + url);
    }
    return nextLoad(url, context);
  },
});\n`,
      );
      const env = {
        ...process.env,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(blocker).href}`,
      };
      const plain = await runInProcess(
        ["-C", dir, "invoke", "--url", url, "--key", "the-key", "hello"],
        undefined,
        env,
      );
      expect([plain.code, plain.stdout.trim()], plain.stderr).toEqual([0, "seen 1"]);
      const selected = await runInProcess(
        ["-C", dir, "invoke", "--url", url, "--key", "the-key", "--model", "gw/m2", "hello"],
        undefined,
        env,
      );
      expect([selected.code, selected.stdout.trim()], selected.stderr).toEqual([0, "seen 1 by m2"]);
    });
  });

  it("refuses a key the served instance does not hold, and honors FASTAGENT_API_KEY and --env-file outside any agent directory", async () => {
    await withServedAgent(async (dir, url) => {
      const refused = await runInProcess(["-C", dir, "invoke", "--url", url, "--key", "not-a-key", "hello"]);
      expect([refused.code, refused.stderr]).toEqual([1, expect.stringContaining("unauthorized: ")]);

      const outside = mkdtempSync(join(tmpdir(), "fa-outside-url-"));
      const fromEnv = await runInProcess(["-C", outside, "invoke", "--url", url, "hello"], undefined, {
        ...process.env,
        FASTAGENT_API_KEY: "the-key",
      });
      expect([fromEnv.code, fromEnv.stdout.trim()], fromEnv.stderr).toEqual([0, "seen 1"]);

      const envFile = join(outside, "prod.env");
      await writeFile(envFile, "FASTAGENT_API_KEY=the-next-key\n");
      const envWithoutKey = { ...process.env };
      delete envWithoutKey.FASTAGENT_API_KEY;
      const fromFile = await runInProcess(
        ["-C", outside, "invoke", "--url", url, "--env-file", envFile, "hello"],
        undefined,
        envWithoutKey,
      );
      expect([fromFile.code, fromFile.stdout.trim()], fromFile.stderr).toEqual([0, "seen 1"]);

      // Shared remotes.json resolution via --remote <name>.
      const remotesPath = join(outside, "remotes.json");
      await writeFile(
        remotesPath,
        JSON.stringify({
          default: "prod",
          remotes: {
            prod: { url, apiKey: "$PROD_AGENT_KEY" },
          },
        }),
      );
      const remoteEnv = { ...envWithoutKey, FASTAGENT_REMOTES_PATH: remotesPath, PROD_AGENT_KEY: "the-key" };
      const byRemote = await runInProcess(["-C", outside, "invoke", "--remote", "prod", "hello"], undefined, remoteEnv);
      expect([byRemote.code, byRemote.stdout.trim()], byRemote.stderr).toEqual([0, "seen 1"]);

      const both = await runInProcess(
        ["-C", outside, "invoke", "--url", url, "--remote", "prod", "hello"],
        undefined,
        remoteEnv,
      );
      expect([both.code, both.stderr]).toEqual([2, expect.stringContaining("either --url or --remote")]);

      const unknown = await runInProcess(
        ["-C", outside, "invoke", "--remote", "missing", "hello"],
        undefined,
        remoteEnv,
      );
      expect([unknown.code, unknown.stderr]).toEqual([2, expect.stringContaining("unknown remote")]);

      // --conversation reuses one session across single-call HTTP invokes.
      const conv1 = await runInProcess([
        "-C",
        outside,
        "invoke",
        "--url",
        url,
        "--key",
        "the-key",
        "--conversation",
        "daily-digest",
        "first",
      ]);
      expect([conv1.code, conv1.stdout.trim()], conv1.stderr).toEqual([0, "seen 1"]);
      const conv2 = await runInProcess([
        "-C",
        outside,
        "invoke",
        "--url",
        url,
        "--key",
        "the-key",
        "--conversation",
        "daily-digest",
        "second",
      ]);
      expect([conv2.code, conv2.stdout.trim()], conv2.stderr).toEqual([0, "seen 2"]);
      expect(sessionOf(conv2)).toBe(sessionOf(conv1));

      const conflict = await runInProcess([
        "-C",
        outside,
        "invoke",
        "--url",
        url,
        "--key",
        "the-key",
        "--session",
        sessionOf(conv1),
        "--conversation",
        "daily-digest",
        "bad",
      ]);
      expect([conflict.code, conflict.stderr]).toEqual([
        2,
        expect.stringContaining("either --session or --conversation"),
      ]);
    });
  });

  it("works from a host directory, agent root, or agent subdirectory and includes the remote target in the follow-up hint without printing the key", async () => {
    await withServedAgent(async (dir, url) => {
      const outside = mkdtempSync(join(tmpdir(), "fa-remote-host-"));
      const subdir = join(dir, "skills");
      await mkdir(subdir, { recursive: true });
      const envFile = join(outside, "remote.env");
      await writeFile(envFile, "FASTAGENT_API_KEY=the-next-key\n");

      const envWithKey = { ...process.env, FASTAGENT_API_KEY: "the-key" };
      const envWithoutKey = { ...process.env };
      delete envWithoutKey.FASTAGENT_API_KEY;

      for (const cwd of [outside, dir, subdir]) {
        const viaEnv = await runInProcess(["invoke", "--url", url, "hello"], cwd, envWithKey);
        expect([viaEnv.code, viaEnv.stdout.trim()], `${cwd}: ${viaEnv.stderr}`).toEqual([0, "seen 1"]);

        const viaFlag = await runInProcess(["invoke", "--url", url, "--key", "the-key", "hello"], cwd, envWithoutKey);
        expect([viaFlag.code, viaFlag.stdout.trim()], `${cwd}: ${viaFlag.stderr}`).toEqual([0, "seen 1"]);

        const viaFile = await runInProcess(
          ["invoke", "--url", url, "--env-file", envFile, "hello"],
          cwd,
          envWithoutKey,
        );
        expect([viaFile.code, viaFile.stdout.trim()], `${cwd}: ${viaFile.stderr}`).toEqual([0, "seen 1"]);
      }

      const override = await runInProcess(["invoke", "--url", url, "--key", "the-key", "hello"], subdir, {
        ...envWithoutKey,
        FASTAGENT_API_KEY: "wrong-env-key",
      });
      expect([override.code, override.stdout.trim()], override.stderr).toEqual([0, "seen 1"]);

      const missingKey = await runInProcess(["invoke", "--url", url, "hello"], outside, envWithoutKey);
      expect([missingKey.code, missingKey.stdout]).toEqual([2, ""]);
      expect(missingKey.stderr).toContain("no key to call");

      // Follow-up hint includes --url and --session, never prints the key, and continues the same remote session.
      const first = await runInProcess(["invoke", "--url", url, "--key", "the-key", "hello"], subdir, envWithoutKey);
      expect(first.code, first.stderr).toBe(0);
      const sid = sessionOf(first);
      expect(first.stderr).toContain(`(continue it with --url ${url} --session ${sid})`);
      expect(first.stderr).not.toContain("--key");
      expect(first.stderr).not.toContain("the-key");

      const followUp = await runInProcess(["invoke", "--url", url, "--session", sid, "again"], outside, envWithKey);
      expect([followUp.code, followUp.stdout.trim()], followUp.stderr).toEqual([0, "seen 2"]);
      expect(followUp.stderr).toContain(`(continue it with --url ${url} --session ${sid})`);

      // Named --remote works from an agent subdirectory and hints --remote <name> --session <id> without printing the key.
      const remotesPath = join(outside, "remotes.json");
      await writeFile(remotesPath, JSON.stringify({ remotes: { prod: { url, apiKey: "$PROD_AGENT_KEY" } } }));
      const remoteEnv = { ...envWithoutKey, FASTAGENT_REMOTES_PATH: remotesPath, PROD_AGENT_KEY: "the-key" };
      const viaRemote = await runInProcess(["invoke", "--remote", "prod", "hello"], subdir, remoteEnv);
      expect([viaRemote.code, viaRemote.stdout.trim()], viaRemote.stderr).toEqual([0, "seen 1"]);
      const remoteSid = sessionOf(viaRemote);
      expect(viaRemote.stderr).toContain(`(continue it with --remote prod --session ${remoteSid})`);
      expect(viaRemote.stderr).not.toContain("the-key");
    });
  });

  it("invoke --conversation persists its session mapping locally across cold runs", async () => {
    const dir = await agent("fa-cli-conv-local-");
    const first = await runInProcess(["-C", dir, "invoke", "--conversation", "ops-check", "hello"]);
    expect([first.code, first.stdout.trim()], first.stderr).toEqual([0, "seen 1"]);
    const second = await runInProcess(["-C", dir, "invoke", "--conversation", "ops-check", "again"]);
    expect([second.code, second.stdout.trim()], second.stderr).toEqual([0, "seen 2"]);
    expect(sessionOf(second)).toBe(sessionOf(first));
  });
});

describe("cli: remote", () => {
  it("adds, lists (redacting literal keys), sets default, invokes via --remote, and removes saved remotes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fa-cli-remote-"));
    const remotesPath = join(dir, "remotes.json");
    const env = { ...process.env, FASTAGENT_REMOTES_PATH: remotesPath };

    const empty = await runInProcess(["remote", "list", "--json"], dir, env);
    expect(empty.code, empty.stderr).toBe(0);
    expect(JSON.parse(empty.stdout)).toEqual({ path: remotesPath, remotes: {} });

    const added1 = await runInProcess(
      ["remote", "add", "prod", "https://prod.example.com", "--key", "$raw-secret-123"],
      dir,
      env,
    );
    expect(added1.code, added1.stderr).toBe(0);

    const added2 = await runInProcess(
      ["remote", "add", "staging", "https://staging.example.com", "--key", "$STAGING_KEY", "--default"],
      dir,
      env,
    );
    expect(added2.code, added2.stderr).toBe(0);

    const listedJson = await runInProcess(["remote", "list", "--json"], dir, env);
    expect(listedJson.code, listedJson.stderr).toBe(0);
    expect(listedJson.stdout).not.toContain("$raw-secret-123");
    expect(JSON.parse(listedJson.stdout)).toEqual({
      path: remotesPath,
      default: "staging",
      remotes: {
        prod: { type: "http", url: "https://prod.example.com", apiKey: "***" },
        staging: { type: "http", url: "https://staging.example.com", apiKey: "$STAGING_KEY" },
      },
    });

    const listedText = await runInProcess(["remote", "list"], dir, env);
    expect(listedText.code, listedText.stderr).toBe(0);
    expect(listedText.stdout).not.toContain("$raw-secret-123");
    expect(listedText.stdout).toContain("* staging");

    const setDef = await runInProcess(["remote", "default", "prod"], dir, env);
    expect(setDef.code, setDef.stderr).toBe(0);
    expect(JSON.parse((await runInProcess(["remote", "list", "--json"], dir, env)).stdout).default).toBe("prod");

    const badDef = await runInProcess(["remote", "default", "missing"], dir, env);
    expect([badDef.code, badDef.stderr]).toEqual([2, expect.stringContaining('Unknown remote "missing"')]);

    const removed = await runInProcess(["remote", "remove", "staging"], dir, env);
    expect(removed.code, removed.stderr).toBe(0);
    expect(
      Object.keys(JSON.parse((await runInProcess(["remote", "list", "--json"], dir, env)).stdout).remotes),
    ).toEqual(["prod"]);

    const badRemove = await runInProcess(["remote", "remove", "staging"], dir, env);
    expect([badRemove.code, badRemove.stderr]).toEqual([2, expect.stringContaining('unknown remote "staging"')]);
  });
});

describe("cli: dev", () => {
  it("refuses with exit 2 when no model resolves and --no-input is set", async () => {
    const dir = await agentWorkspace("fa-cli-dev-");
    const env = { ...process.env };
    delete env.FASTAGENT_MODEL;
    const refused = await runInProcess(["-C", dir, "dev", "--no-input"], undefined, env);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toMatch(/missing model/);
  });

  it("advertises mounted protocol projection paths on ServedAgent", async () => {
    const dir = await agent("fa-cli-proto-banner-");
    const { loadSourceDefinition } = await import("../../../packages/fastagent/src/harnesses/assembly.ts");
    const { openAgent } = await import("@fastagent-sh/fastagent");
    const def = await loadSourceDefinition(dir);
    const local = await openAgent(def, { root: dir });
    try {
      const service = (await local.serve({
        apiKeys: ["banner-key"],
        protocols: { uiStream: true, agUi: true, a2a: true },
      })) as { protocolPaths?: readonly string[] };
      expect(service.protocolPaths).toEqual(["/v1/ui-stream", "/v1/ag-ui", "/v1/a2a", "/.well-known/agent-card.json"]);
    } finally {
      await local.close();
    }
  });
});

describe("cli: invoke --last, unified --sandbox <spec>, and interrupt <list|approve|deny|submit>", () => {
  it("invoke --last continues the most recent session and refuses conflicts or empty storage", async () => {
    const dir = await agent("fa-invoke-last-");
    await whileServed(dir, async () => {
      const empty = await runInProcess(["-C", dir, "invoke", "--last", "first"]);
      expect(empty.code).toBe(2);
      expect(empty.stderr).toMatch(/no previous session found/);

      const first = await runInProcess(["-C", dir, "invoke", "first"]);
      expect([first.code, first.stdout.trim()], first.stderr).toEqual([0, "seen 1"]);
      const sid = sessionOf(first);

      const second = await runInProcess(["-C", dir, "invoke", "--last", "second"]);
      expect([second.code, second.stdout.trim()], second.stderr).toEqual([0, "seen 2"]);
      expect(sessionOf(second)).toBe(sid);

      const conflict = await runInProcess(["-C", dir, "invoke", "--last", "--session", sid, "bad"]);
      expect(conflict.code).toBe(2);
      expect(conflict.stderr).toMatch(/--last cannot be combined/);
    });
  });

  it("resolves unified --sandbox <spec> in info --json and fails visibly on invalid/missing cloud providers", async () => {
    const dir = await agent("fa-sandbox-spec-cli-");
    const inspected = await runInProcess(["-C", dir, "info", "--sandbox", "e2b", "--json"]);
    expect(inspected.code, inspected.stderr).toBe(0);
    const data = JSON.parse(inspected.stdout) as { sandbox: string | null; sandboxProvider: string | null };
    expect(data.sandbox).toBe("workspace");
    expect(data.sandboxProvider).toBe("e2b");

    const roCloud = await runInProcess(["-C", dir, "info", "--sandbox", "vercel:read-only", "--json"]);
    expect(roCloud.code, roCloud.stderr).toBe(0);
    expect(JSON.parse(roCloud.stdout)).toMatchObject({ sandbox: "read-only", sandboxProvider: "vercel" });

    const invalidName = await runInProcess(["-C", dir, "info", "--sandbox", "Bad_Name", "--json"]);
    expect(invalidName.code).toBe(2);
    expect(invalidName.stderr).toMatch(/invalid sandbox provider/);

    const invalidCombo = await runInProcess(["-C", dir, "info", "--sandbox", "e2b:off", "--json"]);
    expect(invalidCombo.code).toBe(2);
    expect(invalidCombo.stderr).toMatch(/mode after ":" must be "workspace" or "read-only"/);

    const unknownSubpath = await runInProcess(["-C", dir, "invoke", "--sandbox", "unknown-sbx", "hi"]);
    expect(unknownSubpath.code).toBe(1);
    expect(unknownSubpath.stderr).toMatch(/unknown sandbox provider "unknown-sbx"/);

    // Known providers resolve @fastagent-sh/fastagent/sandboxes/* and surface optional vendor peer hints.
    const resolvedE2b = await runInProcess(["-C", dir, "invoke", "--sandbox", "e2b", "hi"]);
    expect(resolvedE2b.code).toBe(1);
    expect(resolvedE2b.stderr).toMatch(/npm install e2b/);

    const resolvedModal = await runInProcess(["-C", dir, "invoke", "--sandbox", "modal", "hi"]);
    expect(resolvedModal.code).toBe(1);
    expect(resolvedModal.stderr).toMatch(/npm install modal/);

    const resolvedOpenSandbox = await runInProcess(["-C", dir, "invoke", "--sandbox", "opensandbox", "hi"]);
    expect(resolvedOpenSandbox.code).toBe(1);
    expect(resolvedOpenSandbox.stderr).toMatch(/npm install @alibaba-group\/opensandbox/);

    const resolvedSandboxPlease = await runInProcess(["-C", dir, "invoke", "--sandbox", "sandboxplease", "hi"]);
    expect(resolvedSandboxPlease.code).toBe(1);
    expect(resolvedSandboxPlease.stderr).toMatch(/npm install sandboxplease/);

    const resolvedCloudflare = await runInProcess(["-C", dir, "invoke", "--sandbox", "cloudflare", "hi"]);
    expect(resolvedCloudflare.code).toBe(1);
    expect(resolvedCloudflare.stderr).toMatch(/CLOUDFLARE_SANDBOX_URL/);

    // Object/provider sandbox in fastagent.config.ts surfaces its name in `info --json` and text output,
    // and `--sandbox off` cleanly overrides it.
    const objDir = mkdtempSync(join(tmpdir(), "fa-sandbox-obj-info-"));
    try {
      await writeFile(join(objDir, "package.json"), JSON.stringify({ name: "obj-sbx-agent", type: "module" }));
      await writeFile(
        join(objDir, "fastagent.config.ts"),
        `import { defineAgent } from "@fastagent-sh/fastagent";
export default defineAgent({
  sandbox: {
    provider: { name: "custom-vm", open: async () => { throw new Error("unused"); } },
    mode: "read-only",
  },
});
`,
      );
      const objInfo = await runInProcess(["-C", objDir, "info", "--json"]);
      expect(objInfo.code, objInfo.stderr).toBe(0);
      expect(JSON.parse(objInfo.stdout)).toMatchObject({ sandbox: "read-only", sandboxProvider: "custom-vm" });
      const objText = await runInProcess(["-C", objDir, "info"]);
      expect(objText.code, objText.stderr).toBe(0);
      expect(objText.stdout).toContain("sandbox: read-only via custom-vm");

      const overriddenOff = await runInProcess(["-C", objDir, "info", "--sandbox", "off", "--json"]);
      expect(overriddenOff.code, overriddenOff.stderr).toBe(0);
      expect(JSON.parse(overriddenOff.stdout)).toMatchObject({ sandbox: "off", sandboxProvider: null });
    } finally {
      rmSync(objDir, { recursive: true, force: true });
    }
  });

  it("closes the HITL loop via interrupt list, approve, deny, and submit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fa-cli-hitl-"));
    await mkdir(join(dir, "src", "tools"), { recursive: true });
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "hitl-cli-agent", type: "module" }));
    await writeFile(
      join(dir, "src", "tools", "deploy_release.ts"),
      `import { defineTool } from "@fastagent-sh/fastagent";
export default defineTool({
  name: "deploy_release",
  description: "Deploy release",
  requiresApproval: true,
  parameters: { type: "object", properties: { tag: { type: "string" } }, required: ["tag"] } as const,
  execute: async ({ tag }) => "deployed:" + tag,
});
`,
    );
    await writeFile(
      join(dir, "src", "tools", "ask_env.ts"),
      `import { defineTool } from "@fastagent-sh/fastagent";
export default defineTool({
  name: "ask_env",
  description: "Ask target env",
  parameters: { type: "object", properties: {} } as const,
  execute: async (_args, api) => {
    const res = await api.requestInput({
      prompt: "Target environment?",
      schema: { type: "object", properties: { env: { type: "string" } }, required: ["env"] },
    });
    return "target:" + String(res.env);
  },
});
`,
    );
    await writeFile(
      join(dir, "fastagent.config.ts"),
      `import { createFauxCore, createProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { defineAgent } from "@fastagent-sh/fastagent";
const core = createFauxCore({ provider: "hitl", api: "hitl", models: [{ id: "m1" }] });
const stream = (...args) => {
  const last = args[1].messages.at(-1);
  const raw = typeof last?.content === "string"
    ? last.content
    : Array.isArray(last?.content)
      ? last.content.map((p) => (p && typeof p === "object" && "text" in p ? p.text : "")).join("")
      : "";
  if (raw.includes("deployed:")) {
    const match = /deployed:[^s"\\n]+/.exec(raw);
    core.appendResponses([fauxAssistantMessage("DONE:" + (match ? match[0] : raw))]);
  } else if (raw.includes("target:")) {
    const match = /target:[^s"\\n]+/.exec(raw);
    core.appendResponses([fauxAssistantMessage("DONE:" + (match ? match[0] : raw))]);
  } else if (raw.includes("freeze window") || /denied/i.test(raw)) {
    core.appendResponses([fauxAssistantMessage("DENIED:" + raw)]);
  } else if (raw.includes("ask")) {
    core.appendResponses([fauxAssistantMessage([fauxToolCall("ask_env", {})], { stopReason: "toolUse" })]);
  } else {
    core.appendResponses([fauxAssistantMessage([fauxToolCall("deploy_release", { tag: "v2" })], { stopReason: "toolUse" })]);
  }
  return core.streamSimple(...args);
};
export default defineAgent({
  model: "hitl/m1",
  codingTools: false,
  providers: [
    createProvider({
      id: "hitl",
      auth: { apiKey: { name: "HITL", resolve: async () => ({ auth: {} }) } },
      models: core.models,
      api: { stream, streamSimple: stream },
    }),
  ],
});
`,
    );

    // 1. Empty list before any session exists
    const emptyList = await runInProcess(["-C", dir, "interrupt", "list", "--json"]);
    expect(emptyList.code, emptyList.stderr).toBe(0);
    expect(JSON.parse(emptyList.stdout)).toEqual({ data: [] });

    // 2. Approval interrupt: invoke exits 2 with actionable `fastagent interrupt approve` hint, then list + approve completes
    const pausedApprove = await runInProcess(["-C", dir, "invoke", "deploy"]);
    expect(pausedApprove.code).toBe(2);
    expect(pausedApprove.stderr).toMatch(/fastagent interrupt approve .+ --session /);
    const sid1 = sessionOf(pausedApprove);

    const listed1 = await runInProcess(["-C", dir, "interrupt", "list", "--session", sid1, "--json"]);
    expect(listed1.code, listed1.stderr).toBe(0);
    const pending1 = (JSON.parse(listed1.stdout) as { data: Array<{ id: string; kind: string; toolName: string }> })
      .data;
    expect(pending1).toHaveLength(1);
    expect(pending1[0]).toMatchObject({ kind: "approval", toolName: "deploy_release" });

    const approved = await runInProcess(["-C", dir, "interrupt", "approve", pending1[0]!.id, "--session", sid1]);
    expect([approved.code, approved.stdout.trim()], approved.stderr).toEqual([0, "DONE:deployed:v2"]);

    // 3. Deny interrupt
    const pausedDeny = await runInProcess(["-C", dir, "invoke", "deploy again"]);
    expect(pausedDeny.code).toBe(2);
    const sid2 = sessionOf(pausedDeny);
    const pending2 = (
      JSON.parse((await runInProcess(["-C", dir, "interrupt", "list", "--session", sid2, "--json"])).stdout) as {
        data: Array<{ id: string }>;
      }
    ).data;
    const denied = await runInProcess([
      "-C",
      dir,
      "interrupt",
      "deny",
      pending2[0]!.id,
      "--session",
      sid2,
      "--reason",
      "freeze window",
    ]);
    expect(denied.code, denied.stderr).toBe(0);
    expect(denied.stdout).toContain("DENIED:");
    expect(denied.stdout).toContain("freeze window");

    // 4. Structured input interrupt: invoke exits 2 with submit hint -> interrupt submit --data completes
    const pausedInput = await runInProcess(["-C", dir, "invoke", "ask env"]);
    expect(pausedInput.code).toBe(2);
    expect(pausedInput.stderr).toMatch(/fastagent interrupt submit .+ --session .+ --data/);
    const sid3 = sessionOf(pausedInput);
    const pending3 = (
      JSON.parse((await runInProcess(["-C", dir, "interrupt", "list", "--session", sid3, "--json"])).stdout) as {
        data: Array<{ id: string; kind: string }>;
      }
    ).data;
    expect(pending3[0]?.kind).toBe("input");

    const badJson = await runInProcess([
      "-C",
      dir,
      "interrupt",
      "submit",
      pending3[0]!.id,
      "--session",
      sid3,
      "--data",
      "[]",
    ]);
    expect(badJson.code).toBe(2);
    expect(badJson.stderr).toMatch(/must be a JSON object/);

    const submitted = await runInProcess([
      "-C",
      dir,
      "interrupt",
      "submit",
      pending3[0]!.id,
      "--session",
      sid3,
      "--data",
      '{"env":"staging"}',
      "--json",
    ]);
    expect(submitted.code, submitted.stderr).toBe(0);
    const resolvedMsg = JSON.parse(submitted.stdout) as { status: string; answer?: { text: string } };
    expect(resolvedMsg.status).toBe("completed");
    expect(resolvedMsg.answer?.text).toContain("target:staging");

    // 5. Remote / served invoke (`--url`) ALSO stops immediately on HITL interrupt (exit 2) without hanging,
    //    both in human mode (with `--url` in `next:`) and `--json` mode (`unfinished`).
    const { openSource } = await import("../../harnesses/open-source.ts");
    const opened = await openSource(dir);
    const service = await opened.serve({ apiKeys: ["hitl-remote-key"] });
    const port = await service.listen(0, "127.0.0.1");
    const url = `http://127.0.0.1:${port}`;
    try {
      const remotePaused = await runInProcess([
        "-C",
        dir,
        "invoke",
        "deploy via remote",
        "--url",
        url,
        "--key",
        "hitl-remote-key",
      ]);
      expect(remotePaused.code).toBe(2);
      expect(remotePaused.stderr).toContain("--url");
      expect(remotePaused.stderr).toMatch(/fastagent interrupt approve .+ --session .+ --url /);

      const remotePausedJson = await runInProcess([
        "-C",
        dir,
        "invoke",
        "deploy via remote json",
        "--url",
        url,
        "--key",
        "hitl-remote-key",
        "--json",
      ]);
      expect(remotePausedJson.code).toBe(2);
      const lastLine = JSON.parse(remotePausedJson.stdout.trim().split("\n").at(-1) ?? "{}") as {
        type: string;
        reason?: string;
      };
      expect(lastLine).toEqual({ type: "unfinished", reason: "awaiting_approval" });
    } finally {
      await service.close();
      await opened.close();
    }
  });

  it("formats SandboxError startup failures as a clean single-line error without leaking Effect/Node stack traces", async () => {
    const dir = await agentWorkspace("fa-cli-sandbox-err-");
    const res = await runInProcess(["-C", dir, "invoke", "hi", "--model", "openai/gpt-5.5", "--sandbox", "cloudflare"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("Error: Cloudflare SandboxProvider requires CLOUDFLARE_SANDBOX_URL");
    expect(res.stderr).not.toContain("FiberImpl");
    expect(res.stderr).not.toContain("at Object.open");
    expect(res.stderr.trim().split("\n")).toHaveLength(1);
  });

  it("exits 1 when interrupt resolution returns a canceled message", async () => {
    const server = createServer((req, res) => {
      if (req.method === "POST" && req.url?.startsWith("/v1/sessions/sess_cancel/interrupts/int_1/resolve")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "msg_1", sessionId: "sess_cancel", status: "canceled" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const res = await runInProcess([
        "interrupt",
        "approve",
        "int_1",
        "--session",
        "sess_cancel",
        "--url",
        `http://127.0.0.1:${port}`,
        "--key",
        "test-key",
      ]);
      expect(res.code).toBe(1);
      expect(res.stdout.trim()).toBe("msg_1  canceled");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
