import { describe, expect, it } from 'bun:test';
import {
  buildClaudeModelPickerOptions,
  getClaudeSettingsPath,
  syncClaudeModelPickerSettings,
} from '../src/runtime/claude-settings.js';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const routes = [
  {
    aliasId: 'clodex:openai-oauth:gpt-5.6-sol',
    displayName: 'GPT-5.6 Sol (OpenAI)',
    contextWindow: 272_000,
  },
  {
    aliasId: 'clodex:test:small',
    displayName: 'Small (Test)',
    contextWindow: 200_000,
  },
];

function isolatedEnv(root: string): NodeJS.ProcessEnv {
  return { CLAUDE_CONFIG_DIR: root };
}

describe('native Claude model picker settings', () => {
  it('lists every active alias, adds [1m] identities, and keeps unaliased routes', () => {
    expect(buildClaudeModelPickerOptions(routes, [
      { name: 'sol', routeId: routes[0]!.aliasId },
      { name: 'work-sol', routeId: `${routes[0]!.aliasId}[1m]` },
      { name: 'missing', unavailableReason: 'target unavailable' },
    ])).toEqual([
      { model: 'sol[1m]', label: 'sol', description: 'GPT-5.6 Sol (OpenAI)' },
      { model: 'work-sol[1m]', label: 'work-sol', description: 'GPT-5.6 Sol (OpenAI)' },
      {
        model: 'clodex:test:small',
        label: 'Small (Test)',
        description: 'clodex:test:small',
      },
    ]);
  });

  it('does nothing without the isolated CLAUDE_CONFIG_DIR', () => {
    expect(getClaudeSettingsPath({})).toBeUndefined();
    expect(syncClaudeModelPickerSettings(routes, [], { env: {} })).toBe(false);
  });

  it('preserves unrelated settings and built-in picker rows atomically', () => {
    const root = mkdtempSync(join(tmpdir(), 'clodex-claude-settings-'));
    const path = join(root, 'settings.json');
    writeFileSync(path, JSON.stringify({
      model: 'sol',
      effortLevel: 'high',
      env: { KEEP_ME: 'yes', DISABLE_AUTO_COMPACT: '1' },
      modelPicker: { replaceBuiltInOptions: true, futureField: 'kept' },
      permissions: { defaultMode: 'bypassPermissions' },
    }));
    chmodSync(path, 0o640);

    expect(syncClaudeModelPickerSettings(routes, [
      { name: 'sol', routeId: routes[0]!.aliasId },
    ], { env: isolatedEnv(root), compactionMode: 'hybrid' })).toBe(true);

    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      model: 'sol[1m]',
      effortLevel: 'high',
      env: {
        KEEP_ME: 'yes',
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1000000',
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '180000',
      },
      modelPicker: {
        replaceBuiltInOptions: false,
        futureField: 'kept',
        options: [
          { model: 'sol[1m]', label: 'sol', description: 'GPT-5.6 Sol (OpenAI)' },
          {
            model: 'clodex:test:small',
            label: 'Small (Test)',
            description: 'clodex:test:small',
          },
        ],
      },
      permissions: { defaultMode: 'bypassPermissions' },
    });
    expect(statSync(path).mode & 0o777).toBe(0o640);
    expect(readdirSync(root)).toEqual(['settings.json']);
    expect(syncClaudeModelPickerSettings(routes, [
      { name: 'sol', routeId: routes[0]!.aliasId },
    ], { env: isolatedEnv(root), compactionMode: 'hybrid' })).toBe(false);
  });

  it('disables readable auto-compaction only in OpenAI-locked mode', () => {
    const root = mkdtempSync(join(tmpdir(), 'clodex-claude-settings-'));
    const path = join(root, 'settings.json');
    writeFileSync(path, JSON.stringify({
      env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '123' },
    }));

    syncClaudeModelPickerSettings(routes.slice(0, 1), [], {
      env: isolatedEnv(root),
      compactionMode: 'openai-locked',
    });
    expect(JSON.parse(readFileSync(path, 'utf8')).env).toEqual({
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1000000',
      DISABLE_AUTO_COMPACT: '1',
    });

    syncClaudeModelPickerSettings(routes.slice(0, 1), [], {
      env: isolatedEnv(root),
      compactionMode: 'portable',
    });
    expect(JSON.parse(readFileSync(path, 'utf8')).env).toEqual({
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1000000',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '244800',
    });
  });

  it('never overwrites malformed isolated settings', () => {
    const root = mkdtempSync(join(tmpdir(), 'clodex-claude-settings-'));
    const path = join(root, 'settings.json');
    writeFileSync(path, '{broken');

    expect(() => syncClaudeModelPickerSettings(routes, [], {
      env: isolatedEnv(root),
    })).toThrow('Could not read Claude settings');
    expect(readFileSync(path, 'utf8')).toBe('{broken');
  });
});
