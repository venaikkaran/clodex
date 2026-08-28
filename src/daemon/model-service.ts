import {
  loadPreferences,
  loadRoutingRevision,
  restoreFavoriteModelsIfRoutingUnchanged,
  savePreferences,
  setFavoriteModelEnabled,
  type SetFavoriteModelEnabledResult,
} from '../config/config.js';
import { MAX_MODEL_CATALOG } from '../constants.js';
import {
  liveProxyModelAliases,
  liveProxyReservedModelIds,
  loadHttpProxyRoutes,
  type LoadedHttpProxyRoutes,
} from '../http-proxy/index.js';
import { normalizeModelAliases } from '../models/aliases.js';
import { routableBuiltinOverrides } from '../models/builtin-alias-env.js';
import { normalizeRouteLookupId } from '../models/context-model-id.js';
import {
  contextLimitsFrom,
  readContextStop,
  resolveContextStop,
} from '../models/context-modes.js';
import { resolveContextWindow } from '../models/context-window.js';
import { runPatchCommand } from '../patcher/index.js';
import type { HttpProxyHandle } from '../http-proxy/server.js';
import { loadRegistry } from '../registry/io.js';
import { projectProviderCachedModels } from '../registry/materialize.js';
import type { CachedModel } from '../registry/types.js';
import type { BuiltinModelOverrides, FavoriteModel, UserPreferences } from '../types.js';
import {
  DEFAULT_UNSUPPORTED_EFFORT_POLICY,
  type UnsupportedEffortPolicy,
} from '../models/effort-policy.js';
import { syncClaudeModelPickerSettings } from '../runtime/claude-settings.js';

const OPENAI_PROVIDER_ID = 'openai-oauth';

export interface DaemonClaudeModelView {
  providerId: string;
  modelId: string;
  name: string;
  alias?: string;
  contextWindow?: number;
  enabled: boolean;
}

export interface DaemonClaudeModelSnapshot {
  models: DaemonClaudeModelView[];
  effortPolicy: UnsupportedEffortPolicy;
}

export interface ModelServiceDependencies {
  loadPreferences: () => UserPreferences;
  setFavoriteEnabled: (
    favorite: FavoriteModel,
    enabled: boolean,
    max: number,
  ) => SetFavoriteModelEnabledResult;
  restoreFavorites: (expectedRevision: string, replacement: FavoriteModel[]) => boolean;
  loadRoutingRevision: () => string;
  saveEffortPolicy: (effortPolicy: UnsupportedEffortPolicy) => void;
  loadModels: () => CachedModel[];
  loadRoutes: () => Promise<LoadedHttpProxyRoutes>;
  liveAliases: (loaded: LoadedHttpProxyRoutes) => Parameters<HttpProxyHandle['replaceCatalog']>[2];
  applyPatch: () => Promise<number>;
  replaceCatalog: HttpProxyHandle['replaceCatalog'];
  publishBuiltinModelOverrides: (overrides: BuiltinModelOverrides) => void;
  syncClaudeSettings?: (loaded: LoadedHttpProxyRoutes) => void;
  catalogChanged?: (loaded: LoadedHttpProxyRoutes) => void;
}

function routeBoundBuiltinModelOverrides(
  loaded: LoadedHttpProxyRoutes,
): BuiltinModelOverrides {
  return routableBuiltinOverrides(
    loaded.builtinModelOverrides,
    [...loaded.aliases.map(alias => alias.name), ...loaded.routes.map(route => route.aliasId)],
    undefined,
    normalizeRouteLookupId,
  );
}

function defaultDependencies(
  endpoint: Pick<HttpProxyHandle, 'replaceCatalog'>,
  publishBuiltinModelOverrides: (overrides: BuiltinModelOverrides) => void,
  catalogChanged?: (loaded: LoadedHttpProxyRoutes) => void,
): ModelServiceDependencies {
  return {
    loadPreferences,
    setFavoriteEnabled: setFavoriteModelEnabled,
    restoreFavorites: restoreFavoriteModelsIfRoutingUnchanged,
    loadRoutingRevision,
    saveEffortPolicy: effortPolicy => savePreferences({ effortPolicy }),
    loadModels: () => {
      const provider = loadRegistry().providers.find(item => item.id === OPENAI_PROVIDER_ID);
      return provider ? projectProviderCachedModels(provider) : [];
    },
    loadRoutes: loadHttpProxyRoutes,
    liveAliases: loaded => liveProxyModelAliases(loaded),
    applyPatch: () => runPatchCommand({}),
    replaceCatalog: endpoint.replaceCatalog,
    publishBuiltinModelOverrides,
    syncClaudeSettings: loaded => syncClaudeModelPickerSettings(
      loaded.routes,
      loaded.aliases,
      { compactionMode: loadPreferences().compactionMode },
    ),
    catalogChanged,
  };
}

export class DaemonClaudeModelService {
  private readonly dependencies: ModelServiceDependencies;
  private mutationTail = Promise.resolve();
  private pendingBuiltinPublish: {
    modelId: string;
    enabled: boolean;
    overrides: BuiltinModelOverrides;
  } | null = null;

  constructor(dependencies: ModelServiceDependencies) {
    this.dependencies = dependencies;
  }

  snapshot(): DaemonClaudeModelSnapshot {
    const preferences = this.dependencies.loadPreferences();
    const enabled = new Set(
      (preferences.favoriteModels ?? [])
        .filter(favorite => favorite.providerId === OPENAI_PROVIDER_ID)
        .map(favorite => favorite.modelId),
    );
    const aliases = new Map(
      normalizeModelAliases(preferences.modelAliases).aliases
        .filter(alias => alias.providerId === OPENAI_PROVIDER_ID)
        .map(alias => [alias.modelId, alias.name]),
    );
    return {
      effortPolicy: preferences.effortPolicy ?? DEFAULT_UNSUPPORTED_EFFORT_POLICY,
      models: this.dependencies.loadModels()
        .filter(model => model.modelFormat === 'openai')
        .map(model => {
          const stop = readContextStop(
            preferences.modelContextModes,
            OPENAI_PROVIDER_ID,
            model.id,
          );
          return {
            providerId: OPENAI_PROVIDER_ID,
            modelId: model.id,
            name: model.name || model.id,
            alias: aliases.get(model.id),
            contextWindow: resolveContextStop(
              contextLimitsFrom(model, resolveContextWindow(model.id)),
              stop,
            ).effective,
            enabled: enabled.has(model.id),
          };
        }),
    };
  }

  setEffortPolicy(effortPolicy: UnsupportedEffortPolicy): DaemonClaudeModelSnapshot {
    this.dependencies.saveEffortPolicy(effortPolicy);
    return this.snapshot();
  }

  setEnabled(modelId: string, enabled: boolean): Promise<DaemonClaudeModelSnapshot> {
    const operation = this.mutationTail.then(() => this.applyEnabled(modelId, enabled));
    this.mutationTail = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private async applyEnabled(
    modelId: string,
    enabled: boolean,
  ): Promise<DaemonClaudeModelSnapshot> {
    const model = this.snapshot().models.find(item => item.modelId === modelId);
    if (!model) throw new Error(`OpenAI model is unavailable: ${modelId}`);

    const favorite = { providerId: OPENAI_PROVIDER_ID, modelId };
    const mutation = this.dependencies.setFavoriteEnabled(
      favorite,
      enabled,
      MAX_MODEL_CATALOG,
    );
    if (!mutation.ok) throw new Error(`Claude model list is limited to ${MAX_MODEL_CATALOG} models`);
    if (!mutation.changed) {
      const pending = this.pendingBuiltinPublish;
      if (pending && pending.modelId === modelId && pending.enabled === enabled) {
        this.dependencies.publishBuiltinModelOverrides(pending.overrides);
        this.pendingBuiltinPublish = null;
      }
      return this.snapshot();
    }

    let loaded: LoadedHttpProxyRoutes;
    try {
      loaded = await this.dependencies.loadRoutes();
      if (loaded.routes.length === 0) {
        throw new Error('At least one compatible Claude model must remain enabled');
      }
      if (this.dependencies.loadRoutingRevision() !== mutation.routingRevision) {
        throw new Error('Routing changed while the model catalog was updating; try again');
      }
      if (await this.dependencies.applyPatch() !== 0) {
        throw new Error('Claude model list patch failed');
      }
      this.dependencies.syncClaudeSettings?.(loaded);
      if (this.dependencies.loadRoutingRevision() !== mutation.routingRevision) {
        throw new Error('Routing changed while the model catalog was updating; try again');
      }
    } catch (error) {
      this.dependencies.restoreFavorites(mutation.routingRevision, mutation.previous);
      throw error;
    }

    // Once the live catalog changes, rolling config back cannot restore it.
    this.dependencies.replaceCatalog(
      loaded.routes,
      loaded.routes[0]!.aliasId,
      this.dependencies.liveAliases(loaded),
      liveProxyReservedModelIds(loaded),
    );
    this.dependencies.catalogChanged?.(loaded);
    const overrides = routeBoundBuiltinModelOverrides(loaded);
    try {
      this.dependencies.publishBuiltinModelOverrides(overrides);
      this.pendingBuiltinPublish = null;
    } catch (error) {
      this.pendingBuiltinPublish = { modelId, enabled, overrides };
      throw error;
    }
    return this.snapshot();
  }
}

export function createDaemonClaudeModelController(
  endpoint: Pick<HttpProxyHandle, 'replaceCatalog'>,
  publishBuiltinModelOverrides: (overrides: BuiltinModelOverrides) => void,
  catalogChanged?: (loaded: LoadedHttpProxyRoutes) => void,
): DaemonClaudeModelService {
  return new DaemonClaudeModelService(defaultDependencies(
    endpoint,
    publishBuiltinModelOverrides,
    catalogChanged,
  ));
}
