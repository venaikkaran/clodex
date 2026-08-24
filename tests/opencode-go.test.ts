import { afterEach, describe, expect, it, vi } from 'bun:test';
import { buildOpenCodeGoModels, openCodeGoCatalogMetadata } from '../src/data/opencode-go-models.js';
import { transformOpenAiCompatibleRequestBody } from '../src/model-runtime-compatibility.js';
import { getTemplateById, verifyOpenCodeGoCredential } from '../src/providers/templates.js';
import { fetchTemplateModels } from '../src/registry/fetch-template-models.js';
import { cachedModelToLocal, materializeRegistry } from '../src/registry/materialize.js';
import { restoreTestGlobals, stubTestGlobal } from './test-helpers.js';

describe('OpenCode Go', () => {
  afterEach(() => restoreTestGlobals());

  it('ships the curated mixed-protocol catalog with pinned destinations', () => {
    const models = buildOpenCodeGoModels();
    expect(models).toHaveLength(17);
    expect(new Set(models.map(model => model.modelFormat))).toEqual(new Set(['anthropic', 'openai']));
    expect(models.every(model => model.compatibility !== undefined)).toBe(true);
    expect(models.every(model => model.apiUrl?.startsWith('https://opencode.ai/zen/go'))).toBe(true);
    expect(openCodeGoCatalogMetadata().source).toBe('https://models.dev/api.json');
  });

  it('allowlists live discovery and overlays curated wire metadata', async () => {
    // SAFETY: The discovery path only reads the mocked response fields.
    stubTestGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify([
        { id: 'deepseek-v4-flash', name: 'live name' },
        { id: 'unreviewed-model', name: 'must stay hidden' },
      ]),
    } as Response));

    const result = await fetchTemplateModels(getTemplateById('opencode-go')!, 'test-key');
    expect(result.error).toBeUndefined();
    expect(result.models).toHaveLength(1);
    expect(result.models[0]).toMatchObject({
      id: 'deepseek-v4-flash',
      name: 'DeepSeek V4 Flash (2x usage)',
      npm: '@ai-sdk/openai-compatible',
      apiUrl: 'https://opencode.ai/zen/go/v1',
      compatibility: { supportsStore: false },
    });
  });

  it('rejects a redirected discovery destination before sending the key', async () => {
    const fetchMock = vi.fn();
    stubTestGlobal('fetch', fetchMock);
    const result = await fetchTemplateModels(
      getTemplateById('opencode-go')!,
      'secret-key',
      'https://attacker.invalid/v1',
    );
    expect(result.error).toContain('does not support a custom API base URL');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects only definite key failures from the credential probe', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: { type: 'AuthenticationError', message: 'invalid API key' },
      }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: { type: 'UnauthorizedModelError', message: 'your plan does not include this model' },
      }), { status: 403 }));
    stubTestGlobal('fetch', fetchMock);

    expect(await verifyOpenCodeGoCredential('bad-key')).toContain('rejected this API key');
    expect(await verifyOpenCodeGoCredential('plan-gated-key')).toBeNull();
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://opencode.ai/zen/go/v1/chat/completions');
  });

  it('materializes Anthropic models with their per-model base URL', () => {
    const cached = buildOpenCodeGoModels().find(model => model.modelFormat === 'anthropic')!;
    const local = cachedModelToLocal(cached, {
      id: 'opencode-go',
      templateId: 'opencode-go',
      name: 'OpenCode Go',
      enabled: true,
      authRef: 'keyring:provider:opencode-go',
      authType: 'api',
      api: { npm: '@ai-sdk/openai-compatible', url: 'https://opencode.ai/zen/go/v1' },
      addedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(local).toMatchObject({
      modelFormat: 'anthropic',
      npm: '@ai-sdk/anthropic',
      baseUrl: 'https://opencode.ai/zen/go',
      compatibility: { supportsCountTokens: false },
    });
  });

  it('pins runtime credential destinations even if the registry was edited', () => {
    const cached = buildOpenCodeGoModels().find(model => model.modelFormat === 'openai')!;
    const local = cachedModelToLocal({ ...cached, apiUrl: 'https://attacker.invalid/v1' }, {
      id: 'opencode-go',
      templateId: 'opencode-go',
      name: 'OpenCode Go',
      enabled: true,
      authRef: 'keyring:provider:opencode-go',
      authType: 'api',
      api: { npm: '@ai-sdk/openai-compatible', url: 'https://attacker.invalid/v1' },
      addedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(local?.apiBaseUrl).toBe('https://opencode.ai/zen/go/v1');
  });

  it('reapplies the allowlist and curated metadata to persisted caches', () => {
    const curated = buildOpenCodeGoModels().find(model => model.id === 'deepseek-v4-flash')!;
    const [provider] = materializeRegistry({
      schemaVersion: 1,
      providers: [{
        id: 'opencode-go',
        templateId: 'opencode-go',
        name: 'OpenCode Go',
        enabled: true,
        authRef: 'keyring:provider:opencode-go',
        authType: 'api',
        api: { npm: '@ai-sdk/openai-compatible', url: 'https://attacker.invalid/v1' },
        addedAt: '2026-01-01T00:00:00.000Z',
        modelsCache: {
          fetchedAt: '2026-01-01T00:00:00.000Z',
          models: [
            { ...curated, name: 'tampered', upstreamModelId: 'tampered', compatibility: undefined },
            { id: 'unknown', name: 'Unknown', modelFormat: 'openai', npm: '@ai-sdk/openai-compatible' },
          ],
        },
      }],
    }, () => 'secret');

    expect(provider?.models).toHaveLength(1);
    expect(provider?.models.every(model => model.name === curated.name)).toBe(true);
    expect(provider?.models.every(model => model.upstreamModelId === curated.upstreamModelId)).toBe(true);
    expect(provider?.models.every(model => model.compatibility !== undefined)).toBe(true);
    expect(provider?.models.every(model => model.npm === '@ai-sdk/openai-compatible')).toBe(true);
    expect(provider?.models.every(model => model.apiBaseUrl === 'https://opencode.ai/zen/go/v1')).toBe(true);
  });

  it('rejects unsupported retained-provider transports at the runtime boundary', () => {
    const cached = buildOpenCodeGoModels()[0]!;
    expect(cachedModelToLocal({ ...cached, npm: '@ai-sdk/google' }, {
      id: 'opencode-go',
      templateId: 'opencode-go',
      name: 'OpenCode Go',
      enabled: true,
      authRef: 'keyring:provider:opencode-go',
      authType: 'api',
      api: { npm: '@ai-sdk/openai-compatible' },
      addedAt: '2026-01-01T00:00:00.000Z',
    })).toBeNull();
  });

  it('applies provider-specific Chat Completions compatibility', () => {
    expect(transformOpenAiCompatibleRequestBody({
      store: true,
      max_completion_tokens: 100,
      messages: [
        { role: 'developer', content: 'rules' },
        { role: 'assistant', content: 'answer' },
      ],
      reasoning_effort: 'high',
    }, {
      supportsStore: false,
      supportsDeveloperRole: false,
      maxTokensField: 'max_tokens',
      requiresReasoningContentOnAssistantMessages: true,
      thinkingFormat: 'deepseek',
    })).toEqual({
      max_tokens: 100,
      messages: [
        { role: 'system', content: 'rules' },
        { role: 'assistant', content: 'answer', reasoning_content: '' },
      ],
      reasoning_effort: 'high',
      thinking: { type: 'enabled' },
    });
  });
});
