import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The workspace's package lines. Every package declares its own independent dependency tree, reaches another package
 * only by name when declared in its own `package.json`, and never leaks cloud-vendor or harness SDKs into core.
 */
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const PACKAGES = ["client", "fastagent", "create-fastagent", "harness-dsh"] as const;
const srcOf = (name: string) => resolve(repo, "packages", name, "src");
const manifestOf = (name: string) =>
  JSON.parse(readFileSync(resolve(repo, "packages", name, "package.json"), "utf8")) as {
    name: string;
    version: string;
    exports: Record<string, unknown>;
    dependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  };

const specifiers = [
  /^\s*(?:import|export)\s+(?:type\s+)?(?:\{[^}]*\}|\*(?:\s+as\s+\w+)?|\w+(?:\s*,\s*\{[^}]*\})?)\s*from\s*["']([^"']+)["']/gm,
  /^\s*import\s*["']([^"']+)["']/gm,
  /\bimport\(\s*["']([^"']+)["']\s*\)/g,
];
const packageOf = (spec: string) =>
  spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : (spec.split("/")[0] ?? spec);

function importsOf(path: string): { relatives: string[]; bare: string[] } {
  const text = readFileSync(path, "utf8");
  const relatives: string[] = [];
  const bare: string[] = [];
  for (const [, spec] of specifiers.flatMap((re) => [...text.matchAll(re)])) {
    if (!spec) continue;
    if (spec.startsWith(".")) relatives.push(resolve(dirname(path), spec));
    else bare.push(spec);
  }
  return { relatives, bare };
}
const filesUnder = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".ts") && !name.startsWith("scaffold/templates/"))
    .map((name) => resolve(dir, name));

function staticPackageGraph(entry: string, builtins = false): Set<string> {
  const visited = new Set<string>();
  const packages = new Set<string>();
  const fromRe = /^\s*(?:import|export)\s+(?!type\b)[^;]*?\bfrom\s*["']([^"']+)["']/gm;
  const bareRe = /^\s*import\s+["']([^"']+)["']/gm;
  const visit = (file: string): void => {
    if (visited.has(file)) return;
    visited.add(file);
    const text = readFileSync(file, "utf8");
    for (const re of [fromRe, bareRe]) {
      for (const [, spec] of text.matchAll(re)) {
        if (!spec) continue;
        if (spec.startsWith(".")) visit(resolve(dirname(file), spec));
        else if (builtins === spec.startsWith("node:")) packages.add(spec);
      }
    }
  };
  visit(entry);
  return packages;
}

describe("package lines", () => {
  it("a relative import stays inside its own package's src/", () => {
    const offenders = PACKAGES.flatMap((name) =>
      filesUnder(srcOf(name)).flatMap((file) =>
        importsOf(file)
          .relatives.filter((target) => !target.startsWith(`${srcOf(name)}/`))
          .map((target) => `${relative(repo, file)} → ${relative(repo, target)}`),
      ),
    );
    expect(offenders).toEqual([]);
  });

  it("a package imports only what its package.json depends on, and Node's own modules", () => {
    const offenders = PACKAGES.flatMap((name) => {
      const manifest = manifestOf(name);
      const declared = new Set([
        manifest.name,
        ...Object.keys(manifest.dependencies ?? {}),
        ...Object.keys(manifest.peerDependencies ?? {}),
      ]);
      return filesUnder(srcOf(name)).flatMap((file) =>
        importsOf(file)
          .bare.filter((spec) => !spec.startsWith("node:") && !declared.has(packageOf(spec)))
          .map((spec) => `${relative(repo, file)} → ${spec}`),
      );
    });
    expect(offenders).toEqual([]);
  });

  it("no package imports retired @earendil-works/pi-schema", () => {
    const offenders = PACKAGES.flatMap((pkg) =>
      filesUnder(srcOf(pkg)).flatMap((file) =>
        importsOf(file)
          .bare.filter((spec) => spec.startsWith("@earendil-works/pi-schema"))
          .map((spec) => `${relative(repo, file)} → ${spec}`),
      ),
    );
    expect(offenders).toEqual([]);
  });

  it("@fastagent-sh/client/agentcore reaches no Node API, no server package, and never statically imports @aws-sdk/*", () => {
    const entry = resolve(srcOf("client"), "agentcore.ts");
    const packages = [...staticPackageGraph(entry)].map(packageOf);
    expect(packages.filter((p) => p !== "effect")).toEqual([]);
    expect([...staticPackageGraph(entry, true)]).toEqual([]);
    const manifest = JSON.parse(readFileSync(resolve(repo, "packages/client/package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      peerDependenciesMeta?: Record<string, { optional?: boolean }>;
    };
    expect(Object.keys(manifest.dependencies ?? {})).toEqual(["effect"]);
    expect(manifest.peerDependencies?.["@aws-sdk/client-bedrock-agentcore"]).toBeDefined();
    expect(manifest.peerDependenciesMeta?.["@aws-sdk/client-bedrock-agentcore"]?.optional).toBe(true);
  });

  it("@fastagent-sh/fastagent/agentcore carries zero AWS SDK/CDK deps and is not imported by core", () => {
    const acEntry = resolve(srcOf("fastagent"), "agentcore.ts");
    const acDir = resolve(srcOf("fastagent"), "agentcore");
    const acFiles = [acEntry, ...filesUnder(acDir)];
    const awsOffenders = acFiles.flatMap((file) =>
      importsOf(file)
        .bare.filter((spec) => spec.startsWith("@aws-sdk/") || spec === "aws-cdk-lib" || spec === "constructs")
        .map((spec) => `${relative(repo, file)} → ${spec}`),
    );
    expect(awsOffenders).toEqual([]);
    const coreOffenders = filesUnder(srcOf("fastagent"))
      .filter((file) => file !== acEntry && !file.startsWith(`${acDir}/`))
      .flatMap((file) =>
        importsOf(file)
          .relatives.filter((target) => target === acEntry || target.startsWith(`${acDir}/`))
          .map((target) => `${relative(repo, file)} → ${relative(repo, target)}`),
      );
    expect(coreOffenders).toEqual([]);
  });

  it("core modules across client, fastagent, and harness-dsh never import cloud-vendor or commercial sandbox SDKs", () => {
    const isForbiddenCloudSpec = (spec: string): boolean =>
      spec.startsWith("@aws-sdk/") ||
      spec === "e2b" ||
      spec.startsWith("e2b/") ||
      spec.startsWith("@e2b/") ||
      spec === "@vercel/sandbox" ||
      spec.startsWith("@vercel/sandbox/") ||
      spec.startsWith("@daytona/") ||
      spec === "modal" ||
      spec.startsWith("modal/") ||
      spec === "@alibaba-group/opensandbox" ||
      spec.startsWith("@alibaba-group/opensandbox/") ||
      spec === "@cloudflare/sandbox" ||
      spec.startsWith("@cloudflare/sandbox/");

    // Client core (excluding src/agentcore/ lazy adapter)
    const clientAcDir = resolve(srcOf("client"), "agentcore");
    const clientCoreOffenders = filesUnder(srcOf("client"))
      .filter((file) => !file.startsWith(`${clientAcDir}/`))
      .flatMap((file) =>
        importsOf(file)
          .bare.filter(isForbiddenCloudSpec)
          .map((spec) => `${relative(repo, file)} → ${spec}`),
      );
    expect(clientCoreOffenders).toEqual([]);

    // Fastagent core (excluding src/sandboxes/ lazy adapters) never statically or dynamically imports cloud SDKs or src/sandboxes/*
    const sandboxesDir = resolve(srcOf("fastagent"), "sandboxes");
    const fastagentCoreOffenders = filesUnder(srcOf("fastagent"))
      .filter((file) => !file.startsWith(`${sandboxesDir}/`))
      .flatMap((file) => [
        ...importsOf(file)
          .bare.filter(isForbiddenCloudSpec)
          .map((spec) => `${relative(repo, file)} → ${spec}`),
        ...importsOf(file)
          .relatives.filter((target) => target.startsWith(`${sandboxesDir}/`))
          .map((target) => `${relative(repo, file)} → ${relative(repo, target)}`),
      ]);
    expect(fastagentCoreOffenders).toEqual([]);

    // Runtime dependencies of core packages never include cloud/sandbox vendor SDKs (optional peers only)
    for (const pkg of ["client", "fastagent", "harness-dsh"] as const) {
      const manifest = manifestOf(pkg);
      expect(Object.keys(manifest.dependencies ?? {}).filter(isForbiddenCloudSpec)).toEqual([]);
    }

    // harness-dsh declares neither runtime nor peer cloud/sandbox vendor SDKs
    const dshManifest = manifestOf("harness-dsh");
    expect(Object.keys(dshManifest.peerDependencies ?? {}).filter(isForbiddenCloudSpec)).toEqual([]);
    const dshOffenders = filesUnder(srcOf("harness-dsh")).flatMap((file) =>
      importsOf(file)
        .bare.filter(isForbiddenCloudSpec)
        .map((spec) => `${relative(repo, file)} → ${spec}`),
    );
    expect(dshOffenders).toEqual([]);
  });

  it("@fastagent-sh/fastagent cloud sandbox subpaths keep optional vendor peerDependencies and isolated static graphs", () => {
    const manifest = JSON.parse(readFileSync(resolve(repo, "packages/fastagent/package.json"), "utf8")) as {
      peerDependencies?: Record<string, string>;
      peerDependenciesMeta?: Record<string, { optional?: boolean }>;
      exports: Record<string, unknown>;
    };
    const expectedPeers = ["@alibaba-group/opensandbox", "@cloudflare/sandbox", "@vercel/sandbox", "e2b", "modal"];
    expect(Object.keys(manifest.peerDependencies ?? {}).toSorted()).toEqual(expectedPeers);
    for (const peer of expectedPeers) {
      expect(manifest.peerDependenciesMeta?.[peer]?.optional).toBe(true);
    }
    const adapters = ["e2b", "vercel", "modal", "opensandbox", "cloudflare"] as const;
    for (const name of adapters) {
      expect(manifest.exports[`./sandboxes/${name}`]).toBeDefined();
    }

    // Subpaths never statically import vendor SDKs or sibling adapters.
    const vendorSet = new Set(expectedPeers);
    for (const name of adapters) {
      const entry = resolve(srcOf("fastagent"), "sandboxes", `${name}.ts`);
      const reached = [...staticPackageGraph(entry)].map(packageOf);
      expect(reached.filter((pkg) => vendorSet.has(pkg))).toEqual([]);
      const text = readFileSync(entry, "utf8");
      for (const other of adapters) {
        if (other !== name) {
          expect(text).not.toMatch(new RegExp(`\\./${other}\\.ts`));
        }
      }
    }
  });

  it("@fastagent-sh/client root, ./auth, and protocol projection entries reach no Node API and no package but effect, and keep AuthApi off root", () => {
    for (const file of ["index.ts", "auth.ts", "ui-stream.ts", "ag-ui.ts", "a2a.ts"] as const) {
      const entry = resolve(srcOf("client"), file);
      const reached = [...staticPackageGraph(entry), ...staticPackageGraph(entry, true)];
      expect(
        reached.filter((spec) => packageOf(spec) !== "effect"),
        file,
      ).toEqual([]);
    }
    const rootText = readFileSync(resolve(srcOf("client"), "index.ts"), "utf8");
    expect(rootText).not.toMatch(/\bconnectAuth\b|\bAuthApi\b|\bconnectAgentCore\b/);
  });

  it("@fastagent-sh/harness-dsh stays decoupled from pi-durable, and @fastagent-sh/fastagent never imports @deepseek-ai/*", () => {
    const dshImports = filesUnder(srcOf("harness-dsh")).flatMap((file) =>
      importsOf(file)
        .bare.filter((spec) => spec.startsWith("@earendil-works/pi-durable"))
        .map((spec) => `${relative(repo, file)} → ${spec}`),
    );
    expect(dshImports).toEqual([]);

    const fastagentDsh = filesUnder(srcOf("fastagent")).flatMap((file) =>
      importsOf(file)
        .bare.filter((spec) => spec.startsWith("@deepseek-ai/") || spec.startsWith("@fastagent-sh/harness-dsh"))
        .map((spec) => `${relative(repo, file)} → ${spec}`),
    );
    expect(fastagentDsh).toEqual([]);
  });

  it("node:sqlite is never statically value-imported in any package (lazy-loaded only when SQLite storage opens)", () => {
    const offenders = PACKAGES.flatMap((pkg) =>
      filesUnder(srcOf(pkg))
        .filter((file) => staticPackageGraph(file, true).has("node:sqlite"))
        .map((file) => relative(repo, file)),
    );
    expect(offenders).toEqual([]);
  });

  it("all four packages stay version-locked and match inter-package version ranges", () => {
    const manifests = PACKAGES.map((name) => ({ name, manifest: manifestOf(name) }));
    const versions = new Set(manifests.map(({ manifest }) => manifest.version));
    expect([...versions]).toHaveLength(1);
    const [expectedVersion] = versions;
    const internalNames = new Set(manifests.map(({ manifest }) => manifest.name));
    const mismatches = manifests.flatMap(({ name, manifest }) =>
      [...Object.entries(manifest.dependencies ?? {}), ...Object.entries(manifest.peerDependencies ?? {})]
        .filter(([dep, range]) => {
          if (!internalNames.has(dep)) return false;
          if (name === "create-fastagent") return range !== expectedVersion;
          return range !== expectedVersion && range !== `^${expectedVersion}`;
        })
        .map(([dep, range]) => `packages/${name}/package.json: ${dep}@${range} (expected ${expectedVersion})`),
    );
    expect(mismatches).toEqual([]);
  });

  it("no package or test deep-imports effect/internal/*", () => {
    const offenders = PACKAGES.flatMap((pkg) =>
      filesUnder(srcOf(pkg)).flatMap((file) =>
        importsOf(file)
          .bare.filter((spec) => spec.startsWith("effect/internal"))
          .map((spec) => `${relative(repo, file)} → ${spec}`),
      ),
    );
    expect(offenders).toEqual([]);
  });
});

describe("harness neutrality: core entries stay free of static harness imports", () => {
  const neutral = ["http/serve.ts", "http/server.ts", "cli/invoke-stream.ts"];
  it("HTTP and stream modules pull no @earendil-works/* package", () => {
    const offenders = neutral.flatMap((entry) =>
      [...staticPackageGraph(resolve(srcOf("fastagent"), entry))]
        .filter((spec) => spec.startsWith("@earendil-works/"))
        .map((spec) => `${entry} → ${spec}`),
    );
    expect(offenders).toEqual([]);
  });

  it("@fastagent-sh/fastagent root and ./harness entries never statically import pi-durable, chord, or @deepseek-ai/*", () => {
    for (const file of ["index.ts", "harness.ts"] as const) {
      const entry = resolve(srcOf("fastagent"), file);
      const reached = [...staticPackageGraph(entry)];
      expect(
        reached.filter(
          (spec) =>
            spec.startsWith("@earendil-works/pi-durable") ||
            spec.startsWith("@earendil-works/chord") ||
            spec.startsWith("@deepseek-ai/"),
        ),
        file,
      ).toEqual([]);
    }
  });

  it("@fastagent-sh/fastagent root entry lazily loads heavy/optional subsystems (HTTP server, protocols, built-in model catalog, MCP, pg, OTLP, codemode, yaml, proper-lockfile)", () => {
    const entry = resolve(srcOf("fastagent"), "index.ts");
    const reachedSpecs = [...staticPackageGraph(entry)];
    const reachedPkgs = reachedSpecs.map(packageOf);
    const forbiddenPackages = new Set([
      "@modelcontextprotocol/client",
      "pg",
      "pg-connection-string",
      "@earendil-works/pi-telemetry",
      "@earendil-works/pi-codemode",
      "@earendil-works/pi-ai",
      "yaml",
      "proper-lockfile",
    ]);
    const forbiddenSubpaths = new Set([
      "effect/http",
      "effect/http-api",
      "effect/Stream",
      "@fastagent-sh/client/http/contract",
      "@fastagent-sh/client/a2a",
      "@fastagent-sh/client/ag-ui",
      "@fastagent-sh/client/ui-stream",
    ]);
    expect(reachedPkgs.filter((pkg) => forbiddenPackages.has(pkg))).toEqual([]);
    expect(reachedSpecs.filter((spec) => forbiddenSubpaths.has(spec))).toEqual([]);
  });

  it("harnesses/pi-durable/open.ts lazily loads @earendil-works/pi-durable/tools only when coding tools are enabled", () => {
    const entry = resolve(srcOf("fastagent"), "harnesses/pi-durable/open.ts");
    expect([...staticPackageGraph(entry)].filter((spec) => spec === "@earendil-works/pi-durable/tools")).toEqual([]);
  });

  it("harnesses/models/models.ts never statically imports @earendil-works/pi-ai/providers/all", () => {
    const entry = resolve(srcOf("fastagent"), "harnesses/models/models.ts");
    expect([...staticPackageGraph(entry)].filter((spec) => spec === "@earendil-works/pi-ai/providers/all")).toEqual([]);
  });

  it("only harnesses/pi-durable/ imports @earendil-works/pi-durable or @earendil-works/chord across all packages", () => {
    const piDir = resolve(srcOf("fastagent"), "harnesses/pi-durable");
    const offenders = PACKAGES.flatMap((pkg) =>
      filesUnder(srcOf(pkg))
        .filter((file) => !file.startsWith(`${piDir}/`))
        .flatMap((file) =>
          importsOf(file)
            .bare.filter(
              (spec) => spec.startsWith("@earendil-works/pi-durable") || spec.startsWith("@earendil-works/chord"),
            )
            .map((spec) => `${relative(repo, file)} → ${spec}`),
        ),
    );
    expect(offenders).toEqual([]);
  });

  it("no module outside harnesses/pi-durable/ imports pi-durable internals (except harness-loader.ts lazy dynamic import)", () => {
    const fastagentSrc = srcOf("fastagent");
    const piDir = resolve(fastagentSrc, "harnesses/pi-durable");
    const allowed = new Set([
      `${relative(repo, resolve(fastagentSrc, "harnesses/harness-loader.ts"))} → ${relative(repo, resolve(piDir, "runtime.ts"))}`,
    ]);
    const offenders = filesUnder(fastagentSrc)
      .filter((file) => !file.startsWith(`${piDir}/`))
      .flatMap((file) =>
        importsOf(file)
          .relatives.filter((target) => target.startsWith(`${piDir}/`))
          .map((target) => `${relative(repo, file)} → ${relative(repo, target)}`),
      )
      .filter((edge) => !allowed.has(edge));
    expect(offenders).toEqual([]);
  });

  it("definition/ and postgres.ts stay harness-neutral (zero @earendil-works/* runtime imports)", () => {
    const neutralEntries = [
      resolve(srcOf("fastagent"), "postgres.ts"),
      ...filesUnder(resolve(srcOf("fastagent"), "definition")),
    ];
    const offenders = neutralEntries.flatMap((entry) =>
      [...staticPackageGraph(entry)]
        .filter((spec) => spec.startsWith("@earendil-works/"))
        .map((spec) => `${relative(repo, entry)} → ${spec}`),
    );
    expect(offenders).toEqual([]);
  });

  it("runtime @earendil-works/* imports in @fastagent-sh/fastagent stay strictly inside harnesses/", () => {
    const harnessesDir = resolve(srcOf("fastagent"), "harnesses");
    const runtimeImportRe = /^\s*(?:import|export)\s+(?!type\b)[^;]*?\bfrom\s*["'](@earendil-works\/[^"']+)["']/gm;
    const dynamicImportRe = /\bimport\(\s*["'](@earendil-works\/[^"']+)["']\s*\)/g;
    const offenders = filesUnder(srcOf("fastagent"))
      .filter((file) => !file.startsWith(`${harnessesDir}/`))
      .flatMap((file) => {
        const text = readFileSync(file, "utf8");
        return [...text.matchAll(runtimeImportRe), ...text.matchAll(dynamicImportRe)].map(
          ([, spec]) => `${relative(repo, file)} → ${spec}`,
        );
      });
    expect(offenders).toEqual([]);
  });
});

describe("public entries", () => {
  const entriesOf = (name: string) =>
    Object.keys(manifestOf(name).exports)
      .filter((key) => key !== "./package.json" && !key.includes("*"))
      .map((key) => `packages/${name}/src/${key === "." ? "index" : key.slice(2)}.ts`);

  it("no public entry uses export * or export type *", () => {
    for (const entry of PACKAGES.flatMap(entriesOf)) {
      expect(readFileSync(resolve(repo, entry), "utf8"), entry).not.toMatch(/export\s+(?:type\s+)?\*/);
    }
  });

  it("HarnessProvider and BuiltDefinition carry zero single-harness extension or park shims", () => {
    const harnessText = readFileSync(resolve(srcOf("fastagent"), "harness.ts"), "utf8");
    const assemblyText = readFileSync(resolve(srcOf("fastagent"), "harnesses/assembly.ts"), "utf8");
    for (const removed of ["supportsExtensions", "adaptToolRejectingPark", "AuthoredExtension", "AuthoredTool"]) {
      expect(harnessText).not.toMatch(new RegExp(`\\b${removed}\\b`));
      expect(assemblyText).not.toMatch(new RegExp(`\\b${removed}\\b`));
    }
  });

  it("assembly internals, HarnessProvider, PgExecutor, and build-only defineDefinition stay off public roots", () => {
    const rootEntry = readFileSync(resolve(srcOf("fastagent"), "index.ts"), "utf8");
    for (const symbol of [
      "PgExecutor",
      "defineDefinition",
      "HarnessProvider",
      "openServing",
      "serveAgent",
      "openDurableAgent",
    ]) {
      expect(rootEntry).not.toMatch(new RegExp(`\\b${symbol}\\b`));
    }
    const internalEntry = readFileSync(resolve(srcOf("fastagent"), "internal.ts"), "utf8");
    expect(internalEntry).toMatch(/\bdefineDefinition\b/);
  });

  it("public package roots (@fastagent-sh/client and @fastagent-sh/fastagent) never import effect directly", () => {
    for (const pkg of ["client", "fastagent"] as const) {
      const entry = resolve(srcOf(pkg), "index.ts");
      const effectImports = importsOf(entry).bare.filter((spec) => packageOf(spec) === "effect");
      expect(effectImports, `packages/${pkg}/src/index.ts`).toEqual([]);
    }
  });

  it("./internal (imported by every built agent) never reaches the CLI or commander", () => {
    const entry = resolve(srcOf("fastagent"), "internal.ts");
    expect([...staticPackageGraph(entry)].filter((spec) => packageOf(spec) === "commander")).toEqual([]);
    expect(readFileSync(entry, "utf8")).not.toMatch(/\.\/cli\//);
  });

  it("no public package entry exports *ForTest hooks or internal interrupt/sandbox arg builders", () => {
    for (const entry of PACKAGES.flatMap(entriesOf)) {
      const content = readFileSync(resolve(repo, entry), "utf8");
      expect(content, entry).not.toMatch(/\b\w+ForTest\b/);
    }
    const harnessText = readFileSync(resolve(srcOf("fastagent"), "harness.ts"), "utf8");
    for (const internalSym of [
      "buildSeatbeltArgs",
      "buildBwrapArgs",
      "buildLandlockArgs",
      "createInterruptCoordinator",
      "memoryInterruptStore",
      "sqliteInterruptStore",
      "postgresInterruptStore",
    ]) {
      expect(harnessText).not.toMatch(new RegExp(`\\b${internalSym}\\b`));
    }
  });

  it("client and fastagent re-export the exact same Agent API type set", () => {
    const extractAgentApiTypes = (pkg: "client" | "fastagent"): string[] => {
      const text = readFileSync(resolve(srcOf(pkg), "index.ts"), "utf8");
      const match =
        /export\s+type\s*\{([^}]+)\}\s*from\s*["'](?:\.\/agent-api\.ts|@fastagent-sh\/client\/agent-api)["']/.exec(
          text,
        );
      expect(match, `missing Agent API type re-export in ${pkg}/src/index.ts`).not.toBeNull();
      return (match?.[1] ?? "")
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean)
        .toSorted();
    };
    expect(extractAgentApiTypes("fastagent")).toEqual(extractAgentApiTypes("client"));
  });

  it("harness-dsh root entry stays minimal without leaking internal adapter symbols", () => {
    const dshRoot = readFileSync(resolve(srcOf("harness-dsh"), "index.ts"), "utf8");
    expect(dshRoot).not.toMatch(/\bDshPg\w+\b/);
    expect(dshRoot).not.toMatch(/\bFastAgentTool\w+\b/);
    expect(Object.keys(manifestOf("harness-dsh").exports).toSorted()).toEqual([".", "./package.json", "./provider"]);
  });
});

describe("the contracts depend on nothing", () => {
  it("each of them pulls no package but the Agent API's Schema", () => {
    expect([...staticPackageGraph(resolve(srcOf("client"), "agent-api.ts"))]).toEqual(["effect/Schema"]);
    expect([...staticPackageGraph(resolve(srcOf("client"), "agentcore/contract.ts"))]).toEqual([]);
    expect([...staticPackageGraph(resolve(srcOf("client"), "agentcore/contract.ts"), true)]).toEqual([]);
    expect([...staticPackageGraph(resolve(srcOf("fastagent"), "mcp-api.ts"))]).toEqual([]);
  });
});
