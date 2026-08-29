import pc from 'picocolors';
import {
  relayIntro,
  relayOutro,
  providerSelectOption,
  fmtModel,
  fmtEnabledStar,
  formatModelLabel,
} from '../ui/prompts.js';
import * as p from '@clack/prompts';
import { MAX_MODEL_CATALOG } from '../constants.js';
import {
  clearBuiltinOverridesTargeting,
  addFavoriteModel,
  loadPreferences,
  removeModelAliasesByStoredName,
  removeFavoriteModel,
  savePreferences,
  setBuiltinModelOverride,
  upsertModelAlias,
} from '../config/config.js';
import { fetchProviderCatalog, providersForPicker } from '../models/provider-catalog.js';
import type { BuiltinAliasName, FavoriteModel, LocalProvider, LocalProviderModel } from '../types.js';
import { isFavorite } from '../models/favorites.js';
import {
  canonicalModelAliasName,
  isValidModelAlias,
  modelAliasTarget,
  parseModelAliasAssignment,
} from '../models/aliases.js';
import {
  browseByProviderChoice,
  buildGlobalFavoriteIndex,
  pickGlobalFavoriteModel,
} from '../models/favorites-picker.js';
import { favoriteProviderDisplayName } from '../models/favorite-provider-display.js';
import {
  loadHttpProxyRoutes,
  printHttpProxyModels,
  reportSkippedHttpProxyFavorites,
} from '../http-proxy/index.js';
import {
  DEFAULT_UNSUPPORTED_EFFORT_POLICY,
  type UnsupportedEffortPolicy,
} from '../models/effort-policy.js';
import { loadRegistry } from '../registry/io.js';
import { projectProviderCachedModels } from '../registry/materialize.js';
import { resolveContextWindow } from '../models/context-window.js';
import {
  contextLimitsFrom,
  contextModeKey,
  pricingBoundaryWarning,
  resolveContextStop,
} from '../models/context-modes.js';
import { parseContextStopAssignment } from '../models/context-stop-args.js';

interface FavoritesCommandOptions {
  list?: boolean;
  alias?: string;
  unalias?: string;
  effortPolicy?: UnsupportedEffortPolicy;
  context?: string;
  saveContext?: boolean;
}

const effortPolicyOptions: Array<{
  value: UnsupportedEffortPolicy;
  label: string;
  hint: string;
}> = [
  { value: 'provider-default', label: 'Provider default', hint: 'omit unsupported effort' },
  { value: 'up', label: 'Round up', hint: 'nearest supported effort above' },
  { value: 'down', label: 'Round down', hint: 'nearest supported effort below' },
  { value: 'exact', label: 'Exact only', hint: 'reject unsupported effort' },
];

function effortPolicyLabel(policy: UnsupportedEffortPolicy): string {
  return effortPolicyOptions.find(option => option.value === policy)?.label ?? policy;
}

async function configureEffortPolicy(): Promise<void> {
  const current = loadPreferences().effortPolicy ?? DEFAULT_UNSUPPORTED_EFFORT_POLICY;
  const selected = await p.select<UnsupportedEffortPolicy>({
    message: 'Unsupported effort policy',
    options: effortPolicyOptions,
    initialValue: current,
  });
  if (p.isCancel(selected) || selected === current) return;
  savePreferences({ effortPolicy: selected });
  p.log.success(`Saved effort policy: ${effortPolicyLabel(selected)}.`);
  p.log.info('A running daemon reloads automatically. Restart standalone servers to apply it.');
}

interface FavoriteAddition {
  provider: LocalProvider;
  models: LocalProviderModel[];
}

function clearBuiltinOverridesForRemovedAlias(name: string): void {
  for (const [builtin, target] of clearBuiltinOverridesTargeting(name)) {
    p.log.warn(`Cleared built-in remap ${builtin} -> ${target}; ${builtin} now uses its native default.`);
  }
}

function isBuiltinAliasName(value: string): value is BuiltinAliasName {
  return value === 'sonnet' || value === 'opus' || value === 'haiku' || value === 'fable';
}

async function runAliasConfigurator(
  modelLookup: Map<string, { modelName: string; providerName: string }>,
): Promise<void> {
  const pickTarget = async (favorites: FavoriteModel[], message: string): Promise<FavoriteModel | null> => {
    if (!favorites.length) {
      p.log.warn('Add a favorite first; aliases only route to saved favorites.');
      return null;
    }
    const choice = await p.select<string>({
      message,
      options: favorites.map((favorite, index) => {
        const model = modelLookup.get(`${favorite.providerId}:${favorite.modelId}`);
        return {
          value: String(index),
          label: model ? `${fmtModel(model.modelName)} ${pc.dim(`(${model.providerName})`)}` : favorite.modelId,
          hint: `clodex:${favorite.providerId}:${favorite.modelId}`,
        };
      }),
    });
    if (p.isCancel(choice)) return null;
    return favorites[Number(choice)] ?? null;
  };

  for (;;) {
    const preferences = loadPreferences();
    const aliases = Array.isArray(preferences.modelAliases) ? preferences.modelAliases : [];
    const overrides = preferences.builtinModelOverrides ?? {};
    const options = aliases.map((alias, index) => ({
      value: `alias-${index}`,
      label: `${pc.bold(alias.name)} -> ${alias.providerId}:${alias.modelId}`,
      hint: 'change target or remove',
    }));
    options.push({ value: '__add__', label: '+ Add an alias', hint: 'name a saved favorite' });
    for (const builtin of ['sonnet', 'opus', 'haiku', 'fable'] as const) {
      options.push({
        value: `builtin-${builtin}`,
        label: `${builtin} (built-in) -> ${overrides[builtin] ?? 'native default'}`,
        hint: 'change launch remap',
      });
    }
    options.push({ value: '__done__', label: 'Done', hint: '' });

    const choice = await p.select<string>({ message: 'Aliases', options, initialValue: '__done__' });
    if (p.isCancel(choice) || choice === '__done__') return;

    if (choice.startsWith('builtin-')) {
      const builtin = choice.slice('builtin-'.length);
      if (!isBuiltinAliasName(builtin)) continue;
      let loaded: Awaited<ReturnType<typeof loadHttpProxyRoutes>> | null = null;
      try {
        loaded = await loadHttpProxyRoutes();
      } catch (error) {
        p.log.warn(`Could not load routes; only the native default is available (${error instanceof Error ? error.message : String(error)}).`);
      }
      const target = await p.select<string>({
        message: `Route built-in "${builtin}" to`,
        options: [
          { value: '__native__', label: 'Native default', hint: 'remove the remap' },
          ...(loaded?.aliases.map(alias => ({
            value: alias.name,
            label: `alias ${alias.name}`,
            hint: alias.displayName,
          })) ?? []),
          ...(loaded?.routes.map(route => ({
            value: route.aliasId,
            label: route.displayName,
            hint: route.aliasId,
          })) ?? []),
        ],
      });
      if (p.isCancel(target)) continue;
      setBuiltinModelOverride(builtin, target === '__native__' ? null : target);
      p.log.success(target === '__native__'
        ? `Restored built-in ${builtin} to its native default.`
        : `Built-in ${builtin} now launches as ${target}; explicit native Claude environment values still win.`);
      continue;
    }

    if (choice === '__add__') {
      const rawName = await p.text({
        message: 'Alias name',
        placeholder: 'fast',
        validate: value => isValidModelAlias(value ?? '')
          ? undefined
          : 'Use 1-64 letters, numbers, dots, underscores, or hyphens; native Claude names are reserved.',
      });
      if (p.isCancel(rawName)) continue;
      const name = canonicalModelAliasName(rawName);
      const target = await pickTarget(preferences.favoriteModels ?? [], `Route "${name}" to`);
      if (!target) continue;
      upsertModelAlias({ name, ...target });
      p.log.success(`Saved alias ${name} -> clodex:${target.providerId}:${target.modelId}.`);
      continue;
    }

    const alias = aliases[Number(choice.slice('alias-'.length))];
    if (!alias) continue;
    const action = await p.select<string>({
      message: `${alias.name} -> ${alias.providerId}:${alias.modelId}`,
      options: [
        { value: 'retarget', label: 'Change target', hint: '' },
        { value: 'remove', label: 'Remove alias', hint: '' },
        { value: 'cancel', label: 'Cancel', hint: '' },
      ],
    });
    if (p.isCancel(action) || action === 'cancel') continue;
    if (action === 'remove') {
      const { removedCount } = removeModelAliasesByStoredName(alias.name);
      p.log.success(`Removed ${removedCount} record${removedCount === 1 ? '' : 's'} for alias ${alias.name}.`);
      clearBuiltinOverridesForRemovedAlias(alias.name);
      continue;
    }
    const target = await pickTarget(preferences.favoriteModels ?? [], `Route "${alias.name}" to`);
    if (!target) continue;
    upsertModelAlias({ name: canonicalModelAliasName(alias.name), ...target });
    p.log.success(`Saved alias ${alias.name} -> clodex:${target.providerId}:${target.modelId}.`);
  }
}

async function browseProviderFavoriteModels(
  providers: LocalProvider[],
  favorites: FavoriteModel[],
): Promise<FavoriteAddition | null> {
  let currentProviderId: string | undefined;
  for (;;) {
    const pickedProviderId = await p.select<string>({
      message: 'Which provider?',
      options: providers.map(provider => providerSelectOption(provider)),
      initialValue: currentProviderId,
    });
    if (p.isCancel(pickedProviderId)) return null;
    const provider = providers.find(candidate => candidate.id === pickedProviderId);
    if (!provider) return null;
    const pickedModelIds = await p.multiselect({
      message: `Select models to add from ${provider.name} ${pc.dim('(Space to select, Enter to confirm)')}`,
      options: provider.models.map(model => ({
        value: model.id,
        label: fmtModel(formatModelLabel(model), model.id),
        hint: isFavorite(favorites, { providerId: provider.id, modelId: model.id })
          ? pc.yellow('★ already favorite')
          : '',
      })),
      required: false,
    });
    if (p.isCancel(pickedModelIds) || pickedModelIds.length === 0) {
      currentProviderId = provider.id;
      continue;
    }
    return {
      provider,
      models: provider.models.filter(model => pickedModelIds.includes(model.id)),
    };
  }
}

async function selectFavoriteAddition(
  providers: LocalProvider[],
  favorites: FavoriteModel[],
): Promise<FavoriteAddition | null> {
  const globalCount = buildGlobalFavoriteIndex(providers).length;
  const addPath = await p.select<string>({
    message: 'Add a favorite',
    options: [
      {
        value: 'global',
        label: pc.cyan('Search all providers'),
        hint: `${globalCount} models · ${providers.length} provider${providers.length !== 1 ? 's' : ''}`,
      },
      {
        value: 'provider',
        label: pc.cyan('Browse by provider →'),
        hint: 'Pick one provider first',
      },
    ],
  });
  if (p.isCancel(addPath)) return null;
  if (addPath !== 'global') return browseProviderFavoriteModels(providers, favorites);
  const globalPick = await pickGlobalFavoriteModel(providers, favorites);
  if (globalPick === null) return null;
  if (globalPick === browseByProviderChoice) {
    return browseProviderFavoriteModels(providers, favorites);
  }
  const provider = providers.find(candidate => candidate.id === globalPick.providerId);
  return provider ? { provider, models: [globalPick.model] } : null;
}

interface FavoriteAdditionResult {
  favorites: FavoriteModel[];
  addedModels: LocalProviderModel[];
  duplicateCount: number;
  limitReached: boolean;
}

function reportFavoriteAddition(
  addition: FavoriteAddition,
  result: FavoriteAdditionResult,
  maxFavorites: number,
): void {
  if (result.addedModels.length === 1) {
    const model = result.addedModels[0]!;
    p.log.success(`Added ${model.name || model.id} (${addition.provider.name}) to favorites.`);
  } else if (result.addedModels.length > 1) {
    p.log.success(`Added ${result.addedModels.length} models from ${addition.provider.name} to favorites.`);
  }
  if (result.duplicateCount > 0) {
    p.log.warn(`${result.duplicateCount} selected model(s) were already in your favorites.`);
  }
  if (result.limitReached) {
    p.log.warn(`Limit of ${maxFavorites} favorites reached — some selected models could not be added.`);
  }
}

export async function runModelsCommand(opts: FavoritesCommandOptions = {}): Promise<number> {
  const actionCount = [
    opts.list,
    opts.alias !== undefined,
    opts.unalias !== undefined,
    opts.effortPolicy !== undefined,
    opts.context !== undefined,
  ].filter(Boolean).length;
  if (actionCount > 1) {
    p.log.error('--list, --alias, --unalias, --effort-policy, and --context apply one at a time.');
    return 1;
  }
  if (opts.saveContext && opts.context === undefined) {
    p.log.error('--save requires --context.');
    return 1;
  }
  if (opts.effortPolicy !== undefined) {
    savePreferences({ effortPolicy: opts.effortPolicy });
    p.log.success(`Saved effort policy: ${opts.effortPolicy}.`);
    p.log.info('Running Clodex processes keep their startup policy; restart them to apply it.');
    return 0;
  }
  if (opts.context !== undefined) {
    const prefs = loadPreferences();
    const assignment = parseContextStopAssignment(opts.context, prefs.modelAliases);
    if ('error' in assignment) {
      p.log.error(assignment.error);
      return 1;
    }
    const provider = loadRegistry().providers.find(candidate => candidate.id === assignment.providerId);
    const model = provider && projectProviderCachedModels(provider)
      .find(candidate => candidate.id === assignment.modelId);
    if (!model) {
      p.log.error(`clodex:${assignment.providerId}:${assignment.modelId} is not in the saved provider catalog.`);
      return 1;
    }
    const limits = contextLimitsFrom(model, resolveContextWindow(model.id));
    const resolved = resolveContextStop(limits, assignment.stop ?? 'standard');
    p.log.info(`${assignment.label}: ${resolved.effective.toLocaleString('en-US')} tokens.`);
    const warning = pricingBoundaryWarning(assignment.label, limits, resolved);
    if (warning) p.log.warn(warning);
    if (opts.saveContext) {
      const next = { ...prefs.modelContextModes };
      const key = contextModeKey(assignment.providerId, assignment.modelId);
      if (assignment.stop === null) delete next[key];
      else next[key] = assignment.stop;
      savePreferences({ modelContextModes: next });
      p.log.success('Saved the context stop.');
    } else {
      p.log.info('Preview only. Add --save to restart a running daemon with it and use it on future launches.');
    }
    return 0;
  }
  if (opts.alias !== undefined) {
    const parsed = parseModelAliasAssignment(opts.alias);
    if ('error' in parsed) {
      p.log.error(parsed.error);
      return 1;
    }
    const prefs = loadPreferences();
    const isSavedFavorite = (prefs.favoriteModels ?? []).some(
      favorite => favorite.providerId === parsed.providerId && favorite.modelId === parsed.modelId,
    );
    if (!isSavedFavorite) {
      p.log.error(`${modelAliasTarget(parsed)} is not a saved favorite.`);
      p.log.info('Add it with `clodex models`, then save the alias.');
      return 1;
    }
    if (prefs.modelAliases !== undefined && !Array.isArray(prefs.modelAliases)) {
      p.log.error('Saved model aliases are malformed: "modelAliases" must be an array.');
      return 1;
    }
    upsertModelAlias(parsed);
    p.log.success(`Saved model alias ${parsed.name} → ${modelAliasTarget(parsed)}.`);
    return 0;
  }
  if (opts.unalias !== undefined) {
    const requestedName = opts.unalias.trim();
    const name = canonicalModelAliasName(requestedName);
    const prefs = loadPreferences();
    if (prefs.modelAliases !== undefined && !Array.isArray(prefs.modelAliases)) {
      p.log.error('Saved model aliases are malformed: "modelAliases" must be an array.');
      return 1;
    }
    const { removedCount } = removeModelAliasesByStoredName(requestedName);
    if (removedCount === 0) {
      p.log.error(`No model alias named ${JSON.stringify(requestedName)} is saved.`);
      return 1;
    }
    p.log.success(
      removedCount === 1
        ? `Removed model alias ${name || JSON.stringify(requestedName)}.`
        : `Removed ${removedCount} model aliases named ${name || JSON.stringify(requestedName)}.`,
    );
    clearBuiltinOverridesForRemovedAlias(name || requestedName);
    return 0;
  }
  if (opts.list) {
    try {
      const loaded = await loadHttpProxyRoutes();
      printHttpProxyModels(loaded.routes, loaded.aliases);
      reportSkippedHttpProxyFavorites(loaded);
      return 0;
    } catch (err) {
      p.log.error(`Could not load proxy models: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }
  const maxFavorites = MAX_MODEL_CATALOG;
  const scopeName = 'Favorite Models';
  relayIntro(scopeName);

  const spinner = p.spinner();
  spinner.start('Loading providers...');

  const catalog = await fetchProviderCatalog();
  spinner.stop('');

  const allProviders = providersForPicker(catalog);
  const favoriteProviders = allProviders.map(provider => ({
    ...provider,
    name: favoriteProviderDisplayName(provider),
  }));

  if (favoriteProviders.length === 0) {
    p.log.warn('No providers found. You can still configure routing and effort policy.');
    p.log.info(`${pc.dim('Add a provider with ')}${pc.cyan('clodex providers')}${pc.dim('.')}`);
  }

  // Build a flat name lookup: "providerId:modelId" → display label
  const modelLookup = new Map<string, { modelName: string; providerName: string }>();
  for (const ap of favoriteProviders) {
    for (const m of ap.models) {
      modelLookup.set(`${ap.id}:${m.id}`, { modelName: m.name || m.id, providerName: ap.name });
    }
  }

  const prefs = loadPreferences();
  let favorites = prefs.favoriteModels ?? [];


  while (true) {
    type MenuChoice = string;
    const options: Array<{ value: MenuChoice; label: string; hint: string }> = [];

    // One entry per saved favorite; selecting it removes it
    for (let i = 0; i < favorites.length; i++) {
      const fav = favorites[i]!;
      const entry = modelLookup.get(`${fav.providerId}:${fav.modelId}`);
      const label = entry
        ? `${fmtEnabledStar(true)} ${fmtModel(entry.modelName)} ${pc.dim(`(${entry.providerName})`)}`
        : pc.dim(`★ ${fav.modelId} — provider gone`);
      options.push({ value: `fav-${i}`, label, hint: 'select to remove' });
    }

    const atCap = favorites.length >= maxFavorites;
    options.push({
      value: '__add__',
      label: favoriteProviders.length === 0
        ? pc.dim('+ Add a model -> (add a provider first)')
        : atCap ? pc.dim(`+ Add a model → (limit of ${maxFavorites} reached)`) : pc.cyan('+ Add a model →'),
      hint: atCap
        ? 'Remove a favorite first to make room'
        : `${allProviders.length} provider${allProviders.length !== 1 ? 's' : ''} available`,
    });
    options.push({
      value: '__aliases__',
      label: 'Configure aliases',
      hint: 'saved names and built-in remaps',
    });
    const currentEffortPolicy = loadPreferences().effortPolicy ?? DEFAULT_UNSUPPORTED_EFFORT_POLICY;
    options.push({
      value: '__effort_policy__',
      label: `Unsupported effort policy: ${effortPolicyLabel(currentEffortPolicy)}`,
      hint: 'global fallback for unsupported effort',
    });
    options.push({ value: '__done__', label: 'Done', hint: '' });

    const header = favorites.length === 0
      ? `${scopeName} (0/${maxFavorites})`
      : `${scopeName} (${favorites.length}/${maxFavorites}) — select to remove`;

    const choice = await p.select<string>({
      message: header,
      options,
      initialValue: '__done__',
    });

    if (p.isCancel(choice) || choice === '__done__') break;

    if (choice === '__effort_policy__') {
      await configureEffortPolicy();
      continue;
    }

    if (choice === '__add__') {
      if (favoriteProviders.length === 0) {
        p.log.warn('Add a provider with `clodex providers` first.');
        continue;
      }
      if (atCap) {
        p.log.warn(`Limit of ${maxFavorites} favorites reached — remove one first.`);
        continue;
      }
      if (favoriteProviders.length === 0) {
        p.log.warn('No providers found — add one with `clodex providers` first.');
        continue;
      }

      const addition = await selectFavoriteAddition(favoriteProviders, favorites);
      if (!addition) continue;
      const addedModels: LocalProviderModel[] = [];
      let duplicateCount = 0;
      let limitReached = false;
      for (const model of addition.models) {
        const result = addFavoriteModel(
          { providerId: addition.provider.id, modelId: model.id },
          maxFavorites,
        );
        if (result.ok) addedModels.push(model);
        else if (result.reason === 'duplicate') duplicateCount += 1;
        else limitReached = true;
      }
      favorites = loadPreferences().favoriteModels ?? favorites;
      const result = { favorites, addedModels, duplicateCount, limitReached };
      reportFavoriteAddition(addition, result, maxFavorites);
    } else if (choice === '__aliases__') {
      await runAliasConfigurator(modelLookup);
    } else if ((choice).startsWith('fav-')) {
      const idx = parseInt((choice).slice(4), 10);
      const fav = favorites[idx]!;
      const entry = modelLookup.get(`${fav.providerId}:${fav.modelId}`);
      const label = entry ? `${entry.modelName} (${entry.providerName})` : fav.modelId;
      const confirmed = await p.confirm({ message: `Remove ${label} from favorites?` });
      if (p.isCancel(confirmed) || !confirmed) continue;
      favorites = removeFavoriteModel(fav);
      p.log.success(`Removed ${label} from favorites.`);
    }
  }

  relayOutro(
    favorites.length === 0
      ? 'No favorites saved'
      : `${favorites.length} favorite${favorites.length !== 1 ? 's' : ''} saved`,
    favorites.length === 0
      ? pc.dim('Enable at least one favorite before launching Claude')
      : pc.cyan('/model menu ready on next launch'),
  );
  return 0;
}
