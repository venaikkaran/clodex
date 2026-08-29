import { afterEach, describe, expect, it } from 'bun:test';
import { buildOpenAiOAuthModels } from '../src/data/openai-oauth-models.js';
import {
  parseContextStop,
  pricingBoundaryWarning,
  primeSavedContextStops,
  resolveContextStop,
} from '../src/models/context-modes.js';
import { cachedModelToLocal, projectProviderCachedModels } from '../src/registry/materialize.js';
import { resolveOpenAiCompactionThreshold } from '../src/oauth/responses-compaction.js';
import type { RegistryProvider } from '../src/registry/types.js';
import { parseContextStopAssignment } from '../src/models/context-stop-args.js';
import { parseArgs } from '../src/cli/args.js';

const provider: RegistryProvider = {
  id: 'openai-oauth',
  templateId: 'openai',
  name: 'OpenAI (ChatGPT)',
  enabled: true,
  authRef: 'keyring:provider:openai-oauth',
  authType: 'oauth',
  api: {},
  addedAt: '2026-08-24T00:00:00.000Z',
};

afterEach(() => primeSavedContextStops(undefined));

describe('GPT-5.6 context stops', () => {
  it('accepts the saved daemon context command with an alias', () => {
    expect(parseArgs(['models', '--context', 'sol=max', '--save'])).toMatchObject({
      command: 'models',
      contextStop: 'sol=max',
      contextSave: true,
    });
    expect(parseContextStopAssignment('sol=max', [{
      name: 'sol', providerId: 'openai-oauth', modelId: 'gpt-5.6-sol',
    }])).toMatchObject({
      providerId: 'openai-oauth', modelId: 'gpt-5.6-sol', stop: 'max',
    });
  });

  it('keeps standard below the price boundary and makes max explicit', () => {
    const seed = buildOpenAiOAuthModels().find(model => model.id === 'gpt-5.6-sol')!;
    const standard = resolveContextStop(seed);
    const max = resolveContextStop(seed, 'max');

    expect(standard).toMatchObject({ raw: 272_000, effective: 258_400, crossesPricingBoundary: false });
    expect(max).toMatchObject({ raw: 872_000, effective: 828_400, crossesPricingBoundary: true });
    expect(pricingBoundaryWarning('GPT-5.6 Sol', seed, max)).toContain('272,000-token pricing boundary');
    expect(parseContextStop('500k')).toBe(500_000);
  });

  it('keeps native compaction on the raw window below the hard usable limit', () => {
    const seed = buildOpenAiOAuthModels().find(model => model.id === 'gpt-5.6-sol')!;
    primeSavedContextStops(undefined);
    const standard = cachedModelToLocal(seed, provider)!;
    expect(standard.contextWindow).toBe(258_400);
    expect(standard.rawContextWindow).toBe(272_000);
    expect(resolveOpenAiCompactionThreshold(standard.rawContextWindow, {
      CLODEX_OPENAI_COMPACTION: '1',
    })).toBe(244_800);

    primeSavedContextStops({ 'openai-oauth:gpt-5.6-sol': 'max' });
    const max = cachedModelToLocal(seed, provider)!;
    expect(max.contextWindow).toBe(828_400);
    expect(max.rawContextWindow).toBe(872_000);
    expect(max.contextStop).toBe('max');
    expect(resolveOpenAiCompactionThreshold(max.rawContextWindow, {
      CLODEX_OPENAI_COMPACTION: '1',
    })).toBe(350_000);
  });

  it('uses the live account ceiling instead of the fallback ceiling', () => {
    const seed = buildOpenAiOAuthModels().find(model => model.id === 'gpt-5.6-sol')!;
    primeSavedContextStops({ 'openai-oauth:gpt-5.6-sol': 'max' });
    const model = cachedModelToLocal({
      ...seed,
      maxContextWindow: 1_100_000,
      effectiveContextPercent: 90,
    }, provider)!;
    expect(model.contextWindow).toBe(990_000);
    expect(model.rawContextWindow).toBe(1_100_000);
  });

  it('migrates this fork\'s old forced 1M cache back to the standard stop', () => {
    const legacyProvider: RegistryProvider = {
      ...provider,
      modelsCache: {
        fetchedAt: '2026-08-23T00:00:00.000Z',
        models: [{
          id: 'gpt-5.6-sol',
          name: 'GPT-5.6 Sol',
          upstreamModelId: 'gpt-5.6-sol',
          contextWindow: 1_000_000,
          modelFormat: 'openai',
        }],
      },
    };
    const [migrated] = projectProviderCachedModels(legacyProvider);
    expect(migrated).toMatchObject({
      contextWindow: 272_000,
      maxContextWindow: 872_000,
      effectiveContextPercent: 95,
    });
  });
});
