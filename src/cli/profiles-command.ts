import pc from 'picocolors';
import * as p from '@clack/prompts';
import {
  applyModelProfile,
  deleteModelProfile,
  loadPreferences,
  setModelProfile,
} from '../config/config.js';
import type {
  BuiltinAliasName,
  BuiltinModelOverrides,
  FavoriteModel,
  ModelAlias,
  ModelProfile,
  UserPreferences,
} from '../types.js';
import type { JsonObject } from '../oauth/responses-websocket/types.js';
import { isObject, isString } from '../runtime/type-guards.js';

const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const RESERVED_PROFILE_NAMES = new Set(Object.getOwnPropertyNames(Object.prototype));

function isRecord<Value>(value: Value): value is Value & JsonObject {
  return isObject(value) && !Array.isArray(value);
}

function isFavoriteModel<Value>(value: Value): value is Value & FavoriteModel {
  return isRecord(value)
    && isString(value['providerId'])
    && value['providerId'].trim().length > 0
    && isString(value['modelId'])
    && value['modelId'].trim().length > 0;
}

function isModelAlias<Value>(value: Value): value is Value & ModelAlias {
  return isRecord(value)
    && isString(value['name'])
    && value['name'].trim().length > 0
    && isFavoriteModel(value);
}

function normalizeBuiltinOverrides<Value>(value: Value): BuiltinModelOverrides | null {
  if (value === undefined) return {};
  if (!isRecord(value)) return null;
  const overrides: BuiltinModelOverrides = {};
  for (const [alias, target] of Object.entries(value)) {
    if (!isBuiltinAliasName(alias)
      || !isString(target)
      || !target.trim()) return null;
    overrides[alias] = target.trim();
  }
  return overrides;
}

function isBuiltinAliasName(value: string): value is BuiltinAliasName {
  return value === 'sonnet' || value === 'opus' || value === 'haiku' || value === 'fable';
}

export function validateProfileName(name: string): string {
  const trimmed = name.trim().toLowerCase();
  if (!PROFILE_NAME_RE.test(trimmed)) {
    throw new Error(
      `Invalid profile name "${name}". Use 1-32 lowercase letters, digits, "-", or "_"; start with a letter or digit.`,
    );
  }
  if (RESERVED_PROFILE_NAMES.has(trimmed)) {
    throw new Error(`Invalid profile name "${name}": reserved name.`);
  }
  return trimmed;
}

function snapshotOf(preferences: UserPreferences): Omit<ModelProfile, 'savedAt'> {
  const favoriteModels = Array.isArray(preferences.favoriteModels)
    ? preferences.favoriteModels.filter(isFavoriteModel)
    : [];
  const modelAliases = Array.isArray(preferences.modelAliases)
    ? preferences.modelAliases.filter(isModelAlias)
    : [];
  const builtinModelOverrides = normalizeBuiltinOverrides(preferences.builtinModelOverrides) ?? {};
  return {
    favoriteModels: structuredClone(favoriteModels),
    modelAliases: structuredClone(modelAliases),
    builtinModelOverrides: structuredClone(builtinModelOverrides),
  };
}

function parseStoredProfile<Value>(value: Value): ModelProfile | null {
  if (!isRecord(value) || !isString(value['savedAt']) || !value['savedAt'].trim()) return null;
  if (!Array.isArray(value['favoriteModels']) || !value['favoriteModels'].every(isFavoriteModel)) return null;
  if (!Array.isArray(value['modelAliases']) || !value['modelAliases'].every(isModelAlias)) return null;
  const overrides = normalizeBuiltinOverrides(value['builtinModelOverrides']);
  if (overrides === null) return null;
  const profile: ModelProfile = {
    savedAt: value['savedAt'],
    favoriteModels: structuredClone(value['favoriteModels']),
    modelAliases: structuredClone(value['modelAliases']),
  };
  if (Object.keys(overrides).length) profile.builtinModelOverrides = structuredClone(overrides);
  return profile;
}

function ownProfiles(preferences: UserPreferences): Record<string, ModelProfile> {
  const profiles: Record<string, ModelProfile> = Object.create(null);
  if (!isRecord(preferences.modelProfiles)) return profiles;
  for (const [storedName, value] of Object.entries(preferences.modelProfiles)) {
    let name: string;
    try {
      name = validateProfileName(storedName);
    } catch {
      continue;
    }
    if (name !== storedName) continue;
    const profile = parseStoredProfile(value);
    if (profile) profiles[name] = profile;
  }
  return profiles;
}

function sameSnapshot(a: Omit<ModelProfile, 'savedAt'>, b: Omit<ModelProfile, 'savedAt'>): boolean {
  return JSON.stringify(a.favoriteModels) === JSON.stringify(b.favoriteModels)
    && JSON.stringify(a.modelAliases) === JSON.stringify(b.modelAliases)
    && JSON.stringify(a.builtinModelOverrides ?? {}) === JSON.stringify(b.builtinModelOverrides ?? {});
}

function aliasSummary(profile: ModelProfile): string {
  return profile.modelAliases.map(alias => `${alias.name}->${alias.modelId}`).join(', ') || '(no aliases)';
}

function profilesHelpText(): string {
  return `${pc.bold('clodex profiles')} - named routing snapshots

${pc.bold('Usage:')}
  clodex profiles                 list saved profiles
  clodex profiles save <name>     save current favorites, aliases, and built-in remaps
  clodex profiles use <name>      apply a saved routing snapshot
  clodex profiles show <name>     show a saved snapshot
  clodex profiles delete <name>   delete a saved snapshot

Applying a profile reloads a running persistent daemon. Existing Claude
sessions can use changed routes for names they already know. Changed built-in
remaps require a new claudex launch because the child environment is fixed.
Standalone servers keep their startup snapshot until restarted.`;
}

export async function runProfilesCommand(args: string[]): Promise<number> {
  const filtered = args.filter(arg => arg !== '--help' && arg !== '-h');
  const [subcommand, rawName, ...extra] = filtered;
  if (args.includes('--help') || args.includes('-h')) {
    console.log(profilesHelpText());
    return 0;
  }

  const named = new Set(['save', 'use', 'show', 'delete']);
  const unexpected = extra[0]
    ?? (rawName && !named.has(subcommand ?? '') ? rawName : undefined);
  if (unexpected) {
    p.log.error(`Unexpected argument: ${unexpected}`);
    return 1;
  }

  const preferences = loadPreferences();
  const profiles = ownProfiles(preferences);
  if (!subcommand || subcommand === 'list') {
    const names = Object.keys(profiles).toSorted();
    if (!names.length) {
      p.log.info('No profiles saved. Save the current routing with: clodex profiles save <name>');
      return 0;
    }
    console.log('');
    for (const name of names) {
      const profile = profiles[name]!;
      const active = preferences.activeModelProfile === name;
      const drifted = active && !sameSnapshot(snapshotOf(preferences), profile);
      const marker = active ? (drifted ? 'active, edited since' : 'active') : '';
      console.log(`  ${pc.bold(name)}${marker ? ` ${pc.dim(`(${marker})`)}` : ''} ${pc.dim(aliasSummary(profile))}`);
    }
    console.log('');
    return 0;
  }

  if (!named.has(subcommand)) {
    p.log.error(`Unknown profiles subcommand: ${subcommand}`);
    console.log(profilesHelpText());
    return 1;
  }
  if (!rawName) {
    p.log.error(`Usage: clodex profiles ${subcommand} <name>`);
    return 1;
  }

  let name: string;
  try {
    name = validateProfileName(rawName);
  } catch (error) {
    p.log.error(error instanceof Error ? error.message : String(error));
    return 1;
  }

  if (subcommand === 'save') {
    const profile: ModelProfile = { savedAt: new Date().toISOString(), ...snapshotOf(preferences) };
    setModelProfile(name, profile);
    p.log.success(
      `Saved profile "${name}" (${profile.modelAliases.length} aliases, ${profile.favoriteModels.length} favorites).`,
    );
    return 0;
  }

  const reportMissing = (): number => {
    const available = Object.keys(profiles).toSorted().join(', ');
    p.log.error(`No profile named "${name}"${available ? ` (saved: ${available})` : ''}.`);
    return 1;
  };

  if (subcommand === 'use') {
    const result = await applyModelProfile(name);
    if (result.status === 'missing') return reportMissing();
    p.log.success(`Applied profile "${name}": ${aliasSummary(result.profile)}`);
    p.log.warn('Applying a profile reloads a running daemon. Existing Claude sessions can use changed routes for names they already know. Changed built-in remaps require a new claudex launch because the child environment is fixed.');
    return 0;
  }

  const profile = profiles[name];
  if (!profile) return reportMissing();
  if (subcommand === 'show') {
    console.log(`\n${pc.bold(name)} ${pc.dim(`(saved ${profile.savedAt})`)}`);
    for (const alias of profile.modelAliases) {
      console.log(`  alias ${pc.bold(alias.name)} -> clodex:${alias.providerId}:${alias.modelId}`);
    }
    for (const favorite of profile.favoriteModels) {
      console.log(`  favorite ${favorite.providerId}:${favorite.modelId}`);
    }
    for (const [builtin, target] of Object.entries(profile.builtinModelOverrides ?? {})) {
      console.log(`  built-in ${pc.bold(builtin)} -> ${target}`);
    }
    console.log('');
    return 0;
  }

  if (!deleteModelProfile(name)) return reportMissing();
  p.log.success(`Deleted profile "${name}".`);
  return 0;
}
