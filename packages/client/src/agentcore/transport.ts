/**
 * Shared Amazon Bedrock AgentCore Fetch transport used by `connectAgentCore` and `connectAgentCoreAuth`.
 * Dynamically loads optional peer `@aws-sdk/client-bedrock-agentcore` on first request so `@fastagent-sh/client`
 * stays zero-cloud-dependency for non-AWS callers.
 */
import { type ErrorCode, agentError, errorData } from "../agent-api.ts";
import { statusOf } from "../http/contract.ts";
import {
  type EnvelopedResponse,
  SESSION_ID_PATTERN,
  envelopeRequest,
  isEventStream,
  unwrapResponse,
} from "./contract.ts";

const AWS_AGENTCORE_SDK = "@aws-sdk/client-bedrock-agentcore";

interface AgentCoreSdkResponseBodyLike {
  transformToWebStream(): ReadableStream<Uint8Array>;
  transformToString(): Promise<string>;
}

interface AgentCoreInvokeOutputLike {
  readonly response?: AgentCoreSdkResponseBodyLike;
  readonly contentType?: string;
}

interface AgentCoreSdkClientLike {
  send(command: unknown, opts?: { readonly abortSignal?: AbortSignal }): Promise<AgentCoreInvokeOutputLike>;
}

interface AgentCoreSdkModuleLike {
  readonly BedrockAgentCoreClient: new (config: { readonly region: string }) => AgentCoreSdkClientLike;
  readonly InvokeAgentRuntimeCommand: new (input: {
    readonly agentRuntimeArn: string;
    readonly runtimeSessionId: string;
    readonly qualifier?: string;
    readonly contentType: string;
    readonly accept: string;
    readonly payload: Uint8Array;
  }) => unknown;
  readonly BedrockAgentCoreServiceException: abstract new (...args: never[]) => Error;
}

/** @public */
export interface AgentCoreConnection {
  /** The runtime: `arn:aws:bedrock-agentcore:<region>:<account>:runtime/<id>`. */
  runtimeArn: string;
  /**
   * The session, and so the instance: one per user or chat, kept by the caller. AgentCore's rule: 33 to 256 letters,
   * digits, `-` and `_`, starting with a letter or digit.
   */
  sessionId: string;
  /** The runtime endpoint qualifier (e.g. `prod`). Default: `DEFAULT`. */
  qualifier?: string;
}

const RUNTIME_ARN = /^arn:aws[a-z-]*:bedrock-agentcore:([a-z0-9-]+):\d{12}:runtime\/[A-Za-z0-9_-]+$/;

const PLATFORM_REFUSALS: Record<string, ErrorCode> = {
  AccessDeniedException: "unauthorized",
  UnauthorizedException: "unauthorized",
  ExpiredTokenException: "unauthorized",
  UnrecognizedClientException: "unauthorized",
  InvalidSignatureException: "unauthorized",
  ThrottlingException: "unavailable",
  ServiceQuotaExceededException: "unavailable",
  RetryableConflictException: "unavailable",
  ResourceNotFoundException: "internal",
  ValidationException: "internal",
};

let sdkPromise: Promise<AgentCoreSdkModuleLike> | undefined;
const clients = new Map<string, AgentCoreSdkClientLike>();

function isMissingModuleError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { code?: unknown; name?: unknown; message?: unknown };
  if (candidate.code === "ERR_MODULE_NOT_FOUND" || candidate.code === "MODULE_NOT_FOUND") return true;
  if (candidate.name === "ResolveMessage") return true;
  return typeof candidate.message === "string" && /Cannot find (?:package|module)\b/i.test(candidate.message);
}

/** Resolve and validate `@aws-sdk/client-bedrock-agentcore`, resetting cached failure so callers can retry. */
export async function resolveAgentCoreSdk(
  importer: (specifier: string) => Promise<unknown> = (specifier) => import(specifier),
): Promise<AgentCoreSdkModuleLike> {
  try {
    const mod = (await importer(AWS_AGENTCORE_SDK)) as Partial<AgentCoreSdkModuleLike>;
    if (
      typeof mod.BedrockAgentCoreClient !== "function" ||
      typeof mod.InvokeAgentRuntimeCommand !== "function" ||
      typeof mod.BedrockAgentCoreServiceException !== "function"
    ) {
      throw new Error(`${AWS_AGENTCORE_SDK} does not export expected BedrockAgentCoreClient symbols`);
    }
    return mod as AgentCoreSdkModuleLike;
  } catch (error) {
    if (isMissingModuleError(error)) {
      throw new Error(
        `@fastagent-sh/client/agentcore requires ${AWS_AGENTCORE_SDK}. Install it: npm install ${AWS_AGENTCORE_SDK}`,
        { cause: error },
      );
    }
    throw error;
  }
}

async function loadAgentCoreSdk(): Promise<AgentCoreSdkModuleLike> {
  if (sdkPromise === undefined) {
    sdkPromise = resolveAgentCoreSdk().catch((error) => {
      sdkPromise = undefined;
      throw error;
    });
  }
  return sdkPromise;
}

async function clientIn(region: string): Promise<{ sdk: AgentCoreSdkModuleLike; aws: AgentCoreSdkClientLike }> {
  const sdk = await loadAgentCoreSdk();
  let aws = clients.get(region);
  if (aws === undefined) {
    aws = new sdk.BedrockAgentCoreClient({ region });
    clients.set(region, aws);
  }
  return { sdk, aws };
}

export function agentCoreTransport({ runtimeArn, sessionId, qualifier }: AgentCoreConnection): {
  url: string;
  fetch: typeof fetch;
} {
  const region = RUNTIME_ARN.exec(runtimeArn)?.[1];
  if (region === undefined) {
    throw new Error(
      `${runtimeArn} is not an AgentCore runtime's ARN (arn:aws:bedrock-agentcore:<region>:…:runtime/<id>)`,
    );
  }
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error(`the session id "${sessionId}" must be 33 to 256 letters, digits, "-" and "_" (AgentCore's rule)`);
  }

  const agentCoreFetch: typeof fetch = async (input, init) => {
    const { sdk, aws } = await clientIn(region);
    const request = new Request(input, init);
    const payload = JSON.stringify({ request: await envelopeRequest(request) });
    let invoked: AgentCoreInvokeOutputLike;
    try {
      invoked = await aws.send(
        new sdk.InvokeAgentRuntimeCommand({
          agentRuntimeArn: runtimeArn,
          runtimeSessionId: sessionId,
          ...(qualifier === undefined ? {} : { qualifier }),
          contentType: "application/json",
          accept: "application/json, text/event-stream",
          payload: new TextEncoder().encode(payload),
        }),
        { abortSignal: request.signal },
      );
    } catch (error) {
      if ((error as Error).name === "CredentialsProviderError") {
        const refusal = errorData(
          agentError("unauthorized", `no AWS credentials to call AgentCore with: ${(error as Error).message}`),
        );
        return Response.json({ error: refusal }, { status: statusOf(refusal) });
      }
      if (!(error instanceof sdk.BedrockAgentCoreServiceException)) throw error;
      const code = PLATFORM_REFUSALS[error.name];
      if (code === undefined) throw error;
      const refusal = errorData(agentError(code, `AgentCore refused the request: ${error.name}: ${error.message}`));
      return Response.json({ error: refusal }, { status: statusOf(refusal) });
    }
    if (invoked.response === undefined) throw new Error("AgentCore answered the invocation with no body");
    if (isEventStream(invoked.contentType)) {
      return new Response(invoked.response.transformToWebStream(), {
        headers: { "content-type": invoked.contentType ?? "" },
      });
    }
    const answer = JSON.parse(await invoked.response.transformToString()) as { response?: EnvelopedResponse };
    if (answer.response === undefined) {
      throw new Error("the runtime answered what is not an Agent API envelope: does it run serveAgentCore()?");
    }
    return unwrapResponse(answer.response);
  };
  return { url: `https://${sessionId}.agentcore`, fetch: agentCoreFetch };
}
