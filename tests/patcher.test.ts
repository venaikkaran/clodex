import { describe, it, expect, beforeEach, afterEach, vi } from 'bun:test';
import * as p from '@clack/prompts';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyPatch,
  buildPatchModelConfig,
  buildDesiredPatchConfig,
  computePatchConfigHash,
  evaluatePatchState,
  getPatchManifestPath,
  publishPristineRestore,
  reportRejectedModelAliases,
  summarizePatchResults,
  tryAcquirePatchLock,
  type PatchManifest,
} from '../src/patcher/index.js';
import {
  applyClodexPatches,
  PATCH_TRANSFORMS_VERSION,
  type PatchScriptModelConfig,
} from '../src/patcher/transforms.js';
import { createHoisted, type JsonObject } from './test-helpers.js';

/**
 * The digest a pre-versioning clodex wrote into `patch-state.json`: the bare
 * key-sorted 4-field tuple, with no version wrapper. This is DELIBERATELY FROZEN
 * — it models bytes that already exist on real users' disks, so it must NOT be
 * updated to track future changes to the production canonical tuple. (The
 * "version participates in the digest" property is pinned by the
 * transform-set-version test below, which is immune to tuple drift.)
 */
function computeLegacyPatchConfigHash(config: PatchScriptModelConfig): string {
  const canonical = Object.keys(config).toSorted().map(key => {
    const entry = config[key]!;
    return [key, entry.alias ?? null, entry.context ?? null, entry.display ?? null];
  });
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

const tweakccMocks = createHoisted(() => ({
  tryDetectInstallation: vi.fn(),
  readContent: vi.fn(),
  writeContent: vi.fn(),
}));

vi.mock('tweakcc', () => tweakccMocks);

describe('buildPatchModelConfig', () => {
  it('preserves distinct aliases that intentionally share one target', () => {
    const { config, rejectedAliases } = buildPatchModelConfig(
      [{ providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' }],
      [
        { name: 'sol', providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
        { name: 'work', providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
        { name: 'review', providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
      ],
      () => ({ contextWindow: 272_000, displayName: 'GPT-5.6 Sol (OpenAI)' }),
    );

    expect(config['clodex:openai-oauth:gpt-5.6-sol']?.aliases)
      .toEqual(['sol', 'work', 'review']);
    expect(rejectedAliases).toEqual([]);
  });

  const favorites = [
    { providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
    { providerId: 'openai-oauth', modelId: 'gpt-5.6-luna' },
    { providerId: 'openai', modelId: 'mystery-model' },
  ];
  const aliases = [
    { name: 'sol', providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
  ];
  const meta = new Map([
    ['openai-oauth:gpt-5.6-sol', {
      contextWindow: 272_000,
      displayName: 'GPT-5.6 Sol (OpenAI (ChatGPT))',
      effort: {
        levels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
        defaultLevel: 'medium',
      },
    }],
    ['openai-oauth:gpt-5.6-luna', {
      contextWindow: 272_000,
      displayName: 'GPT-5.6 Luna (OpenAI (ChatGPT))',
      effort: {
        levels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
        defaultLevel: 'medium',
      },
    }],
  ]);
  const rejectedAliases = [
    { name: 'Orbit', providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
    { name: 'ORBIT', providerId: 'openai-oauth', modelId: 'gpt-5.6-luna' },
    { name: 'default', providerId: 'openai', modelId: 'davinci-002' },
    { name: 'bad:name', providerId: 'openai', modelId: 'mystery-model' },
    { name: 'ArChIvEd', providerId: 'openai', modelId: 'not-a-favorite' },
  ];
  const rejectedAliasRejections = [
    { alias: rejectedAliases[0]!, reason: 'conflicting-targets' as const },
    { alias: rejectedAliases[1]!, reason: 'conflicting-targets' as const },
    { alias: rejectedAliases[2]!, reason: 'reserved-name' as const },
    { alias: rejectedAliases[3]!, reason: 'invalid-name' as const },
    { alias: rejectedAliases[4]!, reason: 'target-not-favorite' as const },
  ];

  it('builds clodex-prefixed entries with aliases, context windows, and display labels', () => {
    const { config, unknownWindows } = buildPatchModelConfig(
      favorites,
      aliases,
      (providerId, modelId) => meta.get(`${providerId}:${modelId}`),
    );

    expect(config['clodex:openai-oauth:gpt-5.6-sol']).toEqual({
      alias: 'sol',
      context: 272_000,
      display: 'GPT-5.6 Sol (OpenAI (ChatGPT))',
      effort: {
        levels: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultLevel: 'high',
      },
    });
    expect(config['clodex:openai-oauth:gpt-5.6-luna']).toEqual({
      context: 272_000,
      display: 'GPT-5.6 Luna (OpenAI (ChatGPT))',
      effort: {
        levels: ['low', 'medium', 'high', 'xhigh', 'max'],
        defaultLevel: 'high',
      },
    });
    // Unknown window → no context (Claude Code's 200k default) + warning entry
    expect(config['clodex:openai:mystery-model']).toEqual({});
    expect(unknownWindows).toEqual(['clodex:openai:mystery-model']);
  });

  it('retains a known 200k window so Claude does not classify the model as unknown', () => {
    const { config, unknownWindows } = buildPatchModelConfig(
      [{ providerId: 'openai', modelId: 'davinci-002' }],
      [],
      () => ({ contextWindow: 200_000 }),
    );
    expect(config['clodex:openai:davinci-002']).toEqual({ context: 200_000 });
    expect(unknownWindows).toEqual([]);
  });

  it('patches Grok 4.6 with its SuperGrok context and effort metadata', () => {
    const { config, unknownWindows } = buildPatchModelConfig(
      [{ providerId: 'xai-oauth', modelId: 'grok-4.6' }],
      [],
      () => ({
        contextWindow: 500_000,
        displayName: 'Grok 4.6 (xAI (SuperGrok))',
        effort: {
          levels: ['low', 'medium', 'high', 'xhigh'],
          defaultLevel: 'high',
        },
      }),
    );

    expect(config['clodex:xai-oauth:grok-4.6']).toEqual({
      context: 500_000,
      display: 'Grok 4.6 (xAI (SuperGrok))',
      effort: {
        levels: ['low', 'medium', 'high', 'xhigh'],
        defaultLevel: 'high',
      },
    });
    expect(unknownWindows).toEqual([]);
  });

  it('omits a blank display label rather than baking an empty string', () => {
    const { config } = buildPatchModelConfig(
      [{ providerId: 'openai', modelId: 'davinci-002' }],
      [],
      () => ({ contextWindow: 272_000, displayName: '   ' }),
    );
    expect(config['clodex:openai:davinci-002']).toEqual({ context: 272_000 });
  });

  it.each([
    {
      name: 'an incomplete base',
      levels: ['high', 'xhigh'],
      defaultLevel: 'high',
    },
    {
      name: 'a transport-only default',
      levels: ['none', 'low', 'medium', 'high'],
      defaultLevel: 'none',
    },
  ])('omits client effort metadata for $name', ({ levels, defaultLevel }) => {
    const { config } = buildPatchModelConfig(
      [{ providerId: 'openai', modelId: 'reasoning-model' }],
      [],
      () => ({
        contextWindow: 200_000,
        effort: { levels, defaultLevel },
      }),
    );
    expect(config['clodex:openai:reasoning-model']).toEqual({ context: 200_000 });
  });

  it('canonicalizes aliases and omits ambiguous case-fold collisions', () => {
    const { config } = buildPatchModelConfig(
      favorites,
      [
        { name: 'Sol', providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' },
        { name: 'LUNA', providerId: 'openai-oauth', modelId: 'gpt-5.6-luna' },
        { name: 'luna', providerId: 'openai', modelId: 'mystery-model' },
      ],
      (providerId, modelId) => meta.get(`${providerId}:${modelId}`),
    );

    expect(config['clodex:openai-oauth:gpt-5.6-sol']?.alias).toBe('sol');
    expect(config['clodex:openai-oauth:gpt-5.6-luna']?.alias).toBeUndefined();
    expect(config['clodex:openai:mystery-model']?.alias).toBeUndefined();
  });

  it('returns every rejected saved alias so the patch command can report it', () => {
    const desired = buildPatchModelConfig(
      favorites,
      rejectedAliases,
      (providerId, modelId) => meta.get(`${providerId}:${modelId}`),
    );

    expect(desired.rejectedAliases).toEqual(rejectedAliases);
    expect(desired.rejectedAliasRejections).toEqual(rejectedAliasRejections);
  });

  it('reports each rejected alias with its exact stored name and reason', () => {
    const warn = vi.spyOn(p.log, 'warn').mockImplementation(() => {});

    try {
      reportRejectedModelAliases(rejectedAliasRejections);

      expect(warn.mock.calls.map(([message]) => String(message))).toEqual([
        'Saved model alias "Orbit" was not patched — conflicting targets. The saved entry was preserved.',
        'Saved model alias "ORBIT" was not patched — conflicting targets. The saved entry was preserved.',
        'Saved model alias "default" was not patched — reserved client name. The saved entry was preserved.',
        'Saved model alias "bad:name" was not patched — invalid name. The saved entry was preserved.',
        'Saved model alias "ArChIvEd" was not patched — target is not a saved favorite. The saved entry was preserved.',
      ]);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('buildDesiredPatchConfig', () => {
  const previousHome = process.env.CLODEX_HOME;
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'clodex-desired-patch-'));
    process.env.CLODEX_HOME = home;
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.CLODEX_HOME;
    else process.env.CLODEX_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  function writeInputs(
    model: JsonObject,
    provider: {
      id?: string;
      templateId?: string;
      name?: string;
      npm?: string;
      authType?: string;
    } = {},
  ): void {
    const providerId = provider.id ?? 'openai';
    writeFileSync(
      join(home, 'config.json'),
      JSON.stringify({
        favoriteModels: [{ providerId, modelId: model.id }],
      }),
    );
    writeFileSync(
      join(home, 'providers.json'),
      JSON.stringify({
        schemaVersion: 1,
        providers: [{
          id: providerId,
          templateId: provider.templateId ?? 'openai',
          name: provider.name ?? 'OpenAI',
          enabled: true,
          authType: provider.authType,
          authRef: 'env:OPENAI_API_KEY',
          api: { npm: provider.npm ?? '@ai-sdk/openai' },
          modelsCache: {
            fetchedAt: '2026-07-27T00:00:00.000Z',
            models: [model],
          },
          addedAt: '2026-07-27T00:00:00.000Z',
        }],
      }),
    );
  }

  it('preserves the native high default when provider metadata defaults to medium', () => {
    writeInputs({
      id: 'gpt-5.6-sol',
      upstreamModelId: 'gpt-5.6-sol',
      name: 'GPT-5.6 Sol',
      contextWindow: 272_000,
      modelFormat: 'openai',
    });

    const desired = buildDesiredPatchConfig();

    expect(desired.config['clodex:openai:gpt-5.6-sol']?.effort).toEqual({
      levels: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultLevel: 'high',
    });
  });

  it('does not leak provider-only extended levels through the production config path', () => {
    writeInputs({
      id: 'gpt-5.5',
      upstreamModelId: 'gpt-5.5',
      name: 'GPT-5.5',
      contextWindow: 272_000,
      modelFormat: 'openai',
    });

    const desired = buildDesiredPatchConfig();

    expect(desired.config['clodex:openai:gpt-5.5']?.effort).toEqual({
      levels: ['low', 'medium', 'high'],
      defaultLevel: 'high',
    });
  });

  it('uses the catalog id when an older cache entry lacks upstreamModelId', () => {
    writeInputs({
      id: 'gpt-5.5',
      name: 'GPT-5.5',
      contextWindow: 272_000,
      modelFormat: 'openai',
    });

    const desired = buildDesiredPatchConfig();

    expect(desired.config['clodex:openai:gpt-5.5']?.effort).toEqual({
      levels: ['low', 'medium', 'high'],
      defaultLevel: 'high',
    });
  });

  it('projects context metadata for a legacy OpenAI OAuth provider', () => {
    writeInputs({
      id: 'gpt-5.6-sol',
      name: 'GPT-5.6 Sol',
      contextWindow: 1_000_000,
      modelFormat: 'openai',
    }, {
      id: 'openai-oauth',
      templateId: 'legacy-openai',
      authType: 'oauth',
    });

    const desired = buildDesiredPatchConfig();

    expect(desired.config['clodex:openai-oauth:gpt-5.6-sol']?.context).toBe(258_400);
  });

  it('omits effort when enriched catalog metadata explicitly disables reasoning', () => {
    writeInputs({
      id: 'kimi-k2',
      upstreamModelId: 'kimi-k2',
      name: 'Kimi K2',
      contextWindow: 128_000,
      modelFormat: 'openai',
    }, {
      id: 'qiniu-ai',
      templateId: 'qiniu-ai',
      name: 'Qiniu',
      npm: '@ai-sdk/openai-compatible',
    });

    const desired = buildDesiredPatchConfig();

    expect(desired.config['clodex:qiniu-ai:kimi-k2']?.effort).toBeUndefined();
  });
});

describe('computePatchConfigHash', () => {
  it('is stable across key ordering and changes with an Agent identity', () => {
    const a = { 'clodex:p:m1': { alias: 'x', context: 1000 }, 'clodex:p:m2': {} };
    const b = { 'clodex:p:m2': {}, 'clodex:p:m1': { alias: 'x', context: 1000 } };
    expect(computePatchConfigHash(a)).toBe(computePatchConfigHash(b));
    expect(computePatchConfigHash(a)).not.toBe(
      computePatchConfigHash({ ...a, 'clodex:p:m1': { alias: 'y', context: 1000 } }),
    );
    expect(computePatchConfigHash(a)).toBe(
      computePatchConfigHash({ ...a, 'clodex:p:m1': { alias: 'x', context: 2000 } }),
    );
  });

  it('changes when only the display label changes (so an old patch reads as stale)', () => {
    const base = { 'clodex:p:m1': { alias: 'x', context: 1000 } };
    expect(computePatchConfigHash(base)).not.toBe(
      computePatchConfigHash({ 'clodex:p:m1': { alias: 'x', context: 1000, display: 'M One (P)' } }),
    );
    expect(computePatchConfigHash({ 'clodex:p:m1': { alias: 'x', context: 1000, display: 'M One (P)' } })).not.toBe(
      computePatchConfigHash({ 'clodex:p:m1': { alias: 'x', context: 1000, display: 'M One (Q)' } }),
    );
  });

  it('ignores context and effort metadata handled by native settings', () => {
    const base = {
      'clodex:p:m1': {
        alias: 'x',
        context: 1000,
        effort: {
          levels: ['low', 'medium', 'high'],
          defaultLevel: 'medium',
        },
      },
    };
    expect(computePatchConfigHash(base)).toBe(
      computePatchConfigHash({
        'clodex:p:m1': {
          alias: 'x',
          context: 2000,
          effort: {
            levels: ['low', 'medium', 'high', 'xhigh'],
            defaultLevel: 'high',
          },
        },
      }),
    );
  });
  it('differs from the legacy model-config-only hash', () => {
    const config = { 'clodex:p:m1': { alias: 'x', context: 1000, display: 'M One (P)' } };
    expect(computePatchConfigHash(config)).not.toBe(computeLegacyPatchConfigHash(config));
  });

  it('changes when the transform-set version changes', () => {
    const config = { 'clodex:p:m1': { alias: 'x', context: 1000 } };
    expect(computePatchConfigHash(config)).toBe(computePatchConfigHash(config, PATCH_TRANSFORMS_VERSION));
    expect(computePatchConfigHash(config, PATCH_TRANSFORMS_VERSION + 1)).not.toBe(
      computePatchConfigHash(config, PATCH_TRANSFORMS_VERSION),
    );
  });
});

describe('PATCH_TRANSFORMS_VERSION', () => {
  // Folding the version into the config hash only helps if somebody actually
  // bumps it. Nothing else couples an edit of patch-transforms.ts to the
  // constant, and a forgotten bump reproduces exactly the silent staleness this
  // mechanism exists to prevent — with a fully green suite. So pin the file.
  //
  // WHEN THIS FAILS: patch-transforms.ts changed. Decide, deliberately:
  //   * transform set changed materially (site added/removed, or a site's regex,
  //     replacement, or ordering changed) -> bump PATCH_TRANSFORMS_VERSION AND
  //     update the digest below, in the same commit;
  //   * comment/formatting/type-only edit -> update the digest below and leave
  //     the version alone (no need to make every install repatch).
  //
  // Scope caveat: this hashes THIS FILE only. patch-transforms.ts imports
  // `isReservedModelAlias`, so a change reaching the transforms from
  // model-aliases.ts will not trip this guard. That import feeds a `fail()` gate
  // only, so it can turn a patch into a hard PatchApplyError but cannot silently
  // alter the bytes of a patch that succeeds — the failure mode this guard exists
  // to prevent. It catches the common case (a direct edit), not every possible one.
  it('is re-pinned deliberately whenever patch-transforms.ts changes', () => {
    // Normalize line endings: a Windows checkout with core.autocrlf=true would
    // otherwise fail this guard with zero source change, which is exactly the
    // "re-pin without thinking" reflex the guard is meant to avoid.
    const source = readFileSync(
      new URL('../src/patcher/transforms.ts', import.meta.url),
      'utf8',
    ).replace(/\r\n/g, '\n');
    const digest = createHash('sha256').update(source).digest('hex');
    expect({ version: PATCH_TRANSFORMS_VERSION, digest }).toEqual({
      version: 18,
      digest: '57240f7fcdee43aada31618c13712a8ecc2b27ffa3b3d0c3095c6a3338d67651',
    });
  });
});

describe('evaluatePatchState', () => {
  const manifest: PatchManifest = {
    binaryPath: '/opt/claude/claude',
    claudeVersion: '2.1.183',
    configHash: 'hash-1',
    patchedSize: 1234,
    patchedSha256: 'sha',
    backupPath: '/backups/claude-2.1.183.orig',
    patchedAt: '2026-07-19T00:00:00.000Z',
  };

  it('reports unpatched without a manifest or for a different binary', () => {
    expect(evaluatePatchState(null, { binaryPath: '/opt/claude/claude', claudeVersion: '2.1.183', configHash: 'hash-1' })).toBe('unpatched');
    expect(evaluatePatchState(manifest, { binaryPath: '/other/claude', claudeVersion: '2.1.183', configHash: 'hash-1' })).toBe('unpatched');
  });

  it('reports current when version, size, and config hash match', () => {
    expect(evaluatePatchState(manifest, {
      binaryPath: '/opt/claude/claude',
      claudeVersion: '2.1.183',
      configHash: 'hash-1',
      binarySize: 1234,
    })).toBe('current');
  });

  it('reports stale-config when the desired config hash changed', () => {
    expect(evaluatePatchState(manifest, {
      binaryPath: '/opt/claude/claude',
      claudeVersion: '2.1.183',
      configHash: 'hash-2',
      binarySize: 1234,
    })).toBe('stale-config');
  });

  it('reports stale-config for a manifest hashed before transform-set versioning', () => {
    const config = { 'clodex:p:m1': { alias: 'x', context: 1000 } };
    const legacyManifest = { ...manifest, configHash: computeLegacyPatchConfigHash(config) };
    expect(evaluatePatchState(legacyManifest, {
      binaryPath: '/opt/claude/claude',
      claudeVersion: '2.1.183',
      configHash: computePatchConfigHash(config),
      binarySize: 1234,
    })).toBe('stale-config');
  });

  it('reports stale-config after the context classifier transform changes', () => {
    const config = { 'clodex:p:m1': { alias: 'x', context: 200_000 } };
    expect(evaluatePatchState({
      ...manifest,
      configHash: computePatchConfigHash(config, PATCH_TRANSFORMS_VERSION - 1),
    }, {
      binaryPath: '/opt/claude/claude',
      claudeVersion: '2.1.183',
      configHash: computePatchConfigHash(config),
      binarySize: 1234,
    })).toBe('stale-config');
  });

  it('reports stale-binary when claude was updated or replaced', () => {
    expect(evaluatePatchState(manifest, {
      binaryPath: '/opt/claude/claude',
      claudeVersion: '2.2.0',
      configHash: 'hash-1',
    })).toBe('stale-binary');
    expect(evaluatePatchState(manifest, {
      binaryPath: '/opt/claude/claude',
      claudeVersion: '2.1.183',
      configHash: 'hash-1',
      binarySize: 9999,
    })).toBe('stale-binary');
  });
});

describe('publishPristineRestore', () => {
  it('leaves the live executable untouched when copying the candidate fails partway', () => {
    const dir = mkdtempSync(join(tmpdir(), 'clodex-restore-copy-failure-'));
    const backup = join(dir, 'backup');
    const live = join(dir, 'claude');
    const pristine = 'pristine executable';
    const working = 'working patched executable';
    writeFileSync(backup, pristine);
    writeFileSync(live, working);
    try {
      expect(() => publishPristineRestore(
        backup,
        live,
        createHash('sha256').update(pristine).digest('hex'),
        '2.1.250',
        {
          copyFile: (_source, destination) => {
            writeFileSync(destination, 'partial');
            throw new Error('injected copy failure');
          },
        },
      )).toThrow('injected copy failure');
      expect(readFileSync(live, 'utf8')).toBe(working);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves the live executable untouched when candidate verification fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'clodex-restore-verification-failure-'));
    const backup = join(dir, 'backup');
    const live = join(dir, 'claude');
    const pristine = 'pristine executable';
    const working = 'working patched executable';
    writeFileSync(backup, pristine);
    writeFileSync(live, working);
    try {
      expect(() => publishPristineRestore(
        backup,
        live,
        createHash('sha256').update(pristine).digest('hex'),
        '2.1.250',
        { probeVersion: () => '2.1.249' },
      )).toThrow(/does not run as claude 2\.1\.250/);
      expect(readFileSync(live, 'utf8')).toBe(working);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('tryAcquirePatchLock', () => {
  let dir: string;
  let lockPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'clodex-patch-lock-'));
    lockPath = join(dir, 'patch.lock');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('acquires and releases the lock', () => {
    const release = tryAcquirePatchLock(lockPath);
    expect(release).not.toBeNull();
    expect(existsSync(lockPath)).toBe(true);
    const content = JSON.parse(readFileSync(lockPath, 'utf8'));
    expect(content.pid).toBe(process.pid);
    release!();
    expect(existsSync(lockPath)).toBe(false);
  });

  it('refuses the lock while a live process holds it', () => {
    const release = tryAcquirePatchLock(lockPath, { isAlive: () => true });
    expect(release).not.toBeNull();
    expect(tryAcquirePatchLock(lockPath, { isAlive: () => true })).toBeNull();
    release!();
  });

  it('steals a lock left by a dead process', () => {
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, startedAt: Date.now() }));
    const release = tryAcquirePatchLock(lockPath, { isAlive: () => false });
    expect(release).not.toBeNull();
    release!();
  });

  it('steals a stale lock older than the timeout even when the pid is alive', () => {
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now() - 11 * 60 * 1000 }));
    const release = tryAcquirePatchLock(lockPath, { isAlive: () => true });
    expect(release).not.toBeNull();
    release!();
  });

  it('steals an unreadable lock file', () => {
    writeFileSync(lockPath, 'not-json');
    const release = tryAcquirePatchLock(lockPath, { isAlive: () => true });
    expect(release).not.toBeNull();
    release!();
  });
});

describe('summarizePatchResults', () => {
  it('formats per-site lines plus the applied/skipped/failed summary', () => {
    expect(summarizePatchResults([
      { status: 'OK', name: 'PATCH 1: Agent tool model enum' },
      { status: 'SKIP', name: 'PATCH 6: alias resolver switch', extra: 'no aliases configured' },
      { status: 'FAIL', name: 'PATCH 5: model picker options', extra: 'anchor not found' },
    ])).toEqual([
      '  OK   PATCH 1: Agent tool model enum',
      '  SKIP PATCH 6: alias resolver switch — no aliases configured',
      '  FAIL PATCH 5: model picker options — anchor not found',
      'clodex patch: 1 applied, 1 skipped, 1 failed',
      'clodex patch: FAILED patches: PATCH 5: model picker options',
    ]);
  });
});

// A minified stand-in for the Claude Code bundle carrying every anchor the
// patch transforms key on, so they can be executed end to end.
const CLAUDE_CORE_FIXTURE = [
  '.enum(["sonnet","opus","haiku","fable"]).optional().describe(`Optional model override for this agent. Defaults to inherit.`)',
  'var KNOWN=["sonnet","opus","haiku","fable","opusplan"];',
  'function rz(x){switch(x){case"best":{return "opus"}default:return null}}',
  'function opts(e,t,r){let n=cur(),o=(n==="opus")?[n,r]:[r];for(let i of o)Dlh(e,i,t);return e}',
  'function childEnv(){let a=isRemote(process.env.CLAUDE_CODE_REMOTE)?1:2;if(!a)return process.env;let p={...process.env};delete p.CLAUDE_CODE_OAUTH_TOKEN;delete p.CLAUDE_CODE_SUBSCRIPTION_TYPE;delete p.CLAUDE_BG_PTY_AUTH;for(let k of Object.keys(p))if(k.startsWith("OTEL_"))delete p[k];delete p.CLAUDE_CODE_OTEL_DIAG_STDERR;return p}',
  'function RS(e,t){let r=FAc();if(r!==void 0)return r;if(EHi(e,t))return Dve;return $Ac(e,t)}',
  'function Lbo(){if(lK("hipaa"))return!1;return QE_()&&iEs().enabled}',
  'function Fw(e){let t=Rd();if(oSs(e))return!Syo(t.enabledMcpServers).includes(e);return Syo(t.disabledMcpServers).includes(e)}',
  'function aY(e,t,r=Mv()){let n=lo(e),o=JE(e,r);if(process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW){let l=UNe("CLAUDE_CODE_AUTO_COMPACT_WINDOW",process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW,Tfo,Nds);if(l.status!=="invalid"){let c=Math.max(Tfo,l.effective);return{window:Math.min(o,c),configured:c,source:"env"}}}if(mL()&&!q.CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT&&!o5S(e,r)&&!gUr(e)&&!wht(e,n))return{window:o,configured:o,source:"unknown-model"};return{window:o,configured:o,source:"auto"}}',
  'function Wes(e,t){try{if(gUr(e))return;let r=fd(e);if(!m0().claim(`unrecognized-model-signal:${r}`))return;if(wht(e)||wht(r))return;N("tengu_api_unrecognized_model",{model:gu(e),querySource:_Y(t)});let n=`${JAE} ${Re({model:e,query_source:t})}`.replace(Dft,"");if(zn()&&q.CLAUDE_CODE_SESSION_KIND!=="bg")xXe(`${n}\\n`);else E(n,{level:"warn"})}catch(r){Ae(Ei(Cn(r),"unrecognized-model signal failed"))}}var JAE="[claude-code:unrecognized_model]";',
  'function D0(){return Boolean(Z.DISABLE_COMPACT||Z.DISABLE_AUTO_COMPACT)}function JI(){if(D0())return!1;return Hc("autoCompactEnabled",!0).value}',
  'function uMu(e,t,r,n=t,o){let i=o??Sfo(t,r),s=r.enabled?i:t,a=s-20000,l=r.testBlockingOverride,c=l!==void 0&&!isNaN(l)&&l>0?l:n-3000,u=Math.max(0,Math.round((s-e)/s*100));if(e>=c)return{level:"blocked",pctLeft:u};if(r.enabled&&e>=i)return{level:"compact",pctLeft:u};if(e>=a)return{level:"warn",pctLeft:u};return{level:"ok"}}',
  'function gMu(e,t,r,n){let o=Uds(t,r,n),i=o.enabled?r:void 0,s=CSe(t,i);if(!JGe(t,r))return e>=Hds(s,o);let{window:a}=aY(t,i);if(a<bRe)return!1;return e>=Hds(s,o)}',
  'const workflowAgent={agentType:"workflow-subagent",whenToUse:"Internal subagent for workflow script orchestration.",tools:["*"],disallowedTools:[T_,ft,fd],source:"built-in",baseDir:"built-in",getSystemPrompt:()=>Dn},workflowStructured={...workflowAgent,getSystemPrompt:()=>Ln},stall=180000,attempts=5;function runWorkflow(){}',
  'function runWorkflow(events){let last,messages=[],tokens=0,baseTokens=0,baseTools=0,toolCalls=0,progress=[];const responded={responded(){}};const countUsage=(usage)=>usage.total;const emit=(state,data)=>progress.push(data.tokens);for(const msg of events){if(msg.type==="user"){continue}if(msg.type==="assistant"){if(last=msg,messages?.push(msg),!msg.isApiErrorMessage){responded?.responded(),tokens=countUsage(msg.message.usage);let model=msg.message.model;emit("progress",{tokens:baseTokens+tokens,toolCalls:baseTools+toolCalls})}}}return{tokens,progress}}/*workflow-end*/',
  'function $c(){if(Jn()!=="firstParty")return!1;return!Q.CLAUDE_CODE_DISABLE_FAST_MODE}',
  'function wEs(e){if(e.fastMode!==!0)return!1;if(!e.fastModePerSessionOptIn)return!0;if(sn("policySettings")?.fastModePerSessionOptIn===!0)return!1;return sn("flagSettings")?.fastMode===!0}',
  'function T0(e){if(!$c())return!1;let t=e??O3(),r=ls(t);if(y2(Bo(r),"fast_mode"))return!0;let n=r.toLowerCase();return n.includes("opus-4-8")||n.includes("opus-5")}',
  'function jNr(e,t,r=!0,n){if(USe(),!r)dfr({fastMode:e});else if(r)js("userSettings",{fastMode:e});UNr({fastMode:e},t)}',
  'async function Tsi(e,t,r,n,o=!0,i){let s=$Se();if(s)return`Fast mode unavailable: ${s}`;jNr(e,r,o,i);return e?`Fast mode ON${o?"":" (this session only)"}`:"Fast mode OFF"}',
  'function buildFastRequest(fu){return{model:"x",...fu!==void 0&&{speed:fu}}}',
  'function NV(){return"Opus 5"}',
  'const fastDialog={subtitle:`High-speed mode for ${fastLabel}. Draws from usage credits at a higher rate. Separate rate limits apply.`};',
  'function LV(e){let t=sn("flagSettings")?.fastMode===!0;if(Rn()&&pfr()&&!t)return"sdk_opt_in_required";return null}',
].join('\n');

const digestOf = (text: string) => createHash('sha256').update(text).digest('hex');

/**
 * The re-patch tests below all start from the same state: a live binary holding
 * a previous clodex patch, plus an ESTABLISHED pristine backup — content-addressed
 * (so no version probe is needed to trust it) and recorded in the manifest. That
 * is what makes `applyPatch` plan a `restore`, i.e. seed the candidate from the
 * backup rather than from the patched binary. Spelling it out matters: with a
 * manifest that does not identify the live bytes as clodex's own patch, the
 * planner would fall through to inspecting them and could snapshot a PATCHED
 * binary as "pristine" — the exact thing the backup rules exist to prevent.
 */
const PATCHED_BINARY = 'previously-patched-native';
const PRISTINE_BINARY = 'pristine-native';
const PRISTINE_BACKUP_NAME = `claude-test-version-${digestOf(PRISTINE_BINARY).slice(0, 16)}.orig`;

function priorPatchManifest(binaryPath: string, backupPath: string): PatchManifest {
  return {
    binaryPath,
    claudeVersion: 'test-version',
    configHash: 'previous-config-hash',
    patchedSize: Buffer.byteLength(PATCHED_BINARY),
    patchedSha256: digestOf(PATCHED_BINARY),
    backupPath,
    pristineSha256: digestOf(PRISTINE_BINARY),
    patchedAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('applyPatch', () => {
  it('does not write the binary or a current manifest when a required anchor fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clodex-effort-anchor-failure-'));
    const binaryPath = join(dir, 'claude');
    const previousAppHome = process.env.CLODEX_HOME;
    const previousTweakccHome = process.env.TWEAKCC_CONFIG_DIR;
    writeFileSync(binaryPath, 'pristine-native');
    process.env.CLODEX_HOME = join(dir, 'app-home');
    process.env.TWEAKCC_CONFIG_DIR = join(dir, 'tweakcc-home');

    tweakccMocks.tryDetectInstallation.mockReset();
    tweakccMocks.readContent.mockReset();
    tweakccMocks.writeContent.mockReset();
    tweakccMocks.tryDetectInstallation.mockImplementation(
      async ({ path }: { path: string }) => {
        expect(path).not.toBe(binaryPath);
        expect(readFileSync(path, 'utf8')).toBe('pristine-native');
        return {
          path,
          version: 'test-version',
          kind: 'native',
        };
      },
    );
    tweakccMocks.readContent.mockResolvedValue(
      CLAUDE_CORE_FIXTURE.replace('function uMu(e,t,r,n=t,o)', 'function uMu(e,t,r,n,o)'),
    );

    try {
      const outcome = await applyPatch(
        binaryPath,
        'test-version',
        {
          config: {
            'clodex:test:extended': {
              alias: 'extended',
              effort: {
                levels: ['low', 'medium', 'high', 'xhigh', 'max'],
                defaultLevel: 'high',
              },
            },
          },
          unknownWindows: [],
        },
        'desired-config-hash',
        { trace: false, manifest: null },
      );

      expect(outcome.ok).toBe(false);
      expect(outcome.message).toContain('required patch failed: PATCH X2');
      expect(outcome.detailLines).toContain(
        'clodex patch: FAILED patches: PATCH X2: native context guard',
      );
      expect(tweakccMocks.writeContent).not.toHaveBeenCalled();
      expect(readFileSync(binaryPath, 'utf8')).toBe('pristine-native');
      expect(existsSync(getPatchManifestPath())).toBe(false);
    } finally {
      if (previousAppHome === undefined) delete process.env.CLODEX_HOME;
      else process.env.CLODEX_HOME = previousAppHome;
      if (previousTweakccHome === undefined) delete process.env.TWEAKCC_CONFIG_DIR;
      else process.env.TWEAKCC_CONFIG_DIR = previousTweakccHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves the working binary and manifest when a re-patch fails validation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clodex-repatch-validation-failure-'));
    const binaryPath = join(dir, 'claude');
    const tweakccHome = join(dir, 'tweakcc-home');
    const pristinePath = join(tweakccHome, PRISTINE_BACKUP_NAME);
    const previousAppHome = process.env.CLODEX_HOME;
    const previousTweakccHome = process.env.TWEAKCC_CONFIG_DIR;
    const previousManifest = '{"existing":"manifest"}\n';
    mkdirSync(tweakccHome, { recursive: true });
    writeFileSync(binaryPath, 'previously-patched-native');
    writeFileSync(pristinePath, 'pristine-native');
    process.env.CLODEX_HOME = dir;
    process.env.TWEAKCC_CONFIG_DIR = tweakccHome;
    writeFileSync(getPatchManifestPath(), previousManifest);

    tweakccMocks.tryDetectInstallation.mockReset();
    tweakccMocks.readContent.mockReset();
    tweakccMocks.writeContent.mockReset();
    tweakccMocks.tryDetectInstallation.mockImplementation(
      async ({ path }: { path: string }) => {
        expect(path).not.toBe(binaryPath);
        expect(readFileSync(path, 'utf8')).toBe('pristine-native');
        return {
          path,
          version: 'test-version',
          kind: 'native',
        };
      },
    );
    tweakccMocks.readContent.mockResolvedValue(
      CLAUDE_CORE_FIXTURE.replace('function uMu(e,t,r,n=t,o)', 'function uMu(e,t,r,n,o)'),
    );

    try {
      const outcome = await applyPatch(
        binaryPath,
        'test-version',
        {
          config: {
            'clodex:test:extended': {
              alias: 'extended',
              effort: {
                levels: ['low', 'medium', 'high', 'xhigh', 'max'],
                defaultLevel: 'high',
              },
            },
          },
          unknownWindows: [],
        },
        'desired-config-hash',
        { trace: false, manifest: priorPatchManifest(binaryPath, pristinePath) },
      );

      expect(outcome.ok).toBe(false);
      expect(outcome.message).toContain('required patch failed: PATCH X2');
      expect(tweakccMocks.writeContent).not.toHaveBeenCalled();
      expect(readFileSync(binaryPath, 'utf8')).toBe('previously-patched-native');
      expect(readFileSync(pristinePath, 'utf8')).toBe('pristine-native');
      expect(readFileSync(getPatchManifestPath(), 'utf8')).toBe(previousManifest);
      expect(readFileSync(join(tweakccHome, 'native-binary.backup'), 'utf8')).toBe('pristine-native');
    } finally {
      if (previousAppHome === undefined) delete process.env.CLODEX_HOME;
      else process.env.CLODEX_HOME = previousAppHome;
      if (previousTweakccHome === undefined) delete process.env.TWEAKCC_CONFIG_DIR;
      else process.env.TWEAKCC_CONFIG_DIR = previousTweakccHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves the working binary and manifest when candidate repacking fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clodex-repatch-write-failure-'));
    const binaryPath = join(dir, 'claude');
    const tweakccHome = join(dir, 'tweakcc-home');
    const pristinePath = join(tweakccHome, PRISTINE_BACKUP_NAME);
    const previousAppHome = process.env.CLODEX_HOME;
    const previousTweakccHome = process.env.TWEAKCC_CONFIG_DIR;
    const previousManifest = '{"existing":"manifest"}\n';
    mkdirSync(tweakccHome, { recursive: true });
    writeFileSync(binaryPath, 'previously-patched-native');
    writeFileSync(pristinePath, 'pristine-native');
    process.env.CLODEX_HOME = dir;
    process.env.TWEAKCC_CONFIG_DIR = tweakccHome;
    writeFileSync(getPatchManifestPath(), previousManifest);

    tweakccMocks.tryDetectInstallation.mockReset();
    tweakccMocks.readContent.mockReset();
    tweakccMocks.writeContent.mockReset();
    tweakccMocks.tryDetectInstallation.mockImplementation(
      async ({ path }: { path: string }) => ({
        path,
        version: 'test-version',
        kind: 'native',
      }),
    );
    tweakccMocks.readContent.mockResolvedValue(CLAUDE_CORE_FIXTURE);
    tweakccMocks.writeContent.mockRejectedValue(new Error('candidate repack failed'));

    try {
      const outcome = await applyPatch(
        binaryPath,
        'test-version',
        {
          config: {
            'clodex:test:extended': {
              alias: 'extended',
              effort: {
                levels: ['low', 'medium', 'high', 'xhigh', 'max'],
                defaultLevel: 'high',
              },
            },
          },
          unknownWindows: [],
        },
        'desired-config-hash',
        { trace: false, manifest: priorPatchManifest(binaryPath, pristinePath) },
      );

      expect(outcome.ok).toBe(false);
      expect(outcome.message).toContain('candidate repack failed');
      expect(tweakccMocks.writeContent).toHaveBeenCalledOnce();
      expect(readFileSync(binaryPath, 'utf8')).toBe('previously-patched-native');
      expect(readFileSync(pristinePath, 'utf8')).toBe('pristine-native');
      expect(readFileSync(getPatchManifestPath(), 'utf8')).toBe(previousManifest);
    } finally {
      if (previousAppHome === undefined) delete process.env.CLODEX_HOME;
      else process.env.CLODEX_HOME = previousAppHome;
      if (previousTweakccHome === undefined) delete process.env.TWEAKCC_CONFIG_DIR;
      else process.env.TWEAKCC_CONFIG_DIR = previousTweakccHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('publishes the replacement and updates the manifest after a successful re-patch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clodex-repatch-success-'));
    const binaryPath = join(dir, 'claude');
    const tweakccHome = join(dir, 'tweakcc-home');
    const pristinePath = join(tweakccHome, PRISTINE_BACKUP_NAME);
    const previousAppHome = process.env.CLODEX_HOME;
    const previousTweakccHome = process.env.TWEAKCC_CONFIG_DIR;
    const previousManifest = '{"existing":"manifest"}\n';
    const replacement = 'newly-patched-native';
    mkdirSync(tweakccHome, { recursive: true });
    writeFileSync(binaryPath, 'previously-patched-native');
    writeFileSync(pristinePath, 'pristine-native');
    process.env.CLODEX_HOME = dir;
    process.env.TWEAKCC_CONFIG_DIR = tweakccHome;
    writeFileSync(getPatchManifestPath(), previousManifest);

    tweakccMocks.tryDetectInstallation.mockReset();
    tweakccMocks.readContent.mockReset();
    tweakccMocks.writeContent.mockReset();
    tweakccMocks.tryDetectInstallation.mockImplementation(
      async ({ path }: { path: string }) => ({
        path,
        version: 'test-version',
        kind: 'native',
      }),
    );
    tweakccMocks.readContent.mockResolvedValue(CLAUDE_CORE_FIXTURE);
    tweakccMocks.writeContent.mockImplementation(
      async (
        { path }: { path: string },
        _content: string,
      ) => {
        writeFileSync(path, replacement);
      },
    );

    try {
      const outcome = await applyPatch(
        binaryPath,
        'test-version',
        {
          config: {
            'clodex:test:extended': {
              alias: 'extended',
              effort: {
                levels: ['low', 'medium', 'high', 'xhigh', 'max'],
                defaultLevel: 'high',
              },
            },
          },
          unknownWindows: [],
        },
        'desired-config-hash',
        { trace: false, manifest: priorPatchManifest(binaryPath, pristinePath) },
      );

      const manifestBytes = readFileSync(getPatchManifestPath(), 'utf8');
      // SAFETY: The test fixture defines the asserted runtime shape.
      const manifest = JSON.parse(manifestBytes) as PatchManifest;
      expect(outcome.ok).toBe(true);
      expect(readFileSync(binaryPath, 'utf8')).toBe(replacement);
      expect(readFileSync(pristinePath, 'utf8')).toBe('pristine-native');
      expect(readFileSync(join(tweakccHome, 'native-binary.backup'), 'utf8')).toBe('pristine-native');
      expect(manifestBytes).not.toBe(previousManifest);
      expect(manifest).toMatchObject({
        binaryPath,
        claudeVersion: 'test-version',
        configHash: 'desired-config-hash',
        patchedSize: Buffer.byteLength(replacement),
        patchedSha256: createHash('sha256').update(replacement).digest('hex'),
        backupPath: pristinePath,
      });
    } finally {
      if (previousAppHome === undefined) delete process.env.CLODEX_HOME;
      else process.env.CLODEX_HOME = previousAppHome;
      if (previousTweakccHome === undefined) delete process.env.TWEAKCC_CONFIG_DIR;
      else process.env.TWEAKCC_CONFIG_DIR = previousTweakccHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('minimal Claude compatibility transforms', () => {
  const agentConfig = {
    'clodex:openai-oauth:gpt-5.6-sol': {
      alias: 'sol',
      display: 'GPT-5.6 Sol (OpenAI)',
    },
  };

  it('patches the five required Claude compatibility behaviors', () => {
    const patched = applyClodexPatches(CLAUDE_CORE_FIXTURE, agentConfig);

    expect(patched.results).toEqual([
      { status: 'OK', name: 'PATCH 1: Agent tool model enum' },
      { status: 'OK', name: 'PATCH 4: Agent tool model description' },
      { status: 'OK', name: 'PATCH X2: native context guard' },
      { status: 'OK', name: 'PATCH X7: Workflow agent stall timeout' },
      { status: 'OK', name: 'PATCH 10: child network environment' },
    ]);
    expect(patched.content).toContain(
      '/*ccpatch:agent-model-enum*/.enum(["sonnet","opus","haiku","fable","sol"])',
    );
    expect(patched.content).toContain(
      'Additional custom models: sol = GPT-5.6 Sol (OpenAI).',
    );
    expect(patched.content).toContain('/*clodex:native-context-guard*/');
    expect(patched.content).toContain(
      'stall=/*clodex:workflow-stall-timeout*/'
      + 'Math.min(Math.max(Number(process.env.CLODEX_WORKFLOW_STALL_TIMEOUT_MS)||600000,180000),1800000)',
    );
    expect(patched.content).toContain('/*ccpatch:child-network-env*/');

    expect(applyClodexPatches(patched.content, agentConfig).results).toEqual([
      { status: 'SKIP', name: 'PATCH 1: Agent tool model enum', extra: 'already patched' },
      { status: 'SKIP', name: 'PATCH 4: Agent tool model description', extra: 'already patched' },
      { status: 'SKIP', name: 'PATCH X2: native context guard', extra: 'already patched' },
      { status: 'SKIP', name: 'PATCH X7: Workflow agent stall timeout', extra: 'already patched' },
      { status: 'SKIP', name: 'PATCH 10: child network environment', extra: 'already patched' },
    ]);
  });

  it('matches Claude Code 2.1.250 exact Agent enum and composed description', () => {
    const exact = CLAUDE_CORE_FIXTURE.replace(
      '.enum(["sonnet","opus","haiku","fable"]).optional().describe(`Optional model override for this agent. Defaults to inherit.`)',
      'le(["sonnet","opus","haiku","fable"]).optional().describe(`Optional model override for this agent. Ignored for subagent_type: "fork".`+(js()?" worker guidance":""))',
    );

    const patched = applyClodexPatches(exact, agentConfig);

    expect(patched.content).toContain(
      '/*ccpatch:agent-model-enum*/le(["sonnet","opus","haiku","fable","sol"])',
    );
    expect(patched.content).toContain(
      'Additional custom models: sol = GPT-5.6 Sol (OpenAI).`+(js()',
    );
  });

  it('matches Claude Code 2.1.250 exact Workflow watchdog anchor', () => {
    const exact = 'agentType:"workflow-subagent",whenToUse:"Internal subagent for workflow script orchestration.",tools:["*"],disallowedTools:[T_,ft,fd],source:"built-in",baseDir:"built-in",getSystemPrompt:()=>Dn},jn={...$t,getSystemPrompt:()=>Ln},Bn=180000,Wo=5;function Uo(){}';
    const patched = applyClodexPatches(CLAUDE_CORE_FIXTURE.replace(
      CLAUDE_CORE_FIXTURE.split('\n').find(line => line.includes('workflowAgent='))!,
      exact,
    ), agentConfig);

    expect(patched.content).toContain(
      'Bn=/*clodex:workflow-stall-timeout*/'
      + 'Math.min(Math.max(Number(process.env.CLODEX_WORKFLOW_STALL_TIMEOUT_MS)||600000,180000),1800000),Wo=5;function Uo',
    );
  });

  it('skips Agent patches when no custom routes are configured', () => {
    expect(applyClodexPatches(CLAUDE_CORE_FIXTURE, {}).results.slice(0, 2)).toEqual([
      { status: 'SKIP', name: 'PATCH 1: Agent tool model enum', extra: 'no custom models configured' },
      { status: 'SKIP', name: 'PATCH 4: Agent tool model description', extra: 'no custom models configured' },
    ]);
  });

  it('bypasses Claude local blocking only when Clodex owns native context', () => {
    const patched = applyClodexPatches(CLAUDE_CORE_FIXTURE, {}).content;
    const source = patched.split('\n').find(line => line.startsWith('function uMu('))!;
    // SAFETY: The fixture defines the exact callable signature evaluated here.
    const guard = Function('Sfo', `${source};return uMu;`)(
      () => 100_000,
    ) as (usage: number, window: number, options: { enabled: boolean }) => { level: string };
    const previous = process.env.CLODEX_NATIVE_CONTEXT_OWNER;
    try {
      delete process.env.CLODEX_NATIVE_CONTEXT_OWNER;
      expect(guard(99_000, 100_000, { enabled: false }).level).toBe('blocked');
      process.env.CLODEX_NATIVE_CONTEXT_OWNER = '1';
      expect(guard(99_000, 100_000, { enabled: false })).toEqual({ level: 'ok', pctLeft: 100 });
    } finally {
      if (previous === undefined) delete process.env.CLODEX_NATIVE_CONTEXT_OWNER;
      else process.env.CLODEX_NATIVE_CONTEXT_OWNER = previous;
    }
  });

  it('restores the pre-Clodex proxy values for child commands', () => {
    const patched = applyClodexPatches(CLAUDE_CORE_FIXTURE, {}).content;
    const source = patched.split('\n').find(line => line.startsWith('function childEnv('))!;
    // SAFETY: The fixture defines childEnv and the two dependencies supplied here.
    const childEnv = Function('isRemote', 'process', `${source};return childEnv;`)(
      () => false,
      {
        env: {
          HTTPS_PROXY: 'http://127.0.0.1:17644',
          CLAUDE_CODE_CLODEX_NETWORK_ENV: JSON.stringify({
            version: 1,
            original: { HTTPS_PROXY: null },
            injected: { HTTPS_PROXY: 'http://127.0.0.1:17644' },
          }),
        },
      },
    ) as () => Record<string, string>;

    expect(childEnv()).not.toHaveProperty('HTTPS_PROXY');
    expect(childEnv()).not.toHaveProperty('CLAUDE_CODE_CLODEX_NETWORK_ENV');
  });
});
