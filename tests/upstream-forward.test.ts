// tests/upstream-forward.test.ts
import { afterEach, describe, it, expect, vi } from 'bun:test';
import {
  anthropicSseModelRewrite,
  anthropicUpstreamHeaders,
  fetchWithOAuthRetry,
  relayAnthropicMessages,
} from '../src/transport/upstream-forward.js';
import { ANTHROPIC_X_API_KEY_ONLY_AUTH_MODE } from '../src/anthropic-auth-mode.js';
import { restoreTestGlobals, stubTestGlobal } from './test-helpers.js';

afterEach(() => restoreTestGlobals());

async function collectTransform(
  transform: TransformStream<Uint8Array, Uint8Array>,
  chunks: Array<string | Uint8Array>,
): Promise<string> {
  const output = new Response(transform.readable).text();
  const writer = transform.writable.getWriter();
  for (const chunk of chunks) await writer.write(Buffer.from(chunk));
  await writer.close();
  return output;
}

describe('anthropicUpstreamHeaders', () => {
  it('includes bearer and x-api-key', () => {
    expect(anthropicUpstreamHeaders('secret-key')).toMatchObject({
      Authorization: 'Bearer secret-key',
      'x-api-key': 'secret-key',
      'anthropic-version': '2023-06-01',
    });
  });

  it('adds stream accept header when requested', () => {
    expect(anthropicUpstreamHeaders('secret-key', true).Accept).toBe('text/event-stream');
  });

  it('uses Bearer only for generic OAuth without synthesized identity', () => {
    expect(anthropicUpstreamHeaders(
      'oauth-token',
      true,
      'oauth',
    )).toMatchObject({
      Authorization: 'Bearer oauth-token',
    });
    expect(anthropicUpstreamHeaders('oauth-token', true, 'oauth')).not.toHaveProperty('x-api-key');
    expect(anthropicUpstreamHeaders('oauth-token', true, 'oauth')).not.toHaveProperty('User-Agent');
  });

  it('omits authentication headers for anonymous requests', () => {
    const headers = anthropicUpstreamHeaders('', false, 'none', {
      authorization: 'Bearer configured-secret',
      'X-API-Key': 'configured-secret',
      Cookie: 'session=configured-secret',
      'Proxy-Authorization': 'Bearer configured-secret',
      'X-Auth-Token': 'configured-secret',
      'X-Client-Secret': 'configured-secret',
      'X-Credential-Id': 'configured-secret',
      'X-Auth': 'configured-secret',
      Authentication: 'configured-secret',
      'X-Auth-Key': 'configured-secret',
      XApiKey: 'configured-secret',
      ' X-Auth ': 'configured-secret',
      ' Authentication ': 'configured-secret',
      ' X-Auth-Key ': 'configured-secret',
      ' XApiKey ': 'configured-secret',
      'X-Custom': 'preserved',
    });

    for (const name of [
      'Authorization',
      'authorization',
      'x-api-key',
      'X-API-Key',
      'Cookie',
      'Proxy-Authorization',
      'X-Auth-Token',
      'X-Client-Secret',
      'X-Credential-Id',
      'X-Auth',
      'Authentication',
      'X-Auth-Key',
      'XApiKey',
      ' X-Auth ',
      ' Authentication ',
      ' X-Auth-Key ',
      ' XApiKey ',
    ]) {
      expect(headers).not.toHaveProperty(name);
    }
    expect(headers).toMatchObject({
      'Content-Type': 'application/json',
      'anthropic-version': '2023-06-01',
      'X-Custom': 'preserved',
    });
  });

  it('preserves configured provider headers for authenticated requests', () => {
    expect(anthropicUpstreamHeaders(
      'oauth-token',
      false,
      'oauth',
      { 'X-Plan': 'coding' },
    )).toMatchObject({
      Authorization: 'Bearer oauth-token',
      'X-Plan': 'coding',
    });
  });

  it('uses x-api-key only when template provenance proves that contract', () => {
    const headers = anthropicUpstreamHeaders(
      'secret-key',
      false,
      'api',
      undefined,
      undefined,
      ANTHROPIC_X_API_KEY_ONLY_AUTH_MODE,
    );
    expect(headers['x-api-key']).toBe('secret-key');
    expect(headers).not.toHaveProperty('Authorization');
  });

  it('emits configured betas and drops unproven client betas', () => {
    const headers = anthropicUpstreamHeaders(
      'secret-key',
      false,
      'api',
      { 'Anthropic-Beta': 'Cfg-A, Cfg-A' },
      {
        url: 'https://proxy.example/v1/messages',
        body: { model: 'claude-sonnet-4-6', messages: [] },
        clientBeta: ['untrusted-beta'],
        advertisedModelId: 'claude-sonnet-4-6',
      },
    );
    expect(headers['anthropic-beta']).toBe('Cfg-A');
  });
});

describe('anthropicSseModelRewrite', () => {
  const messageStart = 'event: message_start\n'
    + 'data: {"type":"message_start","message":{"model":"claude-real"}}\n\n';
  const textDelta = 'event: content_block_delta\n'
    + 'data: {"type":"content_block_delta","delta":{"text":"claude-real"}}\n\n';

  it('rewrites only message_start across chunk boundaries', async () => {
    const input = messageStart + textDelta;
    const split = input.indexOf('claude-real') + 5;
    const output = await collectTransform(
      anthropicSseModelRewrite('clodex:test:alias[1m]'),
      [input.slice(0, split), input.slice(split)],
    );
    expect(output).toContain('"model":"clodex:test:alias[1m]"');
    expect(output).toContain('"text":"claude-real"');
    expect(output.endsWith('\n\n')).toBe(true);
  });

  it('rewrites CR-only frames while preserving their separators', async () => {
    const input = (messageStart + textDelta).replaceAll('\n', '\r');
    const split = input.indexOf('claude-real') + 5;
    const output = await collectTransform(
      anthropicSseModelRewrite('clodex:test:alias[1m]'),
      [input.slice(0, split), input.slice(split)],
    );
    expect(output).toContain('"model":"clodex:test:alias[1m]"');
    expect(output).toContain('"text":"claude-real"');
    expect(output).not.toContain('\n');
    expect(output.endsWith('\r\r')).toBe(true);
  });

  it('preserves CRLF when the separator is split across chunks', async () => {
    const input = messageStart.replaceAll('\n', '\r\n');
    const split = input.indexOf('\r') + 1;
    const output = await collectTransform(
      anthropicSseModelRewrite('alias'),
      [input.slice(0, split), input.slice(split)],
    );
    expect(output).toBe(
      'event: message_start\r\n'
      + 'data: {"type":"message_start","message":{"model":"alias"}}\r\n\r\n',
    );
  });

  it('relays malformed message_start data unchanged', async () => {
    const malformed = 'data: {"type":"message_start","message":{oops\n\n';
    expect(await collectTransform(anthropicSseModelRewrite('alias'), [malformed])).toBe(malformed);
  });
});

describe('fetchWithOAuthRetry', () => {
  it('refreshes once on 401 and retries with the refreshed token', async () => {
    const refreshToken = vi.fn(async () => 'new-token');
    const cancel = vi.fn(async () => {});
    const request = vi.fn()
      .mockResolvedValueOnce({ status: 401, body: { cancel } })
      .mockResolvedValueOnce({ status: 200 });

    const result = await fetchWithOAuthRetry('old-token', request, refreshToken);

    expect(result.response.status).toBe(200);
    expect(result.apiKey).toBe('new-token');
    expect(result.refreshed).toBe(true);
    expect(refreshToken).toHaveBeenCalledWith('old-token');
    expect(request).toHaveBeenNthCalledWith(1, 'old-token');
    expect(request).toHaveBeenNthCalledWith(2, 'new-token');
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each([
    ['the rejected token', 'old-token'],
    ['no token', null],
  ])('does not retry when resolution returns %s', async (_label, resolved) => {
    const refreshToken = vi.fn(async () => resolved);
    const cancel = vi.fn(async () => {});
    const request = vi.fn().mockResolvedValue({ status: 401, body: { cancel } });

    const result = await fetchWithOAuthRetry('old-token', request, refreshToken);

    expect(result.response.status).toBe(401);
    expect(result.refreshed).toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('returns a second 401 without entering another refresh loop', async () => {
    const refreshToken = vi.fn(async () => 'new-token');
    const request = vi.fn().mockResolvedValue({ status: 401 });

    const result = await fetchWithOAuthRetry('old-token', request, refreshToken);

    expect(result.response.status).toBe(401);
    expect(result.apiKey).toBe('new-token');
    expect(result.refreshed).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
    expect(refreshToken).toHaveBeenCalledTimes(1);
  });
});

describe('relayAnthropicMessages policy boundary', () => {
  it('rechecks beta and auth policy on the OAuth retry', async () => {
    const transport = vi.fn()
      .mockResolvedValueOnce(new Response('{"error":true}', { status: 401 }))
      .mockResolvedValueOnce(new Response('{"type":"message"}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));
    stubTestGlobal('fetch', Object.assign(transport, { preconnect: fetch.preconnect }));
    const response = {
      writeHead: vi.fn(),
      end: vi.fn(),
      write: vi.fn(() => true),
      once: vi.fn(),
      destroy: vi.fn(),
    };

    await relayAnthropicMessages(
      // SAFETY: The test response implements the writer methods used by the relay.
      response as never,
      'https://proxy.example/v1/messages',
      { model: 'claude-sonnet-4-6', messages: [], tools: [{ name: 'later', defer_loading: true }] },
      'old-token',
      false,
      {
        authType: 'oauth',
        extraHeaders: { 'Anthropic-Beta': 'Configured-Beta' },
        capability: {
          clientBeta: ['advanced-tool-use-2025-11-20', 'untrusted-beta'],
          advertisedModelId: 'claude-sonnet-4-6',
        },
        refreshToken: async () => 'new-token',
      },
    );

    expect(transport).toHaveBeenCalledTimes(2);
    for (const [index, call] of transport.mock.calls.entries()) {
      const headers = new Headers(call[1]?.headers);
      expect(headers.get('anthropic-beta')).toBe('Configured-Beta,advanced-tool-use-2025-11-20');
      expect(headers.get('authorization')).toBe(`Bearer ${index === 0 ? 'old-token' : 'new-token'}`);
      expect(headers.has('x-api-key')).toBe(false);
      expect(call[1]).toMatchObject({ redirect: 'manual' });
    }
  });

  it('rejects an unsafe destination before fetch receives credentials', async () => {
    const transport = vi.fn();
    stubTestGlobal('fetch', Object.assign(transport, { preconnect: fetch.preconnect }));
    await expect(relayAnthropicMessages(
      // SAFETY: The unsafe destination is rejected before the writer is used.
      {} as never,
      'https://proxy.example/v1/messages?redirect=https://evil.example',
      { model: 'claude-sonnet-4-6', messages: [] },
      'secret',
      false,
    )).rejects.toThrow('Unsafe Anthropic credential destination');
    expect(transport).not.toHaveBeenCalled();
  });
});

describe('Anthropic response model echo', () => {
  it('rewrites only message_start while preserving chunked UTF-8 and CR framing', async () => {
    const event = 'event: message_start\rdata: {"type":"message_start","message":{"model":"upstream","content":"caf\u00e9"}}\r\r';
    const bytes = Buffer.from(event);
    const split = bytes.indexOf(Buffer.from('\u00e9')) + 1;
    const output = await collectTransform(
      anthropicSseModelRewrite('client-alias'),
      [bytes.subarray(0, split), bytes.subarray(split)],
    );

    expect(output).toContain('"model":"client-alias"');
    expect(output).not.toContain('\n');
    expect(output.split('\r')).toHaveLength(event.split('\r').length);
  });

  it('fails open for malformed SSE data', async () => {
    const malformed = 'data: {"type":"message_start","message":{oops\r\r';
    expect(await collectTransform(anthropicSseModelRewrite('client-alias'), [malformed]))
      .toBe(malformed);
  });

  it('rewrites JSON Message model and recalculates Content-Length', async () => {
    // SAFETY: The mock implements the fetch result contract exercised by the relay.
    const transport = vi.fn(async () => new Response(JSON.stringify({
      type: 'message', model: 'upstream', content: [],
    })));
    stubTestGlobal('fetch', Object.assign(transport, { preconnect: fetch.preconnect }));
    const chunks: string[] = [];
    let headers: Record<string, string> = {};
    const res = {
      headersSent: false, writableEnded: false, destroyed: false,
      writeHead: (_status: number, value: Record<string, string>) => { headers = value; return res; },
      setHeader: () => res,
      write: (chunk: string | Uint8Array) => { chunks.push(Buffer.from(chunk).toString()); return true; },
      end: (chunk?: string | Uint8Array) => { if (chunk) chunks.push(Buffer.from(chunk).toString()); return res; },
      destroy: () => res,
      once: () => res,
    };
    await relayAnthropicMessages(
      res,
      'https://upstream.test/v1/messages',
      { model: 'upstream', messages: [] },
      'key',
      false,
      { responseModelOverride: 'client-alias' },
    );
    const body = chunks.join('');
    expect(JSON.parse(body).model).toBe('client-alias');
    expect(headers['Content-Length']).toBe(String(Buffer.byteLength(body)));
  });
});
