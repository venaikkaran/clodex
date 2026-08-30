import { describe, expect, it, vi } from 'bun:test';
import {
  compactRequestPayload,
  compactResponsesWindow,
  OPENAI_COMPACTION_DEFAULT_THRESHOLD,
  OPENAI_COMPACTION_MAX_CONTEXT_RATIO,
  RESPONSES_COMPACT_TIMEOUT_MS,
  resolveOpenAiCompactionRearmThreshold,
  resolveOpenAiCompactionThreshold,
  resolveHybridOpenAiCompactionThreshold,
  resolveHybridRollingCompactionThreshold,
  ResponsesCompactionError,
  responsesCompactUrl,
  supportsOpenAiNativeCompactionRoute,
} from '../src/oauth/responses-compaction.js';

describe('Responses standalone compaction', () => {
  it('uses the OpenAI OAuth route capability, not a stale model allowlist', () => {
    const route = {
      providerId: 'openai-oauth',
      authType: 'oauth',
      modelFormat: 'openai',
      npm: '@ai-sdk/openai',
    };
    expect(supportsOpenAiNativeCompactionRoute(route)).toBe(true);
    expect(supportsOpenAiNativeCompactionRoute({ ...route, useResponsesLite: true })).toBe(true);
    expect(supportsOpenAiNativeCompactionRoute({ ...route, providerId: 'xai-oauth' })).toBe(false);
  });

  it('allows native compaction up to ten minutes by default', () => {
    expect(RESPONSES_COMPACT_TIMEOUT_MS).toBe(10 * 60_000);
  });

  it('defaults compatible GPT sessions to 350K and supports an explicit opt-out', () => {
    expect(resolveOpenAiCompactionThreshold(272_000, {}))
      .toBe(Math.floor(272_000 * OPENAI_COMPACTION_MAX_CONTEXT_RATIO));
    expect(resolveOpenAiCompactionThreshold(272_000, {
      CLODEX_OPENAI_COMPACTION: '0',
    })).toBeUndefined();
    expect(resolveOpenAiCompactionThreshold(272_000, {
      CLODEX_OPENAI_COMPACTION: 'true',
      CLODEX_OPENAI_COMPACT_THRESHOLD: '12345',
    })).toBe(12_345);
    expect(resolveOpenAiCompactionThreshold(128_000, {
      CLODEX_OPENAI_COMPACTION: 'true',
      CLODEX_OPENAI_COMPACT_THRESHOLD: '278000',
    })).toBe(115_200);
    expect(resolveOpenAiCompactionThreshold(1_000_000, {
      CLODEX_OPENAI_COMPACTION: 'true',
      CLODEX_OPENAI_COMPACT_THRESHOLD: '278000',
    })).toBe(278_000);
    expect(resolveOpenAiCompactionThreshold(undefined, {
      CLODEX_OPENAI_COMPACTION: 'true',
      CLODEX_OPENAI_COMPACT_THRESHOLD: '278000',
    })).toBe(278_000);
    expect(resolveOpenAiCompactionThreshold(272_000, {
      CLODEX_OPENAI_COMPACTION: 'true',
      CLODEX_OPENAI_COMPACT_THRESHOLD: 'not-a-token-count',
    })).toBe(Math.floor(272_000 * OPENAI_COMPACTION_MAX_CONTEXT_RATIO));
    expect(resolveOpenAiCompactionThreshold(272_000, {
      CLODEX_OPENAI_COMPACTION: 'true',
      CLODEX_OPENAI_COMPACT_THRESHOLD: '-1',
    })).toBe(Math.floor(272_000 * OPENAI_COMPACTION_MAX_CONTEXT_RATIO));
    expect(resolveOpenAiCompactionThreshold(272_000, {
      CLODEX_OPENAI_COMPACTION: 'true',
      CLODEX_OPENAI_COMPACT_THRESHOLD: '1.5',
    })).toBe(Math.floor(272_000 * OPENAI_COMPACTION_MAX_CONTEXT_RATIO));
    expect(resolveOpenAiCompactionThreshold(1_000_000, {}))
      .toBe(OPENAI_COMPACTION_DEFAULT_THRESHOLD);
    expect(resolveOpenAiCompactionThreshold(undefined, {
      CLODEX_OPENAI_COMPACTION: 'true',
    })).toBeUndefined();
  });

  it('rearms above an opaque post-compaction floor without crossing the hard window', () => {
    expect(resolveOpenAiCompactionRearmThreshold(350_000, 266_000, 1_000_000))
      .toBe(350_000);
    expect(resolveOpenAiCompactionRearmThreshold(350_000, 360_000, 1_000_000))
      .toBe(410_000);
    expect(resolveOpenAiCompactionRearmThreshold(100_000, 95_000, undefined))
      .toBe(111_000);
    expect(resolveOpenAiCompactionRearmThreshold(350_000, 990_000, 1_000_000))
      .toBe(999_999);
  });

  it('uses the Codex native threshold in Hybrid mode', () => {
    expect(resolveHybridOpenAiCompactionThreshold(272_000, {})).toBe(244_800);
    expect(resolveHybridOpenAiCompactionThreshold(828_400, {})).toBe(350_000);
    expect(resolveHybridOpenAiCompactionThreshold(272_000, {
      CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '50',
    })).toBe(244_800);
  });

  it('arms rolling Hybrid checkpoints by the OpenAI switch admission boundary', () => {
    const autoThreshold = resolveHybridOpenAiCompactionThreshold(272_000, {});
    expect(autoThreshold).toBe(244_800);
    expect(resolveHybridRollingCompactionThreshold(autoThreshold, 258_400)).toBe(226_400);
    expect(resolveHybridRollingCompactionThreshold(115_200, 258_400)).toBe(115_200);
    expect(resolveHybridRollingCompactionThreshold(autoThreshold, undefined)).toBe(autoThreshold);
  });

  it('targets /responses/compact for both canonical and provider-prefixed URLs', () => {
    expect(responsesCompactUrl('https://api.openai.com/v1/responses?stream=true'))
      .toBe('https://api.openai.com/v1/responses/compact');
    expect(responsesCompactUrl('https://api.openai.com/v1/responses/compact'))
      .toBe('https://api.openai.com/v1/responses/compact');
    expect(responsesCompactUrl('https://example.test/backend-api/codex'))
      .toBe('https://example.test/backend-api/codex/responses/compact');
  });

  it('sends the Codex compact fields, preserves the cache key, and returns canonical output', async () => {
    const compacted = [
      { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      { type: 'compaction', encrypted_content: 'opaque-summary' },
    ];
    const requestFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer test-token');
      expect(headers.get('openai-beta')).toBe('other-feature=v1');
      expect(headers.get('x-codex-beta-features'))
        .toBe('existing_feature,remote_compaction_v2');
      expect(headers.get('accept')).toBe('application/json');
      expect(headers.get('content-type')).toBe('application/json');
      expect(headers.has('content-length')).toBe(false);
      return new Response(JSON.stringify({
        output: compacted,
        usage: {
          input_tokens: 10_000,
          input_tokens_details: { cached_tokens: 9_500, cache_write_tokens: 400 },
          output_tokens: 100,
        },
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const payload = {
      model: 'gpt-5.6-sol',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
      instructions: 'Stable prefix.',
      tools: [{ type: 'function', name: 'Read' }],
      parallel_tool_calls: false,
      reasoning: { effort: 'medium' },
      service_tier: 'default',
      prompt_cache_key: 'stable-session-key',
      text: { verbosity: 'medium' },
      store: false,
      stream: true,
      previous_response_id: 'must-not-cross-compact-boundary',
    };

    const result = await compactResponsesWindow({
      requestUrl: 'https://chatgpt.com/backend-api/codex/responses',
      headers: {
        Authorization: 'Bearer test-token',
        'OpenAI-Beta': 'responses_websockets=2026-02-06, other-feature=v1',
        'X-Codex-Beta-Features': 'existing_feature',
        'Content-Length': '123',
      },
      payload,
      // SAFETY: The test fixture defines the asserted runtime shape.
      fetch: requestFetch as typeof fetch,
    });

    expect(requestFetch).toHaveBeenCalledOnce();
    expect(requestFetch.mock.calls[0]![0])
      .toBe('https://chatgpt.com/backend-api/codex/responses/compact');
    const body = JSON.parse(String(requestFetch.mock.calls[0]![1]?.body));
    expect(body).toEqual({
      model: 'gpt-5.6-sol',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
      instructions: 'Stable prefix.',
      tools: [{ type: 'function', name: 'Read' }],
      parallel_tool_calls: false,
      reasoning: { effort: 'medium' },
      service_tier: 'default',
      prompt_cache_key: 'stable-session-key',
      text: { verbosity: 'medium' },
    });
    expect(compactRequestPayload(payload)).toEqual(body);
    expect(result).toEqual({
      output: compacted,
      usage: {
        inputTokens: 10_000,
        cachedTokens: 9_500,
        cacheWriteTokens: 400,
        outputTokens: 100,
      },
    });
  });

  it('does not replay OAuth credentials or transcript data across a redirect', async () => {
    let compactRequests = 0;
    const redirectedRequests: Array<{ authorization: string | null; body: string }> = [];
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === '/redirect-target') {
          redirectedRequests.push({
            authorization: request.headers.get('authorization'),
            body: await request.text(),
          });
          return new Response(JSON.stringify({
            output: [{ type: 'compaction', encrypted_content: 'must-not-arrive' }],
          }), { headers: { 'content-type': 'application/json' } });
        }
        compactRequests += 1;
        return new Response(null, {
          status: 307,
          headers: { location: new URL('/redirect-target', request.url).toString() },
        });
      },
    });

    try {
      await expect(compactResponsesWindow({
        requestUrl: `http://127.0.0.1:${server.port}/v1/responses`,
        headers: { Authorization: 'Bearer secret-token' },
        payload: {
          model: 'gpt-5.6-sol',
          input: [{ role: 'user', content: 'private transcript' }],
        },
        timeoutMs: 1_000,
      })).rejects.toThrow('OpenAI compact transport failed');

      expect(compactRequests).toBe(1);
      expect(redirectedRequests).toEqual([]);
    } finally {
      server.stop(true);
    }
  });

  it.each(['compaction', 'compaction_summary'] as const)(
    'accepts a remote_compaction_v2 %s item with opaque state',
    async type => {
      const output = [{ type, encrypted_content: `opaque-${type}` }];
      const result = await compactResponsesWindow({
        requestUrl: 'https://example.test/responses',
        headers: {},
        payload: { model: 'gpt-5.6-sol', input: [] },
        fetch: async () => new Response(JSON.stringify({ output }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      });

      expect(result.output).toEqual(output);
    },
  );

  it.each([
    [],
    [{ type: 'message', role: 'assistant', content: [] }],
    [{ type: 'compaction', encrypted_content: '' }],
    [{ type: 'compaction_summary' }],
  ])('rejects a successful response without canonical opaque state', async output => {
    // SAFETY: This fixture expects the endpoint boundary to throw its domain error.
    const error = await compactResponsesWindow({
      requestUrl: 'https://example.test/responses',
      headers: {},
      payload: { model: 'gpt-5.6-sol', input: [] },
      fetch: async () => new Response(JSON.stringify({ output }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    }).catch(value => value as ResponsesCompactionError);

    expect(error).toBeInstanceOf(ResponsesCompactionError);
    expect(error).toMatchObject({ statusCode: 200, failureClass: 'invalid_response' });
  });

  it('fails without exposing an upstream error message', async () => {
    const requestFetch = vi.fn(async () => new Response(JSON.stringify({
      error: { message: 'sensitive upstream detail' },
    }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    }));

    let thrown: unknown;
    try {
      await compactResponsesWindow({
        requestUrl: 'https://example.test/responses',
        headers: {},
        payload: { model: 'gpt-5.6-sol', input: [] },
        // SAFETY: The test fixture defines the asserted runtime shape.
        fetch: requestFetch as typeof fetch,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ResponsesCompactionError);
    // SAFETY: The test fixture defines the asserted runtime shape.
    expect((thrown as ResponsesCompactionError).statusCode).toBe(400);
    expect(String(thrown)).not.toContain('sensitive upstream detail');
    expect(String(thrown)).toMatch(/error [0-9a-f]{16}/);
  });

  it('classifies a structured context rejection without logging provider prose', async () => {
    const requestFetch = vi.fn(async () => new Response(JSON.stringify({
      error: {
        type: 'invalid_request_error',
        code: 'context_length_exceeded',
        message: 'sensitive prompt detail exceeds maximum context length',
      },
      usage: {
        input_tokens: 140_713,
        input_tokens_details: { cached_tokens: 100_000 },
        output_tokens: 0,
      },
    }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    }));

    // SAFETY: The caught value is the expected domain error for this fixture.
    const error = await compactResponsesWindow({
      requestUrl: 'https://example.test/responses',
      headers: {},
      payload: { model: 'gpt-5.4', input: [] },
      // SAFETY: The test fixture defines the asserted runtime shape.
      fetch: requestFetch as typeof fetch,
    }).catch(value => value as ResponsesCompactionError);

    expect(error).toBeInstanceOf(ResponsesCompactionError);
    expect(error).toMatchObject({
      statusCode: 400,
      failureClass: 'context_length',
      errorCode: 'context_length_exceeded',
      errorType: 'invalid_request_error',
      usage: {
        inputTokens: 140_713,
        cachedTokens: 100_000,
        outputTokens: 0,
      },
    });
    expect(String(error)).not.toContain('sensitive prompt detail');
  });

  it('aborts a compact request at its own bounded timeout', async () => {
    const requestFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => (
      await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      })
    ));

    await expect(compactResponsesWindow({
      requestUrl: 'https://example.test/responses',
      headers: {},
      payload: { model: 'gpt-5.6-sol', input: [] },
      // SAFETY: The test fixture defines the asserted runtime shape.
      fetch: requestFetch as typeof fetch,
      timeoutMs: 5,
    })).rejects.toThrow(/compaction exceeded/);
  });
});
