import { modelResponse } from './lib/model-catalog.mjs';

const openAIPaths = new Set(["/v1/chat/completions", "/v1/responses"]);
const messagesPath = "/v1/messages";
const geminiPath = /^\/v1beta\/models\/[a-z0-9][a-z0-9._-]{0,127}:(?:generateContent|streamGenerateContent|countTokens)$/i;

export const config = {
  path: ["/models", "/models/", "/v1/models", "/v1/models/", "/v1/models/*", "/v1/chat/completions", "/v1/responses", "/v1/messages", "/v1/messages/count_tokens", "/v1beta/models", "/v1beta/models/", "/v1beta/models/*"],
  method: ["GET", "HEAD", "POST"],
};

function failure(status, message, code = 'upstream_error') {
  return Response.json({ error: { message, code, type: status === 401 ? 'authentication_error' : 'gateway_error' } }, { status, headers: { "Cache-Control": "no-store", ...(status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}) } });
}

export default async function handler(request) {
  const incoming = new URL(request.url);
  const isGemini = geminiPath.test(incoming.pathname);
  const isMessages = incoming.pathname === messagesPath || incoming.pathname === messagesPath + '/count_tokens';
  const isModels = /^\/(?:v1\/)?models(?:\/.*)?$/.test(incoming.pathname) || /^\/v1beta\/models(?:\/[a-z0-9][a-z0-9._-]{0,127})?\/?$/i.test(incoming.pathname);
  if (!isGemini && !isMessages && !isModels && !openAIPaths.has(incoming.pathname)) {
    return failure(404, "Unknown AI endpoint.");
  }
  if (isModels) return modelResponse(request);
  if (request.method !== "POST") return failure(405, "Use POST for this AI endpoint.");

  const mediaType = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (mediaType !== "application/json") return failure(415, "Use an application/json request body.");

  const { NETLIFY_AI_GATEWAY_URL: gatewayUrl, NETLIFY_AI_GATEWAY_KEY: gatewayKey } = process.env;
  if (!gatewayUrl || !gatewayKey) return failure(503, "Netlify AI Gateway is unavailable for this deployment.");

  const headers = new Headers({ "Content-Type": "application/json" });
  if (isGemini) {
    headers.set("x-goog-api-key", gatewayKey);
  } else if (isMessages) {
    headers.set("x-api-key", gatewayKey);
    headers.set("anthropic-version", request.headers.get("anthropic-version") ?? "2023-06-01");
    const beta = request.headers.get("anthropic-beta");
    if (beta) headers.set("anthropic-beta", beta);
  } else {
    headers.set("Authorization", `Bearer ${gatewayKey}`);
  }

  let upstream;
  try {
    const endpoint = new URL(gatewayUrl);
    if (endpoint.protocol !== "https:") return failure(503, "The AI Gateway URL must use HTTPS.");
    // OpenAI SDK appends /chat/completions or /responses to OPENAI_BASE_URL.
    // Native Anthropic and Gemini paths retain their API version prefixes.
    endpoint.pathname = endpoint.pathname.replace(/\/+$/, "") + (openAIPaths.has(incoming.pathname) ? incoming.pathname.slice(3) : incoming.pathname);
    endpoint.search = '';
    if (isGemini && incoming.searchParams.get("alt") === "sse") endpoint.searchParams.set("alt", "sse");
    if (isMessages && ['true', 'false'].includes(incoming.searchParams.get('beta'))) endpoint.searchParams.set('beta', incoming.searchParams.get('beta'));

    upstream = await fetch(endpoint, {
      method: "POST",
      headers,
      body: await request.text(),
      redirect: "error",
      signal: request.signal,
    });
  } catch {
    return failure(502, "Could not reach Netlify AI Gateway.");
  }

  const responseHeaders = new Headers({ "Cache-Control": "no-store", 'X-Accel-Buffering': 'no' });
  for (const name of ["content-type", "retry-after", "x-request-id", "request-id"]) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }
  return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
}
