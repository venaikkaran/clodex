import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import * as p from '@clack/prompts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHoisted } from './test-helpers.js';

const daemon = createHoisted(() => ({
  restart: vi.fn<(cliPath: string) => Promise<boolean>>(),
}));

vi.mock('../src/daemon/index.js', () => ({
  restartDaemonIfRunning: daemon.restart,
}));

import { runCatalogCommand } from '../src/cli/args.js';
import { runModelsCommand } from '../src/cli/models-command.js';
import { runProfilesCommand } from '../src/cli/profiles-command.js';
import {
  loadPreferences,
  savePreferences,
  setModelProfile,
} from '../src/config/config.js';
import { emptyRegistry, saveRegistry } from '../src/registry/index.js';
import { withRegistryWriteLockSync } from '../src/registry/lock.js';
import type { ModelProfile } from '../src/types.js';

const profile: ModelProfile = {
  savedAt: '2026-08-23T00:00:00.000Z',
  favoriteModels: [{ providerId: 'provider', modelId: 'model' }],
  modelAliases: [{ name: 'fast', providerId: 'provider', modelId: 'model' }],
  builtinModelOverrides: { sonnet: 'fast' },
};

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'clodex-profile-reload-'));
  process.env['CLODEX_HOME'] = join(root, 'home');
  daemon.restart.mockReset();
  setModelProfile('work', profile);
  savePreferences({
    favoriteModels: [],
    modelAliases: [],
    builtinModelOverrides: {},
  });
});

afterEach(() => {
  delete process.env['CLODEX_HOME'];
  rmSync(root, { recursive: true, force: true });
});

describe('profile daemon reload', () => {
  it('does not reload for profile metadata-only save and delete operations', async () => {
    daemon.restart.mockResolvedValue(true);

    expect(await runCatalogCommand(
      () => runProfilesCommand(['save', 'copy']),
      '/tmp/clodex-cli.js',
    )).toBe(0);
    expect(await runCatalogCommand(
      () => runProfilesCommand(['delete', 'copy']),
      '/tmp/clodex-cli.js',
    )).toBe(0);
    expect(daemon.restart).not.toHaveBeenCalled();
  });

  it('waits for a running daemon to reload after applying a profile', async () => {
    daemon.restart.mockImplementation(async () => {
      expect(loadPreferences().modelAliases).toEqual(profile.modelAliases);
      return true;
    });
    const warning = vi.spyOn(p.log, 'warn').mockImplementation(() => {});

    try {
      expect(await runCatalogCommand(
        () => runProfilesCommand(['use', 'work']),
        '/tmp/clodex-cli.js',
      )).toBe(0);
      expect(daemon.restart).toHaveBeenCalledWith('/tmp/clodex-cli.js');
      expect(loadPreferences().modelAliases).toEqual(profile.modelAliases);
      expect(warning).toHaveBeenCalledWith(
        'Applying a profile reloads a running daemon. Existing Claude sessions can use changed routes for names they already know. Changed built-in remaps require a new claudex launch because the child environment is fixed.',
      );
    } finally {
      warning.mockRestore();
    }
  });

  it('reloads a running daemon after the effort policy changes', async () => {
    daemon.restart.mockResolvedValue(true);

    expect(await runCatalogCommand(
      () => runModelsCommand({ effortPolicy: 'down' }),
      '/tmp/clodex-cli.js',
    )).toBe(0);
    expect(loadPreferences().effortPolicy).toBe('down');
    expect(daemon.restart).toHaveBeenCalledWith('/tmp/clodex-cli.js');
  });

  it('reloads a running daemon after a context stop changes', async () => {
    daemon.restart.mockResolvedValue(true);
    const registry = emptyRegistry();
    registry.providers.push({
      id: 'openai-oauth',
      templateId: 'openai',
      name: 'OpenAI (ChatGPT)',
      enabled: true,
      authRef: 'keyring:provider:openai-oauth',
      authType: 'oauth',
      api: { npm: '@ai-sdk/openai' },
      addedAt: '2026-08-24T00:00:00.000Z',
      modelsCache: {
        fetchedAt: '2026-08-24T00:00:00.000Z',
        models: [{
          id: 'gpt-5.6-sol',
          name: 'GPT-5.6 Sol',
          contextWindow: 272_000,
          maxContextWindow: 872_000,
          effectiveContextPercent: 95,
          modelFormat: 'openai',
          npm: '@ai-sdk/openai',
        }],
      },
    });
    withRegistryWriteLockSync(() => saveRegistry(registry));

    expect(await runCatalogCommand(async () => {
      return runModelsCommand({ context: 'openai-oauth:gpt-5.6-sol=max' });
    }, '/tmp/clodex-cli.js')).toBe(0);
    expect(loadPreferences().modelContextModes).toBeUndefined();
    expect(daemon.restart).not.toHaveBeenCalled();

    expect(await runCatalogCommand(async () => {
      return runModelsCommand({ context: 'openai-oauth:gpt-5.6-sol=max', saveContext: true });
    }, '/tmp/clodex-cli.js')).toBe(0);
    expect(loadPreferences().modelContextModes).toEqual({
      'openai-oauth:gpt-5.6-sol': 'max',
    });
    expect(daemon.restart).toHaveBeenCalledWith('/tmp/clodex-cli.js');
  });

  it('does not start a daemon when none is running', async () => {
    daemon.restart.mockResolvedValue(false);

    expect(await runCatalogCommand(
      () => runProfilesCommand(['use', 'work']),
      '/tmp/clodex-cli.js',
    )).toBe(0);
    expect(daemon.restart).toHaveBeenCalledOnce();
  });

  it('fails clearly when reload fails but keeps the profile applied', async () => {
    daemon.restart.mockRejectedValue(new Error('replacement did not become ready'));
    const error = vi.spyOn(p.log, 'error').mockImplementation(() => {});

    try {
      expect(await runCatalogCommand(
        () => runProfilesCommand(['use', 'work']),
        '/tmp/clodex-cli.js',
      )).toBe(1);
      expect(error).toHaveBeenCalledWith(
        'Saved the catalog, but the Clodex daemon could not reload it: replacement did not become ready',
      );
      expect(loadPreferences()).toMatchObject({
        activeModelProfile: 'work',
        modelAliases: profile.modelAliases,
        builtinModelOverrides: profile.builtinModelOverrides,
      });
    } finally {
      error.mockRestore();
    }
  });
});
