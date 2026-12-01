/**
 * Declarative `SandboxProvider` loader: validates a directly injected `SandboxProvider` object or lazily loads
 * `@fastagent-sh/sandboxes/<name>` from the runtime or project directory so core stays strictly Cloud-Zero.
 */
import { pathToFileURL } from "node:url";
import type { SandboxProvider } from "../harness.ts";
import { isBunRuntime, resolveFromProject } from "../runtime.ts";
import { SANDBOX_PROVIDER_IDENTIFIER, sandboxProviderSubpath } from "./config.ts";
import type { SandboxProviderName } from "./define.ts";

const VENDOR_SDK_HINTS: Readonly<Record<string, string>> = {
  e2b: "e2b",
  vercel: "@vercel/sandbox",
  daytona: "@daytona/sdk",
  modal: "modal",
  opensandbox: "@alibaba-group/opensandbox",
};

function isSandboxProvider(value: unknown): value is SandboxProvider {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<SandboxProvider>;
  return typeof candidate.name === "string" && candidate.name.trim() !== "" && typeof candidate.open === "function";
}

function toPascalCase(name: string): string {
  return name
    .split("-")
    .filter(Boolean)
    .map((part) => (part[0] ?? "").toUpperCase() + part.slice(1))
    .join("");
}

function extractSandboxProvider(mod: Record<string, unknown>, name: string, specifier: string): SandboxProvider {
  if (isSandboxProvider(mod.sandboxProvider)) return mod.sandboxProvider;
  const candidateFactories = [
    mod.createSandboxProvider,
    mod[`create${toPascalCase(name)}SandboxProvider`],
    mod.default,
  ];
  for (const candidate of candidateFactories) {
    if (isSandboxProvider(candidate)) return candidate;
    if (typeof candidate === "function") {
      const created = (candidate as () => unknown)();
      if (isSandboxProvider(created)) return created;
    }
  }
  throw new Error(`${specifier} does not export a valid SandboxProvider factory`);
}

/** Resolve a direct `SandboxProvider` or lazy-load `@fastagent-sh/sandboxes/<name>`. */
export async function resolveSandboxProvider(
  provider: SandboxProviderName | SandboxProvider,
  projectDir: string,
  resolveFromSelf: (specifier: string) => string = (specifier) => import.meta.resolve(specifier),
): Promise<SandboxProvider> {
  if (typeof provider !== "string") {
    if (!isSandboxProvider(provider)) {
      throw new Error("sandboxProvider option must be a valid SandboxProvider or provider name");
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
  const missingPackageError = (cause: unknown): Error => {
    const vendorSdk = VENDOR_SDK_HINTS[provider];
    const pkgArgs = vendorSdk ? `@fastagent-sh/sandboxes ${vendorSdk}` : "@fastagent-sh/sandboxes";
    const installHint = isBunRuntime() ? `bun add ${pkgArgs}` : `npm install ${pkgArgs}`;
    return new Error(
      `sandbox provider "${provider}" requires @fastagent-sh/sandboxes. Install it in your project: ${installHint}`,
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
          `unknown sandbox provider "${provider}": @fastagent-sh/sandboxes does not export "./${provider}" (check the provider name or upgrade @fastagent-sh/sandboxes)`,
          { cause: firstError },
        );
      }
      throw missingPackageError(firstError);
    }
    entryUrl = pathToFileURL(resolved).href;
  }
  let mod: Record<string, unknown>;
  try {
    mod = (await import(entryUrl)) as Record<string, unknown>;
  } catch (importError) {
    const code = (importError as { code?: unknown }).code;
    if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") {
      throw missingPackageError(importError);
    }
    throw importError;
  }
  return extractSandboxProvider(mod, provider, specifier);
}
