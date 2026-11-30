/**
 * Official commercial cloud `SandboxProvider` adapters for FastAgent.
 * Prefer subpath imports (`@fastagent-sh/sandboxes/e2b`, `@fastagent-sh/sandboxes/vercel`) for minimal module loading;
 * all vendor SDKs are optional peer dependencies loaded lazily at `open()`.
 */
export {
  createE2bSandboxProvider,
  type E2bSandboxLike,
  type E2bSandboxProviderOptions,
} from "./e2b.ts";
export {
  createVercelSandboxProvider,
  type VercelSandboxLike,
  type VercelSandboxProviderOptions,
} from "./vercel.ts";
