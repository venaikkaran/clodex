// tests/upstream-forward.test.ts
import { afterEach, describe, it, expect, vi } from 'bun:test';
import {
  anthropicUpstreamHeaders,
  fetchWithOAuthRetry,
  relayAnthropicMessages,
} from '../src/transport/upstream-forward.js';
import { ANTHROPIC_X_API_KEY_ONLY_AUTH_MODE } from '../src/anthropic-auth-mode.js';
import { restoreTestGlobals, stubTestGlobal } from './test-helpers.js';

afterEach(() => restoreTestGlobals());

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
