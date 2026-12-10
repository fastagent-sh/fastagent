/**
 * pi-ai's model collection as FastAgent composes it: the built-in providers over a credential store and the
 * definition's own providers. A custom model is a provider in code (`defineAgent({ providers })`).
 */
import {
  type Api,
  type CredentialStore,
  InMemoryCredentialStore,
  type Model,
  type Models,
  type Provider,
  createModels,
  createProvider,
  defaultProviderAuthContext,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type { OpenAICompatibleProvider } from "../define.ts";

type BuiltinCatalogModule = typeof import("@earendil-works/pi-ai/providers/all");
let builtinCatalogPromise: Promise<BuiltinCatalogModule> | undefined;
let builtinCatalogCache: BuiltinCatalogModule | undefined;

async function loadBuiltinCatalog(): Promise<BuiltinCatalogModule> {
  if (builtinCatalogCache !== undefined) return builtinCatalogCache;
  builtinCatalogPromise ??= Promise.all([
    import("@earendil-works/pi-ai/providers/all"),
    import("@earendil-works/pi-ai/lazy-oauth"),
    import("@earendil-works/pi-ai/lazy-bedrock-provider"),
  ])
    .then(([catalog, { registerLazyOAuthFlows }, { registerLazyBedrockProvider }]) => {
      // Register literal dynamic-import loaders so Rolldown-bundled `dist/` resolves OAuth flows and Bedrock lazily
      // from its own chunks rather than falling back to variable `new URL("./<flow>.js", import.meta.url)` lookups.
      registerLazyOAuthFlows();
      registerLazyBedrockProvider();
      builtinCatalogCache = catalog;
      return catalog;
    })
    .catch((error: unknown) => {
      builtinCatalogPromise = undefined;
      throw error;
    });
  return builtinCatalogPromise;
}

function hasAuthHeader(headers: Readonly<Record<string, string>> | undefined): boolean {
  if (headers === undefined) return false;
  return Object.entries(headers).some(
    ([key, value]) =>
      (key.toLowerCase() === "authorization" || key.toLowerCase() === "cf-aig-authorization") &&
      value.trim().length > 0,
  );
}

/** Pre-load the built-in model catalog chunk (used by `fastagent build` when warming `NODE_COMPILE_CACHE`). */
export async function preloadBuiltinCatalog(): Promise<void> {
  await loadBuiltinCatalog();
}

/** Materialize a declarative {@link OpenAICompatibleProvider} into a lazy-streaming pi-ai `Provider`. */
export function materializeOpenAICompatibleProvider(spec: OpenAICompatibleProvider): Provider {
  const providerName = spec.name ?? spec.id;
  // pi-ai's openai-completions transport rejects undefined apiKey unless an Authorization header is supplied.
  const resolvedApiKey = spec.apiKey ?? (hasAuthHeader(spec.headers) ? undefined : "no-key");
  return createProvider({
    id: spec.id,
    name: providerName,
    baseUrl: spec.baseUrl,
    auth: {
      apiKey: {
        name: providerName,
        resolve: async () => ({ auth: resolvedApiKey !== undefined ? { apiKey: resolvedApiKey } : {} }),
      },
    },
    models: spec.models.map((m) => ({
      id: m.id,
      name: m.name ?? m.id,
      api: "openai-completions" as const,
      provider: spec.id,
      baseUrl: spec.baseUrl,
      reasoning: m.reasoning ?? false,
      input: [...(m.input ?? ["text"])],
      cost: {
        input: m.cost?.input ?? 0,
        output: m.cost?.output ?? 0,
        cacheRead: m.cost?.cacheRead ?? 0,
        cacheWrite: m.cost?.cacheWrite ?? 0,
      },
      contextWindow: m.contextWindow ?? 128_000,
      maxTokens: m.maxTokens ?? 8_192,
      ...(spec.headers !== undefined ? { headers: { ...spec.headers } } : {}),
    })),
    api: openAICompletionsApi(),
  });
}

/** The provider of a `"provider/modelId"` spec. */
export function providerOf(spec: string): string {
  const slash = spec.indexOf("/");
  return slash > 0 ? spec.slice(0, slash) : spec;
}

/** Every chat model `models` offers, as `"provider/modelId"`, sorted. */
export function listModels(models: Models): string[] {
  return models
    .getProviders()
    .flatMap((provider) => provider.getModels().map((model) => `${provider.id}/${model.id}`))
    .toSorted();
}

/**
 * pi's own reading of an environment (a blank variable is unset) through `read` instead of this process's: an agent's
 * environment is its own when the process runs several. Files a source points at are this machine's unless
 * `fileExists` says otherwise.
 */
function authContextIn(
  read: (name: string) => string | undefined,
  fileExists: (path: string) => Promise<boolean> = defaultProviderAuthContext().fileExists,
) {
  return {
    env: async (name: string) => {
      const value = read(name);
      return value?.trim() ? value : undefined;
    },
    fileExists,
  };
}

export type EnvironmentSource = Readonly<Record<string, string>> | (() => Readonly<Record<string, string>>);

export function readEnvironmentSource(source: EnvironmentSource): Readonly<Record<string, string>> {
  return typeof source === "function" ? source() : source;
}

/**
 * `provider` with `environment` given to each request, as its auth reads it: pi resolves a provider's key from the
 * auth context, but a request reads its region, endpoint or ambient key (Bedrock, Azure, Vertex) from the request's
 * own `env`, which it otherwise takes from this process.
 */
function inEnvironment(provider: Provider, environment: EnvironmentSource): Provider {
  const withEnv = <Options extends { env?: Record<string, string> }>(options: Options | undefined) =>
    ({ ...options, env: { ...readEnvironmentSource(environment), ...options?.env } }) as Options;
  const { fetchDeferred, cancelDeferred, generateImages, classify } = provider;
  return {
    ...provider,
    stream: (model, context, options) => provider.stream(model, context, withEnv(options)),
    streamSimple: (model, context, options) => provider.streamSimple(model, context, withEnv(options)),
    ...(fetchDeferred && {
      fetchDeferred: (model, handle, options) => fetchDeferred.call(provider, model, handle, withEnv(options)),
    }),
    ...(cancelDeferred && {
      cancelDeferred: (model, handle, options) => cancelDeferred.call(provider, model, handle, withEnv(options)),
    }),
    ...(generateImages && {
      generateImages: (model, context, options) => generateImages.call(provider, model, context, withEnv(options)),
    }),
    ...(classify && {
      classify: (model, context, options) => classify.call(provider, model, context, withEnv(options)),
    }),
  };
}

/**
 * The built-ins plus `providers` (a same id replaces a built-in), over any credential store, in `environment`: the
 * values a provider's auth reads its keys from, and each request is given.
 */
export type MutableModels = ReturnType<typeof createModels>;

export function setModelProviders(
  models: MutableModels,
  providers: readonly Provider[],
  environment: EnvironmentSource,
): void {
  if (builtinCatalogCache === undefined) {
    throw new Error("built-in model catalog has not been loaded yet (call modelsOver first)");
  }
  for (const builtIn of builtinCatalogCache.builtinProviders()) {
    models.setProvider(inEnvironment(builtIn, environment));
  }
  for (const provider of providers) {
    models.setProvider(inEnvironment(provider, environment));
  }
}

export async function modelsOver(
  credentials: CredentialStore,
  providers: readonly Provider[] = [],
  environment: EnvironmentSource = {},
): Promise<MutableModels> {
  await loadBuiltinCatalog();
  const models = createModels({
    credentials,
    authContext: authContextIn((name) => readEnvironmentSource(environment)[name]),
  });
  setModelProviders(models, providers, environment);
  return models;
}

/**
 * Whether `env` alone satisfies a provider, by pi's own check, and with what when the provider says (its API-key
 * variable, or an ambient source such as an AWS profile); undefined when it does not. A provider in code may
 * authenticate without naming a source. Passed explicitly rather than read from `process.env`: only the environment a
 * SHELL hands down is shared by every agent on the machine, and a process that has loaded an agent's `.env`
 * holds that agent's variables too. What the shell shares outranks the global credentials file (environment.ts), so a
 * global login for such a provider is not used.
 *
 * `fileExists` answers for the files a source points at (an AWS profile, Google ADC): this machine's by default, which
 * is right wherever the answer is about THIS machine. A deployment passes one that finds nothing, because no file of
 * the builder's travels with it.
 */
export async function environmentAuth(
  providerId: string,
  env: NodeJS.ProcessEnv,
  fileExists: (path: string) => Promise<boolean> = defaultProviderAuthContext().fileExists,
  providers: readonly Provider[] = [],
): Promise<{ source?: string } | undefined> {
  const { builtinModels } = await loadBuiltinCatalog();
  const models = builtinModels({
    credentials: new InMemoryCredentialStore(),
    authContext: authContextIn((name) => env[name], fileExists),
  });
  for (const provider of providers) models.setProvider(provider);
  return models.checkAuth(providerId);
}

/**
 * The environment variables a provider reads its key from, in the order it reads them: what a person sets for it to
 * authenticate with no sign-in. pi-ai keeps the names inside each provider's auth, so they are learnt by asking the
 * provider to authenticate over an environment that records every name asked for and holds none. Its side-effect-free
 * `check` when it has one, since its `resolve` may then run commands.
 */
export async function keyVariables(provider: Provider): Promise<string[]> {
  const apiKey = provider.auth.apiKey;
  if (apiKey === undefined) return [];
  const asked = new Set<string>();
  const ctx = {
    env: async (name: string) => void asked.add(name),
    fileExists: async () => false,
  };
  const signal = new AbortController().signal;
  await (apiKey.check ? apiKey.check({ ctx, signal }) : apiKey.resolve({ ctx, signal }));
  return [...asked];
}

/**
 * What a provider can offer as an interactive login: an OAuth flow, an API-key ENTRY prompt, or nothing ("none" — the
 * key must come from the provider's env var).
 */
export type InteractiveLoginKind = "oauth" | "api_key" | "none";

function interactiveLoginKind(p: Provider): InteractiveLoginKind {
  if (interactiveAuth(p, "oauth")) return "oauth";
  return interactiveAuth(p, "api_key") ? "api_key" : "none";
}

/** THE rule for "can this method be signed in to interactively": the auth to run for it, or undefined. */
export function interactiveAuth(provider: Provider, method: Exclude<InteractiveLoginKind, "none">) {
  return method === "oauth" ? provider.auth.oauth : provider.auth.apiKey?.login ? provider.auth.apiKey : undefined;
}

/** The providers a sign-in can target: pi's built-ins plus `extra`, composed exactly as {@link modelsOver} does. */
export async function loginProviders(extra?: readonly Provider[]): Promise<readonly Provider[]> {
  return (await modelsOver(new InMemoryCredentialStore(), extra)).getProviders();
}

/** Per-provider auth status for the first-run model picker. */
export type ProviderAuthStatus =
  | { state: "ready"; source?: string }
  | { state: "unconfigured"; login: InteractiveLoginKind }
  | { state: "broken"; message: string; login: InteractiveLoginKind };

/** Probe every provider's auth once (auth is provider-scoped, so any of its models works as the probe). */
export async function providerAuthStatuses(models: Models): Promise<Map<string, ProviderAuthStatus>> {
  const statuses = new Map<string, ProviderAuthStatus>();
  for (const provider of models.getProviders()) {
    const [probe] = provider.getModels();
    if (!probe) continue;
    const login = interactiveLoginKind(provider);
    try {
      const auth = await models.getAuth(probe);
      statuses.set(
        provider.id,
        auth
          ? { state: "ready", ...(auth.source === undefined ? {} : { source: auth.source }) }
          : { state: "unconfigured", login },
      );
    } catch (error) {
      statuses.set(provider.id, { state: "broken", message: (error as Error).message, login });
    }
  }
  return statuses;
}

/** The source of a provider that authenticates without naming one: a definition's provider resolving its own key. */
export const UNNAMED_AUTH_SOURCE = "the provider's own auth";

/**
 * Which source currently satisfies auth for `spec`, or undefined when none does (or the spec is not in `models`).
 * Rejects when resolving fails — a corrupt entry, a refresh the provider refused — which is a different answer from
 * "nothing configured" and must reach whoever reports it.
 */
export async function probeAuthSource(models: Models, spec: string): Promise<string | undefined> {
  const slash = spec.indexOf("/");
  if (slash < 1) return undefined;
  const model = models.getModel(spec.slice(0, slash), spec.slice(slash + 1));
  if (!model) return undefined;
  // A virtual selection authenticates the physical model after routing, not its catalog entry.
  if (model.api === "pi-virtual") return "virtual";
  const auth = await models.getAuth(model);
  return auth === undefined ? undefined : (auth.source ?? UNNAMED_AUTH_SOURCE);
}

/**
 * Verdict of {@link probeApiKey}: `rejected` is DEFINITIVE (the provider answered HTTP 401 — the key is wrong);
 * everything else non-ok is `unknown`.
 */
export type KeyProbe = { state: "ok" } | { state: "rejected" | "unknown"; message: string };

/** Quick-fail probe for a just-stored API key. */
export async function probeApiKey(models: Models, model: Model<Api>, signal?: AbortSignal): Promise<KeyProbe> {
  let status: number | undefined;
  let reply: Awaited<ReturnType<Models["complete"]>>;
  try {
    reply = await models.complete(
      model,
      { messages: [{ role: "user", content: "ping", timestamp: Date.now() }] },
      {
        maxTokens: 16,
        timeoutMs: 15_000,
        maxRetries: 0,
        ...(signal ? { signal } : {}),
        onResponse: (r) => {
          status = r.status;
        },
      },
    );
  } catch (error) {
    // Thrown = before/around the request (auth resolution, transport setup) — not a provider verdict.
    return { state: "unknown", message: (error as Error).message };
  }
  if (reply.stopReason !== "error" && reply.stopReason !== "aborted") return { state: "ok" };
  const message = reply.errorMessage ?? `stopReason "${reply.stopReason}"`;
  const unauthorized = status === 401 || (status === undefined && /(^|\D)401(\D|$)/.test(message));
  return { state: unauthorized ? "rejected" : "unknown", message };
}
