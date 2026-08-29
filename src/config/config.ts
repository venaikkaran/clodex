import { isObject, isString } from '../runtime/type-guards.js';
import type {
  BridgeMode,
  BuiltinAliasName,
  BuiltinModelOverrides,
  FavoriteModel,
  ModelAlias,
  ModelProfile,
  UserPreferences,
} from '../types.js';
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, unlinkSync } from 'node:fs';
import { getConfigPath } from './paths.js';
import { syncParentDirectory, writeSecureFile } from '../registry/io.js';
import {
  assertRegistryWriteOwnership,
  withRegistryWriteLock,
  withRegistryWriteLockSync,
} from '../registry/lock.js';
import { modelAliasMatchesName, modelAliasMatchesStoredName } from '../models/aliases.js';
import { addFavorite, removeFavorite, type AddFavoriteResult } from '../models/favorites.js';
import type { JsonObject } from '../oauth/responses-websocket/types.js';
import {
  DEFAULT_UNSUPPORTED_EFFORT_POLICY,
  isUnsupportedEffortPolicy,
} from '../models/effort-policy.js';
import { resolveCompactionMode } from '../compaction-mode.js';

function readJsonFile(path: string): UserPreferences | null {
  try {
    const parsed: UserPreferences | null = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readConfig(): UserPreferences {
  return readJsonFile(getConfigPath()) ?? {};
}

function writeConfig(config: UserPreferences): void {
  const configPath = getConfigPath();
  assertRegistryWriteOwnership(configPath);
  const payload = `${JSON.stringify(config, null, 2)}\n`;
  const tmp = `${configPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeSecureFile(tmp, payload);
    assertRegistryWriteOwnership(configPath);
    renameSync(tmp, configPath);
    syncParentDirectory(configPath);
  } finally {
    removeConfigTemporaryFile(tmp);
  }
}

function removeConfigTemporaryFile(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (!isObject(error) || !('code' in error) || error.code !== 'ENOENT') throw error;
  }
}

function updateConfig<T>(
  mutate: (config: UserPreferences) => T,
  shouldWrite: (result: T) => boolean = () => true,
): T {
  const configPath = getConfigPath();
  return withRegistryWriteLockSync(() => {
    const config = readJsonFile(configPath) ?? {};
    const result = mutate(config);
    if (shouldWrite(result)) writeConfig(config);
    return result;
  }, { lockPath: `${configPath}.lock` });
}

interface AsyncConfigUpdate<T> {
  result: T;
  write: boolean;
}

async function updateConfigAsync<T>(
  mutate: (
    config: UserPreferences,
  ) => Promise<AsyncConfigUpdate<T>> | AsyncConfigUpdate<T>,
): Promise<T> {
  const configPath = getConfigPath();
  return withRegistryWriteLock(async () => {
    const config = readJsonFile(configPath) ?? {};
    const update = await mutate(config);
    if (update.write) writeConfig(config);
    return update.result;
  }, { lockPath: `${configPath}.lock` });
}

export function loadPreferences(): UserPreferences {
  const config = readConfig();
  return {
    lastModel: config.lastModel,
    lastProvider: config.lastProvider,
    recentModelsByProvider: config.recentModelsByProvider,
    favoriteModels: config.favoriteModels,
    modelAliases: config.modelAliases,
    modelProfiles: config.modelProfiles,
    activeModelProfile: config.activeModelProfile,
    builtinModelOverrides: config.builtinModelOverrides,
    modelContextModes: config.modelContextModes,
    claudeBridgeMode: config.claudeBridgeMode,
    serverBridgeMode: config.serverBridgeMode,
    appPathOverrides: config.appPathOverrides,
    recentLaunchFolders: config.recentLaunchFolders,
    secondwindMode: config.secondwindMode,
    diagnosticLogMode: config.diagnosticLogMode,
    effortPolicy: isString(config.effortPolicy)
      && isUnsupportedEffortPolicy(config.effortPolicy)
      ? config.effortPolicy
      : DEFAULT_UNSUPPORTED_EFFORT_POLICY,
    compactionMode: resolveCompactionMode(undefined, config.compactionMode, {}),
    server: config.server,
  };
}

export function savePreferences(prefs: Partial<Pick<UserPreferences, 'lastModel' | 'lastProvider' | 'recentModelsByProvider' | 'favoriteModels' | 'modelAliases' | 'builtinModelOverrides' | 'modelContextModes' | 'claudeBridgeMode' | 'serverBridgeMode' | 'appPathOverrides' | 'recentLaunchFolders' | 'secondwindMode' | 'diagnosticLogMode' | 'effortPolicy' | 'compactionMode'>>): void {
  updateConfig(config => {
    if (prefs.lastModel !== undefined) config.lastModel = prefs.lastModel;
    if (prefs.lastProvider !== undefined) config.lastProvider = prefs.lastProvider;
    if (prefs.recentModelsByProvider !== undefined) config.recentModelsByProvider = prefs.recentModelsByProvider;
    if (prefs.favoriteModels !== undefined) config.favoriteModels = prefs.favoriteModels;
    if (prefs.modelAliases !== undefined) config.modelAliases = prefs.modelAliases;
    if (prefs.builtinModelOverrides !== undefined) {
      if (Object.keys(prefs.builtinModelOverrides).length) {
        config.builtinModelOverrides = prefs.builtinModelOverrides;
      } else {
        delete config.builtinModelOverrides;
      }
    }
    if (prefs.modelContextModes !== undefined) config.modelContextModes = prefs.modelContextModes;
    if (prefs.claudeBridgeMode !== undefined) config.claudeBridgeMode = prefs.claudeBridgeMode;
    if (prefs.serverBridgeMode !== undefined) config.serverBridgeMode = prefs.serverBridgeMode;
    if (prefs.appPathOverrides !== undefined) config.appPathOverrides = prefs.appPathOverrides;
    if (prefs.recentLaunchFolders !== undefined) config.recentLaunchFolders = prefs.recentLaunchFolders;
    if (prefs.secondwindMode !== undefined) config.secondwindMode = prefs.secondwindMode;
    if (prefs.diagnosticLogMode !== undefined) config.diagnosticLogMode = prefs.diagnosticLogMode;
    if (prefs.effortPolicy !== undefined) config.effortPolicy = prefs.effortPolicy;
    if (prefs.compactionMode !== undefined) config.compactionMode = prefs.compactionMode;
  });
}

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

function normalizedBuiltinOverrides<Value>(value: Value): BuiltinModelOverrides | null {
  if (value === undefined) return {};
  if (!isRecord(value)) return null;
  const result: BuiltinModelOverrides = {};
  for (const [alias, target] of Object.entries(value)) {
    if (!isBuiltinAliasName(alias) || !isString(target) || !target.trim()) return null;
    result[alias] = target.trim();
  }
  return result;
}

function isBuiltinAliasName(value: string): value is BuiltinAliasName {
  return value === 'sonnet' || value === 'opus' || value === 'haiku' || value === 'fable';
}

function parseStoredProfile<Value>(value: Value): ModelProfile | null {
  if (!isRecord(value) || !isString(value['savedAt']) || !value['savedAt'].trim()) return null;
  const favorites = value['favoriteModels'];
  const aliases = value['modelAliases'];
  if (!Array.isArray(favorites) || !favorites.every(isFavoriteModel)) return null;
  if (!Array.isArray(aliases) || !aliases.every(isModelAlias)) return null;
  const overrides = normalizedBuiltinOverrides(value['builtinModelOverrides']);
  if (overrides === null) return null;
  const profile: ModelProfile = {
    savedAt: value['savedAt'],
    favoriteModels: structuredClone(favorites),
    modelAliases: structuredClone(aliases),
  };
  if (Object.keys(overrides).length) profile.builtinModelOverrides = structuredClone(overrides);
  return profile;
}

function currentOwnProfile(config: UserPreferences, name: string): ModelProfile | null {
  if (!PROFILE_NAME_RE.test(name) || RESERVED_PROFILE_NAMES.has(name)) return null;
  if (!isRecord(config.modelProfiles)
    || !Object.prototype.hasOwnProperty.call(config.modelProfiles, name)) return null;
  return parseStoredProfile(config.modelProfiles[name]);
}

export function setModelProfile(name: string, profile: ModelProfile): void {
  updateConfig(config => {
    const profiles: Record<string, ModelProfile> = Object.create(null);
    if (isRecord(config.modelProfiles)) Object.assign(profiles, config.modelProfiles);
    const saved: ModelProfile = {
      savedAt: profile.savedAt,
      favoriteModels: structuredClone(profile.favoriteModels),
      modelAliases: structuredClone(profile.modelAliases),
    };
    if (profile.builtinModelOverrides && Object.keys(profile.builtinModelOverrides).length) {
      saved.builtinModelOverrides = structuredClone(profile.builtinModelOverrides);
    }
    profiles[name] = saved;
    config.modelProfiles = profiles;
    config.activeModelProfile = name;
  });
}

export type ApplyModelProfileResult =
  | { status: 'applied'; profile: ModelProfile }
  | { status: 'missing' };

export async function applyModelProfile(name: string): Promise<ApplyModelProfileResult> {
  return updateConfigAsync<ApplyModelProfileResult>(config => {
    const profile = currentOwnProfile(config, name);
    if (!profile) return { result: { status: 'missing' }, write: false };
    config.favoriteModels = structuredClone(profile.favoriteModels);
    config.modelAliases = structuredClone(profile.modelAliases);
    if (profile.builtinModelOverrides && Object.keys(profile.builtinModelOverrides).length) {
      config.builtinModelOverrides = structuredClone(profile.builtinModelOverrides);
    } else {
      delete config.builtinModelOverrides;
    }
    config.activeModelProfile = name;
    return { result: { status: 'applied', profile }, write: true };
  });
}

export function deleteModelProfile(name: string): boolean {
  return updateConfig(config => {
    if (!currentOwnProfile(config, name) || !isRecord(config.modelProfiles)) return false;
    const profiles = { ...config.modelProfiles };
    delete profiles[name];
    config.modelProfiles = profiles;
    if (config.activeModelProfile === name) delete config.activeModelProfile;
    return true;
  }, Boolean);
}

export function setBuiltinModelOverride(
  builtin: BuiltinAliasName,
  target: string | null,
): BuiltinModelOverrides {
  return updateConfig(config => {
    const next: BuiltinModelOverrides = {};
    for (const alias of ['sonnet', 'opus', 'haiku', 'fable'] as const) {
      const saved = config.builtinModelOverrides?.[alias];
      if (isString(saved)) next[alias] = saved;
    }
    if (target === null) delete next[builtin];
    else next[builtin] = target.trim();
    if (Object.keys(next).length) config.builtinModelOverrides = next;
    else delete config.builtinModelOverrides;
    return next;
  });
}

export function clearBuiltinOverridesTargeting(aliasName: string): Array<[BuiltinAliasName, string]> {
  return updateConfig(config => {
    const overrides = config.builtinModelOverrides ?? {};
    const targetName = aliasName.trim().toLowerCase();
    const cleared: Array<[BuiltinAliasName, string]> = [];
    for (const builtin of ['sonnet', 'opus', 'haiku', 'fable'] as const) {
      const target = overrides[builtin];
      if (isString(target) && target.trim().toLowerCase() === targetName) {
        cleared.push([builtin, target]);
      }
    }
    if (!cleared.length) return cleared;
    const next: BuiltinModelOverrides = { ...overrides };
    for (const [builtin] of cleared) delete next[builtin];
    if (Object.keys(next).length) config.builtinModelOverrides = next;
    else delete config.builtinModelOverrides;
    return cleared;
  });
}

export function upsertModelAlias(alias: ModelAlias): ModelAlias[] {
  return updateConfig(config => {
    const aliases = Array.isArray(config.modelAliases) ? config.modelAliases : [];
    const next = aliases.filter(entry => !modelAliasMatchesName(entry, alias.name));
    next.push(alias);
    config.modelAliases = next;
    return next;
  });
}

export function removeModelAliasesByStoredName(
  name: string,
): { aliases: ModelAlias[]; removedCount: number } {
  return updateConfig(config => {
    const aliases = Array.isArray(config.modelAliases) ? config.modelAliases : [];
    const next = aliases.filter(entry => !modelAliasMatchesStoredName(entry, name));
    if (next.length !== aliases.length) config.modelAliases = next;
    return { aliases: next, removedCount: aliases.length - next.length };
  });
}

export function addFavoriteModel(favorite: FavoriteModel, max?: number): AddFavoriteResult {
  return updateConfig(config => {
    const favorites = Array.isArray(config.favoriteModels) ? config.favoriteModels : [];
    const result = addFavorite(favorites, favorite, max);
    if (result.ok) config.favoriteModels = result.list;
    return result;
  });
}

export function removeFavoriteModel(favorite: FavoriteModel): FavoriteModel[] {
  return updateConfig(config => {
    const favorites = Array.isArray(config.favoriteModels) ? config.favoriteModels : [];
    const next = removeFavorite(favorites, favorite);
    config.favoriteModels = next;
    return next;
  });
}

export type SetFavoriteModelEnabledResult =
  | {
    ok: true;
    changed: boolean;
    previous: FavoriteModel[];
    list: FavoriteModel[];
    routingRevision: string;
  }
  | {
    ok: false;
    reason: 'cap';
    previous: FavoriteModel[];
    list: FavoriteModel[];
    routingRevision: string;
  };

function routingRevision(config: UserPreferences): string {
  const effortPolicy = isString(config.effortPolicy)
    && isUnsupportedEffortPolicy(config.effortPolicy)
    ? config.effortPolicy
    : DEFAULT_UNSUPPORTED_EFFORT_POLICY;
  const modelContextModes = Object.entries(config.modelContextModes ?? {})
    .filter(([, value]) => value === 'standard'
      || value === 'max'
      || (Number.isSafeInteger(value) && value > 0))
    .toSorted(([left], [right]) => left.localeCompare(right));
  return JSON.stringify([
    config.favoriteModels ?? [],
    config.modelAliases ?? [],
    config.builtinModelOverrides ?? {},
    effortPolicy,
    modelContextModes,
  ]);
}

export function loadRoutingRevision(): string {
  return routingRevision(readConfig());
}

export function setFavoriteModelEnabled(
  favorite: FavoriteModel,
  enabled: boolean,
  max?: number,
): SetFavoriteModelEnabledResult {
  return updateConfig(config => {
    const previous = Array.isArray(config.favoriteModels)
      ? structuredClone(config.favoriteModels)
      : [];
    if (enabled) {
      const addition = addFavorite(previous, favorite, max);
      if (!addition.ok) {
        return addition.reason === 'duplicate'
          ? { ok: true, changed: false, previous, list: previous, routingRevision: routingRevision(config) }
          : { ok: false, reason: 'cap', previous, list: previous, routingRevision: routingRevision(config) };
      }
      config.favoriteModels = addition.list;
      return {
        ok: true,
        changed: true,
        previous,
        list: addition.list,
        routingRevision: routingRevision(config),
      };
    }
    const list = removeFavorite(previous, favorite);
    const changed = list.length !== previous.length;
    if (changed) config.favoriteModels = list;
    return { ok: true, changed, previous, list, routingRevision: routingRevision(config) };
  }, result => result.ok && result.changed);
}

export function restoreFavoriteModelsIfRoutingUnchanged(
  expectedRevision: string,
  replacement: FavoriteModel[],
): boolean {
  return updateConfig(config => {
    if (routingRevision(config) !== expectedRevision) return false;
    config.favoriteModels = structuredClone(replacement);
    return true;
  }, Boolean);
}

export function getAppPathOverride(appId: string): string | undefined {
  const value = loadPreferences().appPathOverrides?.[appId];
  return isString(value) && value.trim() ? value : undefined;
}

export function setAppPathOverride(appId: string, path: string | null): Record<string, string> {
  return updateConfig(config => {
    const next = { ...config.appPathOverrides };
    const trimmed = path?.trim() ?? '';
    if (trimmed) next[appId] = trimmed;
    else delete next[appId];
    config.appPathOverrides = next;
    if (Object.keys(next).length === 0) delete config.appPathOverrides;
    return next;
  });
}

/**
 * Resolve the bridge mode for a command. An explicit flag applies to that run only —
 * it is persisted as the command's default ONLY when the caller opts in (--save-mode).
 * With no flag, the saved per-command default applies. Claude uses the daemon's
 * single endpoint; the standalone server keeps its proxy default.
 */
export function resolveBridgeMode(
  command: 'claude' | 'server',
  explicit: BridgeMode | undefined,
  opts: { persist?: boolean } = {},
): BridgeMode {
  const key = command === 'claude' ? 'claudeBridgeMode' : 'serverBridgeMode';
  if (explicit) {
    if (opts.persist === true) savePreferences({ [key]: explicit });
    return explicit;
  }
  return loadPreferences()[key] ?? (command === 'claude' ? 'endpoint' : 'proxy');
}

const MAX_RECENT_MODELS = 3;
const MAX_RECENT_LAUNCH_FOLDERS = 6;

export function recordLaunchFolder(folder: string): string[] {
  const trimmed = folder.trim();
  if (!trimmed) return loadPreferences().recentLaunchFolders ?? [];
  return updateConfig(config => {
    const prev = config.recentLaunchFolders ?? [];
    const next = [trimmed, ...prev.filter(path => path !== trimmed)].slice(0, MAX_RECENT_LAUNCH_FOLDERS);
    config.recentLaunchFolders = next;
    return next;
  });
}

export function recordLaunchSelection(
  _agent: 'claude',
  providerId: string,
  modelId: string,
  _prefs?: UserPreferences,
): void {
  updateConfig(config => {
    const recent: Record<string, string[]> = {};
    if (isRecord(config.recentModelsByProvider)) {
      for (const [savedProviderId, savedModels] of Object.entries(config.recentModelsByProvider)) {
        if (Array.isArray(savedModels) && savedModels.every(isString)) recent[savedProviderId] = savedModels;
      }
    }
    const previous = Array.isArray(recent[providerId]) ? recent[providerId] : [];
    recent[providerId] = [modelId, ...previous.filter(id => id !== modelId)].slice(0, MAX_RECENT_MODELS);
    config.lastProvider = providerId;
    config.lastModel = modelId;
    config.recentModelsByProvider = recent;
  });
}

const SERVER_PASSWORD_SERVICE = 'clodex-server-password';
const SERVER_PASSWORD_ACCOUNT = 'server-password';

async function getServerPasswordKeyring(): Promise<import('@napi-rs/keyring').Entry | null> {
  try {
    const { Entry } = await import('@napi-rs/keyring');
    return new Entry(SERVER_PASSWORD_SERVICE, SERVER_PASSWORD_ACCOUNT);
  } catch {
    return null;
  }
}

export async function getSavedServerPassword(): Promise<string | null> {
  const keyring = await getServerPasswordKeyring();
  if (!keyring) return readConfig().server?.savedPassword ?? null;

  const savedPassword = await updateConfigAsync(config => {
    const server = config.server;
    const password = server?.savedPassword;
    if (!password) return { result: null, write: false };
    try {
      keyring.setPassword(password);
      delete server.savedPassword;
      if (Object.keys(server).length === 0) delete config.server;
      return { result: password, write: true };
    } catch {
      // Fallback: keep in config.json if keyring fails
      return { result: password, write: false };
    }
  });
  if (savedPassword) return savedPassword;

  try {
    return keyring.getPassword();
  } catch {
    return null;
  }
}

export async function setSavedServerPassword(password: string): Promise<void> {
  const keyring = await getServerPasswordKeyring();
  if (keyring) {
    try {
      keyring.setPassword(password);
      return;
    } catch {
      // Fallback
    }
  }
  await updateConfigAsync(config => {
    config.server = {
      ...config.server,
      savedPassword: password,
    };
    return { result: undefined, write: true };
  });
}

export async function clearSavedServerPassword(): Promise<void> {
  const keyring = await getServerPasswordKeyring();
  if (keyring) {
    try {
      keyring.deletePassword();
    } catch {
      // Ignore
    }
  }
  await updateConfigAsync(config => {
    if (!config.server) return { result: undefined, write: false };
    delete config.server.savedPassword;
    if (Object.keys(config.server).length === 0) delete config.server;
    return { result: undefined, write: true };
  });
}

export function getServerExposedProviders(): string[] | null {
  const list = readConfig().server?.exposedProviders;
  return list && list.length > 0 ? list : null;
}

export function setServerExposedProviders(providerIds: string[]): void {
  updateConfig(config => {
    config.server = {
      ...config.server,
      exposedProviders: providerIds,
    };
  });
}

export function getServerMaskGatewayIds(): boolean {
  return readConfig().server?.maskGatewayIds ?? true;
}

export function setServerMaskGatewayIds(mask: boolean): void {
  updateConfig(config => {
    config.server = {
      ...config.server,
      maskGatewayIds: mask,
    };
  });
}

export function getServerFavoritesOnly(): boolean {
  return readConfig().server?.favoritesOnly ?? false;
}

export function setServerFavoritesOnly(favoritesOnly: boolean): void {
  updateConfig(config => {
    config.server = {
      ...config.server,
      favoritesOnly,
    };
  });
}

export function getServerListenMode(): 'local' | 'network' {
  return readConfig().server?.listenMode === 'network' ? 'network' : 'local';
}

export function setServerListenMode(listenMode: 'local' | 'network'): void {
  updateConfig(config => {
    config.server = {
      ...config.server,
      listenMode,
    };
  });
}
