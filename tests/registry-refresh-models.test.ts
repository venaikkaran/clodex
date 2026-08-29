import { describe, it, expect, vi, beforeEach, afterEach } from 'bun:test';
import { refreshProviderModels } from '../src/registry/refresh-models.js';
import * as io from '../src/registry/io.js';
import type { ProviderRegistry } from '../src/registry/types.js';
import { asMocked } from './test-helpers.js';

vi.mock('../src/registry/io.js', () => ({
  loadRegistry: vi.fn(),
  loadRegistryStrict: vi.fn(),
  saveRegistry: vi.fn(),
}));

vi.mock('../src/registry/pricing.js', () => ({
  loadPricingCache: vi.fn(),
  enrichModelsWithPricing: vi.fn((models) => models),
  enrichPricingAsync: vi.fn(),
  pricingPlatformForProvider: vi.fn(),
  buildPricingIndex: vi.fn(),
}));

describe('registry/refresh-models', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    global.fetch = vi.fn();
    vi.clearAllMocks();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe('refreshProviderModels (OpenAI OAuth 3-tier fetch)', () => {
    it('Tier 1: uses Codex endpoint if available', async () => {
      const mockRegistry: ProviderRegistry = {
        version: 1,
        providers: [{
          id: 'openai-oauth',
          templateId: 'openai',
          name: 'OpenAI (ChatGPT)',
          enabled: true,
          authRef: 'keyring',
          authType: 'oauth',
          api: {},
        }],
      };
      asMocked(io.loadRegistryStrict).mockReturnValue(mockRegistry);

      // Codex endpoint returns valid models
      // SAFETY: The test fixture defines the asserted runtime shape.
      asMocked(global.fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          models: [{ slug: 'gpt-4', title: 'GPT-4' }]
        }),
      } as Response);

      const result = await refreshProviderModels('openai-oauth', 'mock_token', mockRegistry);

      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(global.fetch).toHaveBeenCalledWith(
        'https://chatgpt.com/backend-api/codex/models?client_version=0.150.1',
        expect.objectContaining({ redirect: 'manual' }),
      );
      
      expect(result.ok).toBe(true);
      expect(result.modelCount).toBe(1);
      
      // SAFETY: The test fixture defines the asserted runtime shape.
      const savedRegistry = asMocked(io.saveRegistry).mock.calls[0]?.[0] as ProviderRegistry;
      const models = savedRegistry.providers[0]?.modelsCache?.models;
      expect(models?.[0]?.id).toBe('gpt-4');
    });

    it('Tier 2: falls back to general endpoint and filters unsupported if Codex fails', async () => {
      const mockRegistry: ProviderRegistry = {
        version: 1,
        providers: [{
          id: 'openai-oauth',
          templateId: 'openai', // legacy template id, same logic
          name: 'OpenAI',
          enabled: true,
          authRef: 'keyring',
          authType: 'oauth',
          api: {},
        }],
      };
      asMocked(io.loadRegistryStrict).mockReturnValue(mockRegistry);

      // 1. Codex endpoint 404s
      // SAFETY: The test fixture defines the asserted runtime shape.
      asMocked(global.fetch).mockResolvedValueOnce({
        ok: false,
        status: 404,
      } as Response);

      // 2. General endpoint returns models, including unsupported ones
      // SAFETY: The test fixture defines the asserted runtime shape.
      asMocked(global.fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          models: [
            { slug: 'gpt-4', title: 'GPT-4' },
            { slug: 'gpt-5.5-fast', title: 'GPT-5.5-fast' } // unsupported
          ]
        }),
      } as Response);

      const result = await refreshProviderModels('openai-oauth', 'mock_token', mockRegistry);

      expect(global.fetch).toHaveBeenCalledTimes(2);
      expect(global.fetch).toHaveBeenNthCalledWith(2, 'https://chatgpt.com/backend-api/models', expect.anything());
      // SAFETY: The test fixture defines the asserted runtime shape.
      const savedRegistry = asMocked(io.saveRegistry).mock.calls[0]?.[0] as ProviderRegistry;
      const models = savedRegistry.providers[0]?.modelsCache?.models;
      console.log('MODELS RETURNED:', models);
      
      expect(result.ok).toBe(true);
      expect(result.modelCount).toBe(1); // the gizmo model is filtered out
      expect(models?.length).toBe(1);
      expect(models?.[0]?.id).toBe('gpt-4');
    });

    it('Tier 3: falls back to static seed if both endpoints fail', async () => {
      const mockRegistry: ProviderRegistry = {
        version: 1,
        providers: [{
          id: 'openai-oauth',
          templateId: 'openai',
          name: 'OpenAI',
          enabled: true,
          authRef: 'keyring',
          authType: 'oauth',
          api: {},
        }],
      };
      asMocked(io.loadRegistryStrict).mockReturnValue(mockRegistry);

      // Both endpoints fail
      // SAFETY: The test fixture defines the asserted runtime shape.
      asMocked(global.fetch).mockResolvedValue({
        ok: false,
        status: 500,
      } as Response);

      const result = await refreshProviderModels('openai-oauth', 'mock_token', mockRegistry);

      expect(global.fetch).toHaveBeenCalledTimes(2);
      expect(result.ok).toBe(true);
      expect(result.modelCount).toBeGreaterThan(0); // static seed models
    });

    it('Tier 3: keeps existing cached models instead of overwriting with the static seed', async () => {
      const mockRegistry: ProviderRegistry = {
        version: 1,
        providers: [{
          id: 'openai-oauth',
          templateId: 'openai',
          name: 'OpenAI',
          enabled: true,
          authRef: 'keyring',
          authType: 'oauth',
          api: {},
          modelsCache: {
            models: [{
              id: 'gpt-5.6-sol',
              name: 'GPT-5.6 Sol',
              upstreamModelId: 'gpt-5.6-sol',
              family: 'gpt',
              brand: 'GPT',
              contextWindow: 1_000_000,
              modelFormat: 'openai',
              npm: '@ai-sdk/openai',
              reasoning: true,
            }],
            fetchedAt: Date.now(),
          },
        }],
      };
      asMocked(io.loadRegistryStrict).mockReturnValue(mockRegistry);

      // Both live endpoints fail — would normally fall back to the static seed.
      // SAFETY: The test fixture defines the asserted runtime shape.
      asMocked(global.fetch).mockResolvedValue({
        ok: false,
        status: 500,
      } as Response);

      const result = await refreshProviderModels('openai-oauth', 'mock_token', mockRegistry);

      expect(result.ok).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.modelCount).toBe(1);
      // The previously cached gpt-5.6-sol model must survive — not overwritten by the
      // older static seed list, and saveRegistry must not have been called.
      expect(io.saveRegistry).not.toHaveBeenCalled();
      expect(mockRegistry.providers[0]?.modelsCache?.models[0]?.id).toBe('gpt-5.6-sol');
    });

    it('captures compaction and Responses-Lite metadata from the live Codex endpoint', async () => {
      const mockRegistry: ProviderRegistry = {
        version: 1,
        providers: [{
          id: 'openai-oauth',
          templateId: 'openai',
          name: 'OpenAI (ChatGPT)',
          enabled: true,
          authRef: 'keyring',
          authType: 'oauth',
          api: {},
        }],
      };
      asMocked(io.loadRegistryStrict).mockReturnValue(mockRegistry);

      // SAFETY: The test fixture defines the asserted runtime shape.
      asMocked(global.fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          models: [
            {
              slug: 'gpt-5.6-luna',
              title: 'GPT-5.6 Luna',
              context_window: 272_000,
              use_responses_lite: true,
              comp_hash: 'family-56',
            },
            {
              slug: 'gpt-5.6-sol',
              title: 'GPT-5.6 Sol',
              context_window: 272_000,
              max_context_window: 1_100_000,
              effective_context_window_percent: 90,
              max_output_tokens: 64_000,
              compHash: 'family-56',
            },
            { slug: 'gpt-5.6-terra', title: 'GPT-5.6 Terra', context_window: 272_000 },
          ],
        }),
      } as Response);

      await refreshProviderModels('openai-oauth', 'mock_token', mockRegistry);

      // SAFETY: The test fixture defines the asserted runtime shape.
      const savedRegistry = asMocked(io.saveRegistry).mock.calls[0]?.[0] as ProviderRegistry;
      const models = savedRegistry.providers[0]?.modelsCache?.models ?? [];
      const luna = models.find(m => m.id === 'gpt-5.6-luna');
      const sol = models.find(m => m.id === 'gpt-5.6-sol');
      const terra = models.find(m => m.id === 'gpt-5.6-terra');
      expect(luna?.useResponsesLite).toBe(true);
      expect(luna?.compHash).toBe('family-56');
      expect(luna?.contextWindow).toBe(272_000);
      expect(luna?.maxContextWindow).toBe(872_000);
      expect(sol).toMatchObject({
        contextWindow: 272_000,
        maxContextWindow: 1_100_000,
        effectiveContextPercent: 90,
        maxOutputTokens: 64_000,
        pricingBoundary: 272_000,
        compHash: 'family-56',
      });
      expect(terra?.contextWindow).toBe(272_000);
      expect(terra?.maxContextWindow).toBe(872_000);
      expect(sol?.useResponsesLite).toBe(true);
      expect(terra?.useResponsesLite).toBe(true);
    });

    it('Tier 3: static seed carries GPT-5.6 Responses-Lite flags during an outage', async () => {
      const mockRegistry: ProviderRegistry = {
        version: 1,
        providers: [{
          id: 'openai-oauth',
          templateId: 'openai',
          name: 'OpenAI',
          enabled: true,
          authRef: 'keyring',
          authType: 'oauth',
          api: {},
        }],
      };
      asMocked(io.loadRegistryStrict).mockReturnValue(mockRegistry);

      // Both live endpoints fail → static seed.
      // SAFETY: The test fixture defines the asserted runtime shape.
      asMocked(global.fetch).mockResolvedValue({ ok: false, status: 500 } as Response);

      await refreshProviderModels('openai-oauth', 'mock_token', mockRegistry);

      // SAFETY: The test fixture defines the asserted runtime shape.
      const savedRegistry = asMocked(io.saveRegistry).mock.calls[0]?.[0] as ProviderRegistry;
      const models = savedRegistry.providers[0]?.modelsCache?.models ?? [];
      const luna = models.find(m => m.id === 'gpt-5.6-luna');
      expect(luna?.contextWindow).toBe(272_000);
      expect(luna?.maxContextWindow).toBe(872_000);
      expect(luna?.useResponsesLite).toBe(true);
      expect(models.find(m => m.id === 'gpt-5.6-sol')?.useResponsesLite).toBe(true);
      expect(models.find(m => m.id === 'gpt-5.6-terra')?.useResponsesLite).toBe(true);
    });

    it('returns error if OAuth token is missing', async () => {
      const mockRegistry: ProviderRegistry = {
        version: 1,
        providers: [{
          id: 'openai-oauth',
          templateId: 'openai-oauth',
          name: 'OpenAI',
          enabled: true,
          authRef: 'keyring',
          authType: 'oauth',
          api: {},
        }],
      };

      const result = await refreshProviderModels('openai-oauth', null, mockRegistry);
      expect(result.ok).toBe(false);
      expect(result.reason).toContain('OAuth token not available');
    });
  });

    });
