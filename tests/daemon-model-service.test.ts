import { describe, expect, it, vi } from 'bun:test';
import {
  DaemonClaudeModelService,
  type ModelServiceDependencies,
} from '../src/daemon/model-service.js';
import type { LoadedHttpProxyRoutes } from '../src/http-proxy/index.js';
import type { ProxyRoute } from '../src/proxy/index.js';
import type { FavoriteModel, UserPreferences } from '../src/types.js';
import { addFavorite, removeFavorite } from '../src/models/favorites.js';
import { catalogSupportsOpenAiNativeCompaction } from '../src/oauth/responses-compaction.js';

const modelSeeds = [
  {
    id: 'gpt-5.6-sol',
    name: 'GPT-5.6 Sol',
    contextWindow: 272_000,
    maxContextWindow: 872_000,
    effectiveContextPercent: 95,
    modelFormat: 'openai',
  },
  {
    id: 'gpt-5.6-luna',
    name: 'GPT-5.6 Luna',
    contextWindow: 272_000,
    modelFormat: 'openai',
  },
  {
    id: 'gpt-future-unproven',
    name: 'Future',
    contextWindow: 272_000,
    modelFormat: 'openai',
  },
];

function route(modelId: string): ProxyRoute {
  return {
    aliasId: `clodex:openai-oauth:${modelId}`,
    realModelId: modelId,
    displayName: modelId,
    upstreamUrl: 'https://example.test',
    apiKey: 'token',
    modelFormat: 'openai',
    npm: '@ai-sdk/openai',
    providerId: 'openai-oauth',
    authType: 'oauth',
    contextWindow: 272_000,
    ...(modelId === 'gpt-5.6-luna' && { useResponsesLite: true }),
  };
}

function harness(
  initial: FavoriteModel[],
  builtinModelOverrides: UserPreferences['builtinModelOverrides'] = {},
  onCatalogChanged?: (loaded: LoadedHttpProxyRoutes) => void,
) {
  let preferences: UserPreferences = {
    favoriteModels: initial,
    builtinModelOverrides,
    effortPolicy: 'provider-default',
    modelAliases: [
      {
        name: 'sol',
        providerId: 'openai-oauth',
        modelId: 'gpt-5.6-sol',
      },
    ],
  };
  const replaceCatalog = vi.fn();
  const publishBuiltinModelOverrides = vi.fn();
  const applyPatch = vi.fn(async () => 0);
  const syncClaudeSettings = vi.fn();
  const catalogChanged = vi.fn(onCatalogChanged ?? (() => {}));
  const routingRevision = (): string => JSON.stringify([
    preferences.favoriteModels ?? [],
    preferences.modelAliases ?? [],
    preferences.builtinModelOverrides ?? {},
    preferences.effortPolicy ?? 'provider-default',
    Object.entries(preferences.modelContextModes ?? {}).toSorted(([left], [right]) => (
      left.localeCompare(right)
    )),
  ]);
  const loadRoutes = vi.fn(async (): Promise<LoadedHttpProxyRoutes> => {
    const favorites = preferences.favoriteModels ?? [];
    const routes = favorites
      .filter(item => item.providerId === 'openai-oauth')
      .map(item => route(item.modelId));
    return {
      routes,
      aliases: [],
      unavailable: [],
      unsupported: [],
      unavailableAliases: [],
      favoriteCount: favorites.length,
      builtinModelOverrides: preferences.builtinModelOverrides ?? {},
      effortPolicy: preferences.effortPolicy,
    };
  });
  const dependencies: ModelServiceDependencies = {
    loadPreferences: () => structuredClone(preferences),
    setFavoriteEnabled: (favorite, enabled, max) => {
      const previous = structuredClone(preferences.favoriteModels ?? []);
      if (enabled) {
        const result = addFavorite(previous, favorite, max);
        if (!result.ok) {
          return result.reason === 'duplicate'
            ? { ok: true, changed: false, previous, list: previous, routingRevision: routingRevision() }
            : { ok: false, reason: 'cap', previous, list: previous, routingRevision: routingRevision() };
        }
        preferences = { ...preferences, favoriteModels: result.list };
        return {
          ok: true,
          changed: true,
          previous,
          list: result.list,
          routingRevision: routingRevision(),
        };
      }
      const list = removeFavorite(previous, favorite);
      const changed = list.length !== previous.length;
      if (changed) preferences = { ...preferences, favoriteModels: list };
      return { ok: true, changed, previous, list, routingRevision: routingRevision() };
    },
    restoreFavorites: (expectedRevision, replacement) => {
      if (routingRevision() !== expectedRevision) return false;
      preferences = { ...preferences, favoriteModels: structuredClone(replacement) };
      return true;
    },
    loadRoutingRevision: routingRevision,
    loadModels: () => modelSeeds,
    loadRoutes,
    liveAliases: () => [],
    applyPatch,
    syncClaudeSettings,
    replaceCatalog,
    publishBuiltinModelOverrides,
    catalogChanged,
    saveEffortPolicy: effortPolicy => {
      preferences = { ...preferences, effortPolicy };
    },
  };
  return {
    service: new DaemonClaudeModelService(dependencies),
    applyPatch,
    syncClaudeSettings,
    replaceCatalog,
    publishBuiltinModelOverrides,
    loadRoutes,
    catalogChanged,
    preferences: () => preferences,
    replacePreferences: (next: UserPreferences) => {
      preferences = structuredClone(next);
    },
  };
}

describe('daemon Claude model service', () => {
  it('reports the standard effective context stop', () => {
    const { service } = harness([
      { providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
    ]);

    expect(service.snapshot().models).toEqual(expect.arrayContaining([
      expect.objectContaining({
        modelId: 'gpt-5.6-sol',
        alias: 'sol',
        contextWindow: 258_400,
        enabled: true,
      }),
      expect.objectContaining({
        modelId: 'gpt-5.6-luna',
        enabled: false,
      }),
    ]));
  });

  it('reports the saved max effective context stop', () => {
    const state = harness([
      { providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
    ]);
    state.replacePreferences({
      ...state.preferences(),
      modelContextModes: { 'openai-oauth:gpt-5.6-sol': 'max' },
    });

    expect(state.service.snapshot().models).toContainEqual(expect.objectContaining({
      modelId: 'gpt-5.6-sol',
      contextWindow: 828_400,
    }));
  });

  it('changes only the daemon effort policy snapshot', () => {
    const state = harness([
      { providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
    ]);

    expect(state.service.setEffortPolicy('down').effortPolicy).toBe('down');
    expect(state.preferences()).toMatchObject({
      effortPolicy: 'down',
      favoriteModels: [{ providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' }],
      builtinModelOverrides: {},
    });
    expect(state.loadRoutes).not.toHaveBeenCalled();
    expect(state.replaceCatalog).not.toHaveBeenCalled();
    expect(state.publishBuiltinModelOverrides).not.toHaveBeenCalled();
  });

  it('patches Claude and atomically replaces the live catalog after enabling a model', async () => {
    const {
      service,
      applyPatch,
      syncClaudeSettings,
      replaceCatalog,
      catalogChanged,
      preferences,
    } = harness([
      { providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
    ]);

    const snapshot = await service.setEnabled('gpt-5.6-luna', true);

    expect(snapshot.models.find(model => model.modelId === 'gpt-5.6-luna')?.enabled).toBe(true);
    expect(preferences().favoriteModels).toContainEqual({
      providerId: 'openai-oauth',
      modelId: 'gpt-5.6-luna',
    });
    expect(applyPatch).toHaveBeenCalledOnce();
    expect(syncClaudeSettings).toHaveBeenCalledWith(expect.objectContaining({
      routes: expect.arrayContaining([
        expect.objectContaining({ realModelId: 'gpt-5.6-luna' }),
      ]),
    }));
    expect(replaceCatalog).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ realModelId: 'gpt-5.6-sol' }),
        expect.objectContaining({ realModelId: 'gpt-5.6-luna' }),
      ]),
      'clodex:openai-oauth:gpt-5.6-sol',
      [],
      [],
    );
    expect(catalogChanged).toHaveBeenCalledWith(expect.objectContaining({
      routes: expect.arrayContaining([
        expect.objectContaining({ realModelId: 'gpt-5.6-luna' }),
      ]),
    }));
  });

  it('publishes fail-closed remaps whenever the dashboard changes live routes', async () => {
    const state = harness(
      [{ providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' }],
      { sonnet: 'clodex:openai-oauth:gpt-5.6-luna' },
    );

    await state.service.setEnabled('gpt-5.6-luna', true);
    expect(state.publishBuiltinModelOverrides).toHaveBeenLastCalledWith({
      sonnet: 'clodex:openai-oauth:gpt-5.6-luna',
    });

    await state.service.setEnabled('gpt-5.6-luna', false);
    expect(state.replaceCatalog).toHaveBeenLastCalledWith(
      [expect.objectContaining({ realModelId: 'gpt-5.6-sol' })],
      expect.any(String),
      expect.any(Array),
      ['clodex:openai-oauth:gpt-5.6-luna'],
    );
    expect(state.publishBuiltinModelOverrides).toHaveBeenLastCalledWith({
      sonnet: 'clodex:openai-oauth:gpt-5.6-luna',
    });
  });

  it('republishes remaps when retrying after runtime publication fails', async () => {
    const state = harness(
      [{ providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' }],
      { sonnet: 'clodex:openai-oauth:gpt-5.6-luna' },
    );
    state.publishBuiltinModelOverrides.mockImplementationOnce(() => {
      throw new Error('runtime state write failed');
    });

    await expect(state.service.setEnabled('gpt-5.6-luna', true))
      .rejects.toThrow('runtime state write failed');
    expect(state.replaceCatalog).toHaveBeenCalledOnce();

    await expect(state.service.setEnabled('gpt-5.6-luna', true)).resolves.toMatchObject({
      models: expect.arrayContaining([
        expect.objectContaining({ modelId: 'gpt-5.6-luna', enabled: true }),
      ]),
    });
    expect(state.replaceCatalog).toHaveBeenCalledOnce();
    expect(state.publishBuiltinModelOverrides).toHaveBeenLastCalledWith({
      sonnet: 'clodex:openai-oauth:gpt-5.6-luna',
    });
    expect(state.loadRoutes).toHaveBeenCalledOnce();
  });

  it('keeps a generic no-op from publishing drifted disk routes', async () => {
    const state = harness([
      { providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
    ]);
    state.replacePreferences({
      favoriteModels: [
        { providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
        { providerId: 'openai-oauth', modelId: 'gpt-5.6-luna' },
      ],
      builtinModelOverrides: { sonnet: 'clodex:openai-oauth:gpt-5.6-luna' },
    });

    await state.service.setEnabled('gpt-5.6-sol', true);

    expect(state.loadRoutes).not.toHaveBeenCalled();
    expect(state.replaceCatalog).not.toHaveBeenCalled();
    expect(state.publishBuiltinModelOverrides).not.toHaveBeenCalled();
  });

  it('rolls configuration back and leaves the live catalog alone when patching fails', async () => {
    const state = harness([
      { providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
    ]);
    state.applyPatch.mockResolvedValueOnce(1);

    await expect(state.service.setEnabled('gpt-5.6-luna', true))
      .rejects.toThrow('Claude model list patch failed');

    expect(state.preferences().favoriteModels).toEqual([
      { providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
    ]);
    expect(state.replaceCatalog).not.toHaveBeenCalled();
  });

  it('rolls configuration back when isolated Claude settings cannot sync', async () => {
    const state = harness([
      { providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
    ]);
    state.syncClaudeSettings.mockImplementationOnce(() => {
      throw new Error('settings are malformed');
    });

    await expect(state.service.setEnabled('gpt-5.6-luna', true))
      .rejects.toThrow('settings are malformed');

    expect(state.preferences().favoriteModels).toEqual([
      { providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
    ]);
    expect(state.replaceCatalog).not.toHaveBeenCalled();
  });

  it('does not overwrite a concurrent routing update when rollback is stale', async () => {
    const state = harness([
      { providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
    ]);
    state.applyPatch.mockImplementationOnce(async () => {
      state.replacePreferences({
        favoriteModels: [
          { providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
          { providerId: 'openai-oauth', modelId: 'gpt-5.6-luna' },
        ],
        modelAliases: [{ name: 'newer', providerId: 'other', modelId: 'newer-model' }],
        builtinModelOverrides: { opus: 'newer' },
      });
      return 1;
    });

    await expect(state.service.setEnabled('gpt-5.6-luna', true))
      .rejects.toThrow('Claude model list patch failed');

    expect(state.preferences()).toEqual({
      favoriteModels: [
        { providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
        { providerId: 'openai-oauth', modelId: 'gpt-5.6-luna' },
      ],
      modelAliases: [{ name: 'newer', providerId: 'other', modelId: 'newer-model' }],
      builtinModelOverrides: { opus: 'newer' },
    });
  });

  it('does not publish stale routes after a concurrent routing update', async () => {
    const state = harness([
      { providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
    ]);
    state.applyPatch.mockImplementationOnce(async () => {
      state.replacePreferences({
        favoriteModels: [
          { providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
          { providerId: 'openai-oauth', modelId: 'gpt-5.6-luna' },
        ],
        modelAliases: [{ name: 'newer', providerId: 'openai-oauth', modelId: 'gpt-5.6-luna' }],
      });
      return 0;
    });

    await expect(state.service.setEnabled('gpt-5.6-luna', true))
      .rejects.toThrow('Routing changed while the model catalog was updating');

    expect(state.replaceCatalog).not.toHaveBeenCalled();
    expect(state.publishBuiltinModelOverrides).not.toHaveBeenCalled();
    expect(state.preferences().modelAliases).toEqual([
      { name: 'newer', providerId: 'openai-oauth', modelId: 'gpt-5.6-luna' },
    ]);
  });

  it('does not publish routes after a concurrent context-stop update', async () => {
    const state = harness([
      { providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
    ]);
    state.applyPatch.mockImplementationOnce(async () => {
      state.replacePreferences({
        ...state.preferences(),
        modelContextModes: { 'openai-oauth:gpt-5.6-sol': 'max' },
      });
      return 0;
    });

    await expect(state.service.setEnabled('gpt-5.6-luna', true))
      .rejects.toThrow('Routing changed while the model catalog was updating');

    expect(state.replaceCatalog).not.toHaveBeenCalled();
    expect(state.publishBuiltinModelOverrides).not.toHaveBeenCalled();
  });

  it('recalculates native ownership when an incompatible model joins the live catalog', async () => {
    let nativeCompactionCapable = true;
    const state = harness(
      [{ providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' }],
      {},
      loaded => {
        nativeCompactionCapable = catalogSupportsOpenAiNativeCompaction(
          loaded.routes,
          { CLODEX_OPENAI_COMPACTION: '1' },
        );
      },
    );

    await state.service.setEnabled('gpt-future-unproven', true);

    expect(nativeCompactionCapable).toBe(false);
    expect(state.catalogChanged).toHaveBeenCalledOnce();
  });

  it('lowers native ownership before a failed remap publication', async () => {
    let nativeCompactionCapable = true;
    const state = harness(
      [{ providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' }],
      { sonnet: 'clodex:openai-oauth:gpt-future-unproven' },
      loaded => {
        nativeCompactionCapable = catalogSupportsOpenAiNativeCompaction(
          loaded.routes,
          { CLODEX_OPENAI_COMPACTION: '1' },
        );
      },
    );
    state.publishBuiltinModelOverrides.mockImplementationOnce(() => {
      throw new Error('runtime state write failed');
    });

    await expect(state.service.setEnabled('gpt-future-unproven', true))
      .rejects.toThrow('runtime state write failed');
    expect(nativeCompactionCapable).toBe(false);
    expect(state.catalogChanged).toHaveBeenCalledOnce();

    await expect(state.service.setEnabled('gpt-future-unproven', true)).resolves.toBeDefined();
    expect(state.replaceCatalog).toHaveBeenCalledOnce();
    expect(state.catalogChanged).toHaveBeenCalledOnce();
    expect(state.publishBuiltinModelOverrides).toHaveBeenCalledTimes(2);
  });

  it('refuses to disable the final compatible model', async () => {
    const state = harness([
      { providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
    ]);

    await expect(state.service.setEnabled('gpt-5.6-sol', false))
      .rejects.toThrow('At least one compatible Claude model must remain enabled');

    expect(state.preferences().favoriteModels).toEqual([
      { providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
    ]);
    expect(state.applyPatch).not.toHaveBeenCalled();
  });
});
