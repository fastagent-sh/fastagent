/**
 * Declarative `SandboxProvider` loader: validates a directly injected `SandboxProvider` object or lazily loads
 * `@fastagent-sh/fastagent/sandboxes/<name>` (falling back to project-local `@fastagent-sh/fastagent/sandboxes/<name>`
 * or custom plugins) so core execution stays zero-cloud-dependency unless invoked.
 */
import { pathToFileURL } from "node:url";
import type { SandboxProvider } from "../harness.ts";
import { detectRuntime, readPackageJson, resolveFromProject } from "../runtime.ts";
import {
  isSandboxProvider,
  SANDBOX_PROVIDER_IDENTIFIER,
  sandboxProviderSubpath,
  sandboxVendorPackage,
} from "./config.ts";
import type { SandboxProviderName } from "./define.ts";

function toPascalCase(name: string): string {
  return name
    .split("-")
    .filter(Boolean)
    .map((part) => (part[0] ?? "").toUpperCase() + part.slice(1))
    .join("");
}

function extractSandboxProvider(
  mod: Record<string, unknown>,
  name: string,
  specifier: string,
  options?: Readonly<Record<string, unknown>>,
): SandboxProvider {
  const hasOptions = options !== undefined && Object.keys(options).length > 0;
  if (!hasOptions && isSandboxProvider(mod.sandboxProvider)) return mod.sandboxProvider;
  const normalizedName = name.replaceAll("-", "").toLowerCase();
  const namedFactory = Object.entries(mod).find(([key, value]) => {
    if (typeof value !== "function") return false;
    const lower = key.toLowerCase();
    return lower === `create${normalizedName}sandboxprovider` || lower === `create${normalizedName}provider`;
  })?.[1];
  const candidateFactories = [
    mod.createSandboxProvider,
    mod[`create${toPascalCase(name)}SandboxProvider`],
    namedFactory,
    mod.default,
  ];
  for (const candidate of candidateFactories) {
    if (!hasOptions && isSandboxProvider(candidate)) return candidate;
    if (typeof candidate === "function") {
      const created = hasOptions ? (candidate as (opts: unknown) => unknown)(options) : (candidate as () => unknown)();
      if (isSandboxProvider(created)) return created;
    }
  }
  throw new Error(`${specifier} does not export a valid SandboxProvider factory`);
}

async function formatInstallHint(projectDir: string, pkgArgs: string): Promise<string> {
  const pkg = await readPackageJson(projectDir).catch(() => ({}));
  const { packageManager } = detectRuntime(projectDir, pkg);
  switch (packageManager) {
    case "bun":
      return `bun add ${pkgArgs}`;
    case "pnpm":
      return `pnpm add ${pkgArgs}`;
    case "yarn":
      return `yarn add ${pkgArgs}`;
    case "npm":
      return `npm install ${pkgArgs}`;
  }
}

/** Resolve a direct `SandboxProvider` or lazy-load `@fastagent-sh/fastagent/sandboxes/<name>`. */
export async function resolveSandboxProvider(
  provider: SandboxProviderName | SandboxProvider,
  projectDir: string,
  options?: Readonly<Record<string, unknown>>,
  resolveFromSelf: (specifier: string) => string = (specifier) => import.meta.resolve(specifier),
): Promise<SandboxProvider> {
  if (typeof provider !== "string") {
    if (!isSandboxProvider(provider)) {
      throw new Error("sandbox provider must be a valid SandboxProvider or provider name");
    }
    return provider;
  }
  if (!SANDBOX_PROVIDER_IDENTIFIER.test(provider)) {
    throw new Error(
      `invalid sandbox provider ${JSON.stringify(provider)} (expected a lowercase identifier such as "e2b" or "vercel")`,
    );
  }
  const specifier = sandboxProviderSubpath(provider);
  if (specifier === undefined) {
    throw new Error(`unknown sandbox provider ${JSON.stringify(provider)}`);
  }
  const missingPackageError = async (cause: unknown): Promise<Error> => {
    const vendorSdk = sandboxVendorPackage(provider);
    if (vendorSdk !== undefined) {
      const installHint = await formatInstallHint(projectDir, vendorSdk);
      return new Error(
        `sandbox provider "${provider}" requires ${vendorSdk}. Install it in your project: ${installHint}`,
        { cause },
      );
    }
    return new Error(
      `unknown sandbox provider "${provider}": @fastagent-sh/fastagent does not export "./sandboxes/${provider}" (available: e2b, vercel, modal, opensandbox, cloudflare)`,
      { cause },
    );
  };
  let entryUrl: string;
  try {
    entryUrl = resolveFromSelf(specifier);
  } catch (firstError) {
    const firstCode = (firstError as { code?: unknown }).code;
    if (
      firstCode !== "ERR_MODULE_NOT_FOUND" &&
      firstCode !== "MODULE_NOT_FOUND" &&
      firstCode !== "ERR_PACKAGE_PATH_NOT_EXPORTED"
    ) {
      throw firstError;
    }
    const resolved = resolveFromProject(projectDir, specifier);
    if (resolved === undefined) {
      if (firstCode === "ERR_PACKAGE_PATH_NOT_EXPORTED") {
        throw new Error(
          `unknown sandbox provider "${provider}": @fastagent-sh/fastagent does not export "./sandboxes/${provider}" (available: e2b, vercel, modal, opensandbox, cloudflare)`,
          { cause: firstError },
        );
      }
      throw await missingPackageError(firstError);
    }
    entryUrl = pathToFileURL(resolved).href;
  }
  let mod: Record<string, unknown>;
  try {
    mod = (await import(entryUrl)) as Record<string, unknown>;
  } catch (importError) {
    const code = (importError as { code?: unknown }).code;
    if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") {
      throw await missingPackageError(importError);
    }
    throw importError;
  }
  return extractSandboxProvider(mod, provider, specifier, options);
}
