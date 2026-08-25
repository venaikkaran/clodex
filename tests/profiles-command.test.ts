import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getConfigPath } from '../src/config/paths.js';
import { loadPreferences, savePreferences } from '../src/config/config.js';
import { runProfilesCommand, validateProfileName } from '../src/cli/profiles-command.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'clodex-profiles-'));
  process.env['CLODEX_HOME'] = join(root, 'home');
});

afterEach(() => {
  delete process.env['CLODEX_HOME'];
  rmSync(root, { recursive: true, force: true });
});

describe('clodex profiles', () => {
  it('explains that changed built-in remaps require a new launch', async () => {
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(await runProfilesCommand(['--help'])).toBe(0);
      expect(output).toHaveBeenCalledWith(expect.stringContaining(
        'Changed built-in\nremaps require a new claudex launch because the child environment is fixed.',
      ));
    } finally {
      output.mockRestore();
    }
  });

  it('validates and canonicalizes profile names', () => {
    expect(validateProfileName(' Work ')).toBe('work');
    expect(() => validateProfileName('bad name')).toThrow('Invalid profile name');
    expect(() => validateProfileName('constructor')).toThrow('reserved name');
  });

  it('round-trips favorites, aliases, and every built-in override', async () => {
    const favorites = [{ providerId: 'openai-oauth', modelId: 'gpt-test' }];
    const aliases = [{ name: 'fast', ...favorites[0]! }];
    savePreferences({
      favoriteModels: favorites,
      modelAliases: aliases,
      builtinModelOverrides: {
        sonnet: 'fast',
        opus: 'fast',
        haiku: 'fast',
        fable: 'fast',
      },
    });
    expect(await runProfilesCommand(['save', 'work'])).toBe(0);

    savePreferences({ favoriteModels: [], modelAliases: [], builtinModelOverrides: {} });
    expect(await runProfilesCommand(['use', 'work'])).toBe(0);
    expect(loadPreferences()).toMatchObject({
      favoriteModels: favorites,
      modelAliases: aliases,
      builtinModelOverrides: {
        sonnet: 'fast',
        opus: 'fast',
        haiku: 'fast',
        fable: 'fast',
      },
      activeModelProfile: 'work',
    });
  });

  it('ignores malformed stored profiles without changing current routing', async () => {
    mkdirSync(process.env['CLODEX_HOME']!, { recursive: true });
    writeFileSync(getConfigPath(), JSON.stringify({
      favoriteModels: [{ providerId: 'keep', modelId: 'keep' }],
      modelAliases: [],
      modelProfiles: {
        broken: { savedAt: 'now', favoriteModels: [{ providerId: 'missing-model' }], modelAliases: [] },
      },
    }));

    expect(await runProfilesCommand(['list'])).toBe(0);
    expect(await runProfilesCommand(['show', 'broken'])).toBe(1);
    expect(await runProfilesCommand(['use', 'broken'])).toBe(1);
    expect(loadPreferences().favoriteModels).toEqual([{ providerId: 'keep', modelId: 'keep' }]);
  });

  it('deletes a profile and clears its active marker', async () => {
    expect(await runProfilesCommand(['save', 'temporary'])).toBe(0);
    expect(await runProfilesCommand(['delete', 'temporary'])).toBe(0);
    expect(loadPreferences().modelProfiles?.temporary).toBeUndefined();
    expect(loadPreferences().activeModelProfile).toBeUndefined();
  });
});
