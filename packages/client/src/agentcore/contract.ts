/**
 * Shared Amazon Bedrock AgentCore invocation envelope (`InvokeAgentRuntime` <-> `POST /invocations`):
 * encodes `Request` into `EnvelopedRequest`, encodes non-streaming `Response` into base64 `EnvelopedResponse`,
 * and unwraps `EnvelopedResponse` back into a Fetch `Response`.
 */

/** AgentCore's rule for `runtimeSessionId`: 33 to 256 letters, digits, hyphens and underscores, starting alphanumeric. */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{32,255}$/;

export interface EnvelopedRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: string;
}

export interface EnvelopedResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export const isEventStream = (contentType: string | null | undefined): boolean =>
  contentType?.split(";")[0]?.trim() === "text/event-stream";

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function envelopeRequest(request: Request): Promise<EnvelopedRequest> {
  const url = new URL(request.url);
  const headers: Record<string, string> = {};
  request.headers.forEach((value, name) => {
    if (name !== "authorization" && name !== "host" && name !== "content-length") headers[name] = value;
  });
  const body = request.body === null ? undefined : await request.text();
  return { method: request.method, path: url.pathname + url.search, headers, ...(body === undefined ? {} : { body }) };
}

export async function envelopeResponse(response: Response): Promise<EnvelopedResponse> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  return {
    status: response.status,
    headers,
    body: toBase64(new Uint8Array(await response.arrayBuffer())),
  };
}

export function unwrapResponse({ status, headers, body }: EnvelopedResponse): Response {
  const bytes = fromBase64(body);
  return new Response([101, 204, 205, 304].includes(status) ? null : bytes, { status, headers });
}
