/**
 * Built-in AAIF OpenSandbox subpath entry (`@fastagent-sh/fastagent/opensandbox`).
 * Offloads coding tools to remote OpenSandbox containers or warm microVM pools over standard
 * Lifecycle and Execd HTTP/SSE APIs with zero third-party cloud SDK dependencies.
 */
/** @public */
export { createOpenSandboxProvider } from "./opensandbox/provider.ts";
/** @public */
export type {
  OpenSandboxCreateSpec,
  OpenSandboxNetworkPolicy,
  OpenSandboxNetworkRule,
  OpenSandboxProviderOptions,
  SecretTokenSource,
} from "./opensandbox/types.ts";
