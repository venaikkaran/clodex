import { afterEach, describe, expect, it, vi } from 'bun:test';
import { fetchWithoutRedirects, RedirectBlockedError } from '../src/redirect-policy.js';
import {
  canonicalAnthropicBaseUrl,
  canonicalOpenAiBaseUrl,
} from '../src/registry/url-security.js';
import { restoreTestGlobals, stubTestGlobal } from './test-helpers.js';

afterEach(() => restoreTestGlobals());

describe('credential destination policy', () => {
  it('rejects ambiguous or secret-bearing Anthropic destinations', () => {
    for (const url of [
      'http://api.anthropic.com',
      'https://user@example.test',
      'https://example.test/path?next=https://evil.test',
      'https://example.test/path#fragment',
      'https:\\example.test\\path',
    ]) {
      expect(canonicalAnthropicBaseUrl(url)).toBeNull();
    }
    expect(canonicalAnthropicBaseUrl('HTTPS://Example.Test:443/v1/')).toBe('https://example.test');
  });

  it('keeps loopback HTTP support but rejects non-loopback Anthropic plaintext', () => {
    expect(canonicalOpenAiBaseUrl('http://127.0.0.1:11434/v1/')).toBe('http://127.0.0.1:11434/v1');
    expect(canonicalAnthropicBaseUrl('http://127.0.0.1:11434/v1')).toBe('http://127.0.0.1:11434');
    expect(canonicalAnthropicBaseUrl('http://provider.example/v1')).toBeNull();
  });

  it('blocks redirects before fetch can replay credential-bearing requests', async () => {
    const cancel = vi.fn(async () => {});
    const transport = vi.fn(async () => ({
      status: 307,
      body: { cancel },
    }));
    stubTestGlobal('fetch', Object.assign(transport, { preconnect: fetch.preconnect }));

    await expect(fetchWithoutRedirects('https://provider.example/v1/messages', {
      method: 'POST',
      headers: { Authorization: 'Bearer secret' },
      body: '{}',
    })).rejects.toBeInstanceOf(RedirectBlockedError);

    expect(transport).toHaveBeenCalledOnce();
    expect(transport.mock.calls[0]?.[1]).toMatchObject({ redirect: 'manual' });
    expect(cancel).toHaveBeenCalledOnce();
  });
});
