import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyModelProfile,
  clearBuiltinOverridesTargeting,
  clearSavedServerPassword,
  getAppPathOverride,
  getSavedServerPassword,
  getServerListenMode,
  loadPreferences,
  recordLaunchFolder,
  resolveBridgeMode,
  restoreFavoriteModelsIfRoutingUnchanged,
  savePreferences,
  setFavoriteModelEnabled,
  setModelProfile,
  setAppPathOverride,
  setBuiltinModelOverride,
  setSavedServerPassword,
  setServerListenMode,
} from '../src/config/config.js';
import type { ModelProfile } from '../src/types.js';
import { getAppHome, getConfigPath } from '../src/config/paths.js';

let tempHome: string;
let previousHome: string | undefined;

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), 'clodex-test-'));
  previousHome = process.env['HOME'];
  process.env['HOME'] = tempHome;
  process.env['CLODEX_HOME'] = join(tempHome, 'app-home');
});

afterEach(() => {
  rmSync(tempHome, { recursive: true, force: true });
  if (previousHome === undefined) delete process.env['HOME'];
  else process.env['HOME'] = previousHome;
  delete process.env['CLODEX_HOME'];
});

describe('app paths', () => {
  it('uses CLODEX_HOME when set', () => {
    process.env['CLODEX_HOME'] = join(tempHome, 'custom-home');

    expect(getAppHome()).toBe(join(tempHome, 'custom-home'));
  });

  it('defaults to a .clodex folder under the user home', () => {
    expect(getAppHome({ HOME: tempHome })).toBe(join(tempHome, '.clodex'));
  });

  it('stores config.json inside the app home', () => {
    process.env['CLODEX_HOME'] = join(tempHome, 'app');

    expect(getConfigPath()).toBe(join(tempHome, 'app', 'config.json'));
  });
});

describe('dotfolder config', () => {
  it('applies a routing profile atomically while preserving unrelated config', async () => {
    const profile: ModelProfile = {
      savedAt: '2026-08-23T00:00:00.000Z',
      favoriteModels: [{ providerId: 'provider', modelId: 'model' }],
      modelAliases: [{ name: 'fast', providerId: 'provider', modelId: 'model' }],
      builtinModelOverrides: { sonnet: 'fast' },
    };
    savePreferences({ lastModel: 'keep' });
    setModelProfile('work', profile);

    expect(await applyModelProfile('work')).toEqual({ status: 'applied', profile });
    expect(loadPreferences()).toMatchObject({
      lastModel: 'keep',
      favoriteModels: profile.favoriteModels,
      modelAliases: profile.modelAliases,
      builtinModelOverrides: profile.builtinModelOverrides,
      activeModelProfile: 'work',
    });
  });

  it('does not write when a profile is missing', async () => {
    savePreferences({ lastModel: 'keep' });
    const before = readFileSync(getConfigPath(), 'utf8');
    expect(await applyModelProfile('missing')).toEqual({ status: 'missing' });
    expect(readFileSync(getConfigPath(), 'utf8')).toBe(before);
  });

  it('writes preferences to config.json in the app home', () => {
    savePreferences({ lastProvider: 'openai-oauth', lastModel: 'gpt-5.6-sol' });

    expect(loadPreferences()).toMatchObject({
      lastProvider: 'openai-oauth',
      lastModel: 'gpt-5.6-sol',
    });
    expect(JSON.parse(readFileSync(getConfigPath(), 'utf8'))).toMatchObject({
      lastProvider: 'openai-oauth',
      lastModel: 'gpt-5.6-sol',
    });
  });

  it('saves favorites and aliases', () => {
    savePreferences({
      favoriteModels: [{ providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' }],
      modelAliases: [{ name: 'Sol', providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' }],
    });

    expect(loadPreferences()).toMatchObject({
      favoriteModels: [{ providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' }],
      modelAliases: [{ name: 'Sol', providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' }],
    });
    expect(JSON.parse(readFileSync(getConfigPath(), 'utf8')).modelAliases).toEqual([
      { name: 'Sol', providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
    ]);
  });

  it('mutates favorites under the lock and conditionally rolls them back', () => {
    const original = [{ providerId: 'one', modelId: 'first' }];
    const added = [...original, { providerId: 'one', modelId: 'second' }];
    savePreferences({ favoriteModels: original });

    const mutation = setFavoriteModelEnabled(added[1]!, true, 20);
    expect(mutation).toMatchObject({
      ok: true,
      changed: true,
      previous: original,
      list: added,
    });

    savePreferences({ favoriteModels: [{ providerId: 'newer', modelId: 'profile' }] });
    expect(restoreFavoriteModelsIfRoutingUnchanged(mutation.routingRevision, original)).toBe(false);
    expect(loadPreferences().favoriteModels).toEqual([
      { providerId: 'newer', modelId: 'profile' },
    ]);
  });

  it('persists the daemon-wide Secondwind mode', () => {
    expect(loadPreferences().secondwindMode).toBeUndefined();

    savePreferences({ secondwindMode: 'shadow' });

    expect(loadPreferences().secondwindMode).toBe('shadow');
    expect(JSON.parse(readFileSync(getConfigPath(), 'utf8')).secondwindMode).toBe('shadow');
  });

  it('loads legacy aliases without mutating or filtering their stored form', () => {
    savePreferences({ lastProvider: 'openai-oauth' });
    const legacyPayload = JSON.stringify({
      lastProvider: 'openai-oauth',
      modelAliases: [
        { name: 'LuNa', providerId: 'one', modelId: 'model-a' },
        { name: 'luna', providerId: 'one', modelId: 'model-a' },
        { name: 'Orbit', providerId: 'one', modelId: 'model-a' },
        { name: 'ORBIT', providerId: 'two', modelId: 'model-b' },
        { name: 'best', providerId: 'one', modelId: 'model-a' },
      ],
    });
    writeFileSync(getConfigPath(), legacyPayload);

    const prefs = loadPreferences();
    expect(prefs.lastProvider).toBe('openai-oauth');
    expect(prefs.modelAliases).toEqual(JSON.parse(legacyPayload).modelAliases);
    expect(readFileSync(getConfigPath(), 'utf8')).toBe(legacyPayload);
  });

  it('loads built-in remaps without mutating their stored form', () => {
    const payload = JSON.stringify({
      favoriteModels: [{ providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' }],
      builtinModelOverrides: { sonnet: 'sol', fable: 'luna' },
    });
    savePreferences({ lastModel: 'seed' });
    writeFileSync(getConfigPath(), payload);

    expect(loadPreferences().builtinModelOverrides).toEqual({ sonnet: 'sol', fable: 'luna' });
    expect(readFileSync(getConfigPath(), 'utf8')).toBe(payload);
  });

  it('sets, trims, clears, and follows built-in alias remaps', () => {
    setBuiltinModelOverride('sonnet', ' sol ');
    setBuiltinModelOverride('fable', 'luna');

    expect(clearBuiltinOverridesTargeting('SOL')).toEqual([['sonnet', 'sol']]);
    expect(loadPreferences().builtinModelOverrides).toEqual({ fable: 'luna' });

    setBuiltinModelOverride('fable', null);
    expect(loadPreferences().builtinModelOverrides).toBeUndefined();
  });

  it('saves and clears app path overrides', () => {
    setAppPathOverride('claude', '/tmp/custom-claude');

    expect(getAppPathOverride('claude')).toBe('/tmp/custom-claude');
    expect(loadPreferences().appPathOverrides).toEqual({ claude: '/tmp/custom-claude' });

    setAppPathOverride('claude', null);

    expect(getAppPathOverride('claude')).toBeUndefined();
    expect(loadPreferences().appPathOverrides).toBeUndefined();
  });

  it('records recent launch folders with most recent first', () => {
    recordLaunchFolder('/Users/jbendavi/project-a');
    recordLaunchFolder('/Users/jbendavi/project-b');
    recordLaunchFolder('/Users/jbendavi/project-a');

    expect(loadPreferences().recentLaunchFolders).toEqual([
      '/Users/jbendavi/project-a',
      '/Users/jbendavi/project-b',
    ]);
  });

  it('returns null when no server password is saved', async () => {
    expect(await getSavedServerPassword()).toBeNull();
  });

  it('saves and clears a server password', async () => {
    await setSavedServerPassword('my-lan-password');
    expect(await getSavedServerPassword()).toBe('my-lan-password');

    await clearSavedServerPassword();
    expect(await getSavedServerPassword()).toBeNull();
  });

  it('saves server listen-mode preference', () => {
    expect(getServerListenMode()).toBe('local');

    setServerListenMode('network');
    expect(getServerListenMode()).toBe('network');

    setServerListenMode('local');
    expect(getServerListenMode()).toBe('local');
  });

  it('creates the app home lazily', () => {
    expect(existsSync(process.env['CLODEX_HOME']!)).toBe(false);

    savePreferences({ lastProvider: 'openai' });

    expect(existsSync(process.env['CLODEX_HOME']!)).toBe(true);
  });

  it('persists a valid effort policy and ignores a malformed saved value', () => {
    expect(loadPreferences().effortPolicy).toBe('down');
    savePreferences({ effortPolicy: 'down' });
    expect(loadPreferences().effortPolicy).toBe('down');

    writeFileSync(getConfigPath(), JSON.stringify({ effortPolicy: 'nearest' }));
    expect(loadPreferences().effortPolicy).toBe('down');
  });

  it('defaults, validates, and saves the compaction mode', () => {
    expect(loadPreferences().compactionMode).toBe('hybrid');
    savePreferences({ compactionMode: 'portable' });
    expect(loadPreferences().compactionMode).toBe('portable');

    writeFileSync(getConfigPath(), JSON.stringify({ compactionMode: 'opaque' }));
    expect(loadPreferences().compactionMode).toBe('hybrid');
  });
});

describe('bridge-mode memory', () => {
  it('defaults Claude to its single endpoint and standalone server to proxy mode', () => {
    expect(resolveBridgeMode('claude', undefined)).toBe('endpoint');
    expect(resolveBridgeMode('server', undefined)).toBe('proxy');
  });

  it('never auto-persists an explicit mode flag', () => {
    expect(resolveBridgeMode('claude', 'endpoint')).toBe('endpoint');
    expect(resolveBridgeMode('claude', undefined)).toBe('endpoint');

    expect(resolveBridgeMode('server', 'endpoint', { persist: false })).toBe('endpoint');
    expect(resolveBridgeMode('server', undefined)).toBe('proxy');
  });

  it('persists only with an explicit save gesture (--save-mode), per command', () => {
    expect(resolveBridgeMode('claude', 'endpoint', { persist: true })).toBe('endpoint');
    expect(resolveBridgeMode('claude', undefined)).toBe('endpoint');
    // server is remembered independently — still the proxy default
    expect(resolveBridgeMode('server', undefined)).toBe('proxy');

    expect(resolveBridgeMode('server', 'endpoint', { persist: true })).toBe('endpoint');
    expect(resolveBridgeMode('server', undefined)).toBe('endpoint');

    // saved default is overridable for one run without losing the saved value
    expect(resolveBridgeMode('claude', 'proxy')).toBe('proxy');
    expect(resolveBridgeMode('claude', undefined)).toBe('endpoint');

    // and replaceable with another --save-mode
    expect(resolveBridgeMode('claude', 'proxy', { persist: true })).toBe('proxy');
    expect(resolveBridgeMode('claude', undefined)).toBe('proxy');
    expect(resolveBridgeMode('server', undefined)).toBe('endpoint');
  });
});
