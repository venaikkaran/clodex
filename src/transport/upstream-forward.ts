import type { HttpResponseWriter } from './http-utils.js';
import { sanitizeCredential } from '../server/auth.js';
import { isCredentialBearingHeader } from '../credentials/headers.js';
import {
  ANTHROPIC_BETA_HEADER,
  isAnthropicBetaHeaderName,
  resolveOutboundBeta,
  type AnthropicCapabilityRequest,
  type AnthropicCapabilityRouteFacts,
} from '../anthropic-beta-policy.js';
import {
  ANTHROPIC_X_API_KEY_ONLY_AUTH_MODE,
  type AnthropicAuthMode,
} from '../anthropic-auth-mode.js';
import { fetchWithoutRedirects } from '../redirect-policy.js';
import { canonicalAnthropicBaseUrl } from '../registry/url-security.js';
import type { AnthropicRequest } from '../sdk-adapter.js';

export interface AnthropicUpstreamHeaders {
  [name: string]: string;
  'Content-Type': string;
  'anthropic-version': string;
}

export function anthropicUpstreamHeaders(
  apiKey: string,
  stream = false,
  authType?: 'api' | 'oauth' | 'none',
  extraHeaders?: Record<string, string>,
  capability?: AnthropicCapabilityRequest,
  anthropicAuthMode?: AnthropicAuthMode,
): AnthropicUpstreamHeaders {
  const key = sanitizeCredential(apiKey) ?? apiKey.trim();
  const resolvedAuthType = authType ?? 'api';
  const isOAuth = resolvedAuthType === 'oauth';
  const outboundBeta = resolveOutboundBeta(extraHeaders, capability);
  const forwardedExtraHeaders = Object.fromEntries(
    Object.entries(extraHeaders ?? {}).filter(([name]) =>
      !isAnthropicBetaHeaderName(name) && !isCredentialBearingHeader(name),
    ),
  );
  const headers: AnthropicUpstreamHeaders = {
    ...forwardedExtraHeaders,
    'Content-Type': 'application/json',
    'anthropic-version': '2023-06-01',
  };
  if (isOAuth) headers.Authorization = `Bearer ${key}`;
  else if (resolvedAuthType !== 'none') {
    if (anthropicAuthMode !== ANTHROPIC_X_API_KEY_ONLY_AUTH_MODE) {
      headers.Authorization = `Bearer ${key}`;
    }
    headers['x-api-key'] = key;
  }
  if (stream) headers.Accept = 'text/event-stream';
  if (outboundBeta.source !== 'none') {
    headers[ANTHROPIC_BETA_HEADER] = outboundBeta.value;
  }
  return headers;
}

export class UpstreamUnreachableError extends Error {
  constructor(cause: unknown) {
    super(`Upstream unreachable: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'UpstreamUnreachableError';
  }
}

export async function resolveOAuthRetryReplacement(
  enabled: boolean,
  status: number,
  attempt: number,
  headersSent: boolean,
  apiKey: string,
  refreshToken?: (rejectedAccessToken: string) => Promise<string | null>,
): Promise<string | null> {
  if (!enabled || status !== 401 || attempt !== 0 || headersSent || !refreshToken) {
    return null;
  }
  const replacement = await refreshToken(apiKey).catch(() => null);
  return replacement && replacement !== apiKey ? replacement : null;
}

export async function fetchWithOAuthRetry<TResponse extends {
  status: number;
  body?: { cancel?: () => Promise<void> | void } | null;
}>(
  apiKey: string,
  request: (apiKey: string) => Promise<TResponse>,
  refreshToken?: (rejectedAccessToken: string) => Promise<string | null>,
): Promise<{ response: TResponse; apiKey: string; refreshed: boolean }> {
  let response = await request(apiKey);
  const refreshed = await resolveOAuthRetryReplacement(
    true,
    response.status,
    0,
    false,
    apiKey,
    refreshToken,
  );
  if (!refreshed) {
    return { response, apiKey, refreshed: false };
  }

  try {
    await response.body?.cancel?.();
  } catch {
    // A failed cleanup must not prevent the bounded retry.
  }
  response = await request(refreshed);
  return { response, apiKey: refreshed, refreshed: true };
}

/** Relay an Anthropic /v1/messages response (JSON or SSE) to the client. */
export interface RelayAnthropicOptions {
  authType?: 'api' | 'oauth' | 'none';
  anthropicAuthMode?: AnthropicAuthMode;
  log?: (message: string) => void;
  extraHeaders?: Record<string, string>;
  capability?: AnthropicCapabilityRouteFacts;
  refreshToken?: (rejectedAccessToken: string) => Promise<string | null>;
  onTokenRefreshed?: (token: string) => void;
  onUpstreamError?: (statusCode: number, body: string) => void;
  signal?: AbortSignal;
}

export async function relayAnthropicMessages(
  res: HttpResponseWriter,
  messagesUrl: string,
  body: AnthropicRequest,
  apiKey: string,
  clientWantsStream: boolean,
  options: RelayAnthropicOptions = {},
): Promise<void> {
  const safeMessagesUrl = canonicalAnthropicBaseUrl(messagesUrl);
  if (safeMessagesUrl === null) {
    throw new UpstreamUnreachableError('Unsafe Anthropic credential destination');
  }
  const doFetch = (key: string) => fetchWithoutRedirects(safeMessagesUrl, {
    method: 'POST',
    headers: anthropicUpstreamHeaders(
      key,
      clientWantsStream,
      options.authType,
      options.extraHeaders,
      options.capability
        ? { ...options.capability, url: safeMessagesUrl, body }
        : undefined,
      options.anthropicAuthMode,
    ),
    body: JSON.stringify(body),
    signal: options.signal,
  });

  let upstreamRes: Response;
  try {
    const retryResult = await fetchWithOAuthRetry(apiKey, doFetch, options.refreshToken);
    upstreamRes = retryResult.response;
    if (retryResult.refreshed) options.onTokenRefreshed?.(retryResult.apiKey);
  } catch (err) {
    throw new UpstreamUnreachableError(err);
  }

  if (!upstreamRes.ok) {
    const errBody = await upstreamRes.text();
    options.log?.(`anthropic upstream ${upstreamRes.status}: ${errBody}`);
    options.onUpstreamError?.(upstreamRes.status, errBody);
    res.writeHead(upstreamRes.status, { 'Content-Type': upstreamRes.headers.get('content-type') || 'application/json' });
    res.end(errBody);
    return;
  }

  if (clientWantsStream && upstreamRes.body) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    });
    try {
      for await (const chunk of upstreamRes.body) {
        if (!res.write(chunk)) {
          await new Promise<void>(resolve => res.once('drain', resolve));
        }
      }
      res.end();
    } catch {
      res.destroy();
    }
    return;
  }

  if (!upstreamRes.body) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'Upstream returned empty response body' } }));
    return;
  }

  const text = await upstreamRes.text();
  try {
    JSON.parse(text);
  } catch {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'Upstream response was not valid JSON' } }));
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(text).toString(),
  });
  res.end(text);
}
