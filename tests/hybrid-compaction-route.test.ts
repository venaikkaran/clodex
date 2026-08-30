import { createHash, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'bun:test';
import { CODEX_RESPONSES_LITE_WS_URL } from '../src/constants.js';
import { getResponsesCheckpointsPath } from '../src/config/paths.js';
import { readableConversationHashes } from '../src/oauth/responses-websocket/continuation.js';
import { openAiCompactionCheckpointKeys } from '../src/oauth/responses-compaction-compatibility.js';
import {
  saveStoredResponsesCheckpoint,
  type StoredResponsesCheckpoint,
} from '../src/oauth/responses-checkpoint-store.js';
import {
  HybridCompactionError,
  isHybridCompactionFallbackEligible,
  startProxyCatalog,
  type ProxyRoute,
} from '../src/proxy/index.js';

const handles: Array<Awaited<ReturnType<typeof startProxyCatalog>>> = [];

afterEach(async () => {
  await Promise.all(handles.splice(0).map(handle => handle.close()));
});

const claude: ProxyRoute = {
  aliasId: 'fable',
  realModelId: 'claude-fable-5',
  displayName: 'Fable',
  upstreamUrl: 'https://api.anthropic.com',
  apiKey: 'anthropic-token',
  modelFormat: 'anthropic',
  providerId: 'anthropic',
  authType: 'oauth',
};

function openAi(aliasId: string, realModelId: string): ProxyRoute {
  return {
    aliasId,
    realModelId,
    displayName: aliasId,
    upstreamUrl: 'https://chatgpt.com/backend-api/codex/responses',
    apiKey: 'openai-token',
    modelFormat: 'openai',
    npm: '@ai-sdk/openai',
    providerId: 'openai-oauth',
    authType: 'oauth',
  };
}

const openAiRoutes = [
  openAi('sol', 'gpt-5.6-sol'),
  openAi('terra', 'gpt-5.6-terra'),
  openAi('luna', 'gpt-5.6-luna'),
];

function compactRequest(activeModelId: string) {
  return {
    body: {
      model: activeModelId,
      max_tokens: 1024,
      messages: [{ role: 'user' as const, content: 'compact this' }],
    },
    activeModelId,
    launchTicket: 'ticket',
  };
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function rollingRequest(effort = 'high') {
  return {
    body: {
      model: 'fable',
      max_tokens: 1024,
      messages: [{ role: 'user' as const, content: 'compact this' }],
      output_config: { effort },
    },
    activeModelId: 'fable',
    launchTicket: 'ticket',
    claudeSessionId: randomUUID(),
  };
}

function saveStickyTerra(
  request: ReturnType<typeof rollingRequest>,
  overrides: Partial<StoredResponsesCheckpoint> = {},
): void {
  const checkpoint: StoredResponsesCheckpoint = {
    version: 4,
    retention: 'shadow',
    checkpointKey: openAiCompactionCheckpointKeys({
      accountId: 'account-a',
      endpoint: CODEX_RESPONSES_LITE_WS_URL,
      modelId: 'gpt-5.6-terra',
      resolvedEffort: 'high',
      compHash: 'family-56',
    }, request.claudeSessionId)[0]!,
    lineageKey: randomUUID(),
    requestInputHashes: ['1'.repeat(16)],
    requestInputKinds: ['user'],
    expectedAssistantHashes: [],
    expectedAssistantKinds: [],
    compactedInput: [{ type: 'compaction', encrypted_content: 'opaque' }],
    lastUsedAt: Date.now(),
    nativeModelId: 'gpt-5.6-terra',
    nativeAccountHash: hash('account-a'),
    nativeEndpointHash: hash(CODEX_RESPONSES_LITE_WS_URL),
    nativeEffort: 'high',
    nativeCompHash: 'family-56',
    sourceSessionHash: hash(request.claudeSessionId),
    sourceMessageHashes: readableConversationHashes(request.body.messages),
    ...overrides,
  };
  expect(saveStoredResponsesCheckpoint(
    getResponsesCheckpointsPath(),
    checkpoint,
    16,
    256,
  )).toMatchObject({ ok: true });
}

function identityRoute(route: ProxyRoute): ProxyRoute {
  return {
    ...route,
    oauthAccountId: 'account-a',
    compHash: 'family-56',
    contextWindow: 258_400,
    rawContextWindow: 272_000,
  };
}

describe('Hybrid hidden OpenAI route', () => {
  for (const expected of openAiRoutes) {
    it(`uses the exact ${expected.aliasId} route for active ${expected.aliasId}`, async () => {
      let selected: ProxyRoute | undefined;
      const handle = await startProxyCatalog(
        [claude, ...openAiRoutes],
        claude.aliasId,
        false,
        undefined,
        undefined,
        undefined,
        [],
        async route => {
          selected = route;
          throw new Error('stop after route selection');
        },
      );
      handles.push(handle);

      await expect(handle.compactForHybrid!(compactRequest(expected.aliasId)))
        .rejects.toThrow('stop after route selection');
      expect(selected).toBe(expected);
    });
  }

  it('fails instead of substituting Terra when the exact Sol route is missing', async () => {
    let selected: ProxyRoute | undefined;
    const handle = await startProxyCatalog(
      [claude, openAiRoutes[1]!, openAiRoutes[2]!],
      claude.aliasId,
      false,
      undefined,
      undefined,
      undefined,
      [],
      async route => {
        selected = route;
        return route;
      },
    );
    handles.push(handle);

    await expect(handle.compactForHybrid!(compactRequest('sol'))).rejects.toThrow(
      'Hybrid compaction model sol is not enabled',
    );
    expect(selected).toBeUndefined();
  });

  it('keeps a compatible sticky fallback and resolves its managed route once', async () => {
    const request = rollingRequest();
    saveStickyTerra(request);
    const selected: string[] = [];
    const handle = await startProxyCatalog(
      [claude, ...openAiRoutes.map(identityRoute)],
      claude.aliasId,
      false,
      undefined,
      undefined,
      undefined,
      [],
      async route => {
        selected.push(route.aliasId);
        return route;
      },
    );
    handles.push(handle);

    await expect(handle.ensureHybridCheckpoint!(request)).resolves.toEqual({
      status: 'not-needed',
    });
    expect(selected).toEqual(['sol', 'terra']);
  });

  for (const [name, requestEffort, shadowOverrides, routeOverrides] of [
    ['account', 'high', {}, { oauthAccountId: 'account-b' }],
    ['endpoint', 'high', { nativeEndpointHash: hash('wss://example.test/responses') }, {}],
    ['comp_hash', 'high', {}, { compHash: 'family-57' }],
    ['effort', 'xhigh', {}, {}],
  ] as const) {
    it(`resets to the policy head when the ${name} identity changes`, async () => {
      const request = rollingRequest(requestEffort);
      saveStickyTerra(request, shadowOverrides);
      const selected: string[] = [];
      const handle = await startProxyCatalog(
        [claude, ...openAiRoutes.map(identityRoute)],
        claude.aliasId,
        false,
        undefined,
        undefined,
        undefined,
        [],
        async route => {
          selected.push(route.aliasId);
          return { ...route, ...routeOverrides };
        },
      );
      handles.push(handle);

      await expect(handle.ensureHybridCheckpoint!(request)).resolves.toEqual({
        status: 'not-needed',
      });
      expect(selected).toEqual(['sol', 'terra']);
    });
  }
});

describe('Hybrid native fallback classifier', () => {
  for (const identifier of [
    'model_not_found',
    'model_unavailable',
    'unsupported_model',
    'model_not_supported',
    'capacity_unavailable',
    'overloaded',
    'overloaded_error',
  ]) {
    it(`permits the typed ${identifier} failure`, () => {
      expect(isHybridCompactionFallbackEligible(
        new HybridCompactionError('unavailable', 400, identifier),
      )).toBeTrue();
      expect(isHybridCompactionFallbackEligible(
        new HybridCompactionError('unavailable', 400, undefined, identifier.toUpperCase()),
      )).toBeTrue();
    });
  }

  for (const [name, error] of [
    ['authentication', new HybridCompactionError('auth', 401, 'invalid_api_key')],
    ['rate limiting', new HybridCompactionError('rate limit', 429, 'rate_limit_exceeded')],
    ['generic server', new HybridCompactionError('server', 500, 'internal_server_error')],
    ['timeout', new HybridCompactionError('timeout', 408, 'request_timeout')],
    ['context length', new HybridCompactionError('context', 400, 'context_length_exceeded')],
    ['untyped overload status', new HybridCompactionError('server', 503)],
    ['ordinary error', new Error('network failure')],
  ] as const) {
    it(`rejects ${name} failures`, () => {
      expect(isHybridCompactionFallbackEligible(error)).toBeFalse();
    });
  }
});
