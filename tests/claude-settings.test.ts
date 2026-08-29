import { describe, expect, it } from 'bun:test';
import {
  applyClaudeCompactionModeEnv,
  buildClaudeModelPickerOptions,
  getClaudeSettingsPath,
  readClaudeDefaultModel,
  readClaudeEffortLevel,
  syncClaudeModelPickerSettings,
} from '../src/runtime/claude-settings.js';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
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
  it('reads only a valid effort from the isolated Claude settings', () => {
    const root = mkdtempSync(join(tmpdir(), 'clodex-claude-settings-'));
    const path = join(root, 'settings.json');
    writeFileSync(path, JSON.stringify({ effortLevel: 'high' }));
    expect(readClaudeEffortLevel(isolatedEnv(root))).toBe('high');
    writeFileSync(path, JSON.stringify({ effortLevel: 'turbo' }));
    expect(readClaudeEffortLevel(isolatedEnv(root))).toBeUndefined();
  });

  it('reads the startup model from the isolated Claude settings', () => {
    const root = mkdtempSync(join(tmpdir(), 'clodex-claude-settings-'));
    const path = join(root, 'settings.json');
    writeFileSync(path, JSON.stringify({ model: 'fable' }));
    expect(readClaudeDefaultModel(isolatedEnv(root))).toBe('fable');
    writeFileSync(path, JSON.stringify({ model: 'sol[1m]' }));
    expect(readClaudeDefaultModel(isolatedEnv(root))).toBe('sol[1m]');
    writeFileSync(path, JSON.stringify({ model: '  ' }));
    expect(readClaudeDefaultModel(isolatedEnv(root))).toBeUndefined();
    writeFileSync(path, JSON.stringify({ model: 42 }));
    expect(() => readClaudeDefaultModel(isolatedEnv(root))).toThrow('must be a string');
  });

  it('lists every active alias, adds [1m] identities, and keeps unaliased routes', () => {
    expect(buildClaudeModelPickerOptions(routes, [
      { name: 'sol', routeId: routes[0]!.aliasId },
      { name: 'work-sol', routeId: `${routes[0]!.aliasId}[1m]` },
      { name: 'missing', unavailableReason: 'target unavailable' },
    ])).toEqual([
      { model: 'sol[1m]', label: 'sol', description: 'Clodex: GPT-5.6 Sol (OpenAI)' },
      { model: 'work-sol[1m]', label: 'work-sol', description: 'Clodex: GPT-5.6 Sol (OpenAI)' },
      {
        model: 'clodex:test:small',
        label: 'Small (Test)',
        description: 'Clodex: clodex:test:small',
      },
    ]);
  });

  it('does nothing without the isolated CLAUDE_CONFIG_DIR', () => {
    expect(getClaudeSettingsPath({})).toBeUndefined();
    expect(syncClaudeModelPickerSettings(routes, [], { env: {} })).toBe(false);
  });

  it('refuses a settings path symlinked into normal Claude state', () => {
    const root = mkdtempSync(join(tmpdir(), 'clodex-settings-isolation-'));
    const normal = join(root, '.claude');
    const custom = join(root, 'custom');
    mkdirSync(normal);
    symlinkSync(normal, custom);
    try {
      expect(() => syncClaudeModelPickerSettings([], [], {
        env: { HOME: root, CLAUDE_CONFIG_DIR: custom },
      })).toThrow('must not resolve inside the normal ~/.claude directory');
      expect(existsSync(join(normal, 'settings.json'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a settings file symlink that leaves isolated state', () => {
    const home = mkdtempSync(join(tmpdir(), 'clodex-settings-file-isolation-'));
    const isolated = join(home, 'isolated');
    const normal = join(home, '.claude');
    mkdirSync(isolated);
    mkdirSync(normal);
    const normalSettings = join(normal, 'settings.json');
    writeFileSync(normalSettings, '{"normal":true}\n');
    symlinkSync(normalSettings, join(isolated, 'settings.json'));
    try {
      expect(() => syncClaudeModelPickerSettings(routes, [], {
        env: { HOME: home, CLAUDE_CONFIG_DIR: isolated },
      })).toThrow('must stay inside its isolated configuration');
      expect(readFileSync(normalSettings, 'utf8')).toBe('{"normal":true}\n');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('preserves unrelated settings and built-in picker rows atomically', () => {
    const root = mkdtempSync(join(tmpdir(), 'clodex-claude-settings-'));
    const path = join(root, 'settings.json');
    writeFileSync(path, JSON.stringify({
      model: 'sol',
      effortLevel: 'high',
      env: { KEEP_ME: 'yes', DISABLE_AUTO_COMPACT: '1' },
      modelPicker: {
        replaceBuiltInOptions: true,
        futureField: 'kept',
        options: [{ model: 'my-local-model', label: 'Mine', description: 'User row' }],
      },
      permissions: { defaultMode: 'bypassPermissions' },
    }));
    chmodSync(path, 0o640);

    expect(syncClaudeModelPickerSettings(routes, [
      { name: 'sol', routeId: routes[0]!.aliasId },
    ], { env: isolatedEnv(root) })).toBe(true);

    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      model: 'sol[1m]',
      effortLevel: 'high',
      env: {
        KEEP_ME: 'yes',
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1000000',
      },
      modelPicker: {
        replaceBuiltInOptions: false,
        futureField: 'kept',
        options: [
          { model: 'my-local-model', label: 'Mine', description: 'User row' },
          { model: 'sol[1m]', label: 'sol', description: 'Clodex: GPT-5.6 Sol (OpenAI)' },
          {
            model: 'clodex:test:small',
            label: 'Small (Test)',
            description: 'Clodex: clodex:test:small',
          },
        ],
      },
      permissions: { defaultMode: 'bypassPermissions' },
    });
    expect(statSync(path).mode & 0o777).toBe(0o640);
    expect(readdirSync(root)).toEqual(['settings.json']);
    expect(syncClaudeModelPickerSettings(routes, [
      { name: 'sol', routeId: routes[0]!.aliasId },
    ], { env: isolatedEnv(root) })).toBe(false);
  });

  it('keeps concurrent session modes isolated from shared settings', () => {
    const root = mkdtempSync(join(tmpdir(), 'clodex-claude-settings-'));
    const path = join(root, 'settings.json');
    writeFileSync(path, JSON.stringify({
      env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '123' },
    }));

    syncClaudeModelPickerSettings(routes.slice(0, 1), [], {
      env: isolatedEnv(root),
    });
    expect(JSON.parse(readFileSync(path, 'utf8')).env).toEqual({
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1000000',
    });

    const portable: NodeJS.ProcessEnv = {};
    const hybrid: NodeJS.ProcessEnv = {};
    const locked: NodeJS.ProcessEnv = {};
    applyClaudeCompactionModeEnv(portable, routes, 'portable');
    applyClaudeCompactionModeEnv(hybrid, routes, 'hybrid');
    applyClaudeCompactionModeEnv(locked, routes, 'openai-locked');
    expect(portable).toMatchObject({
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '180000',
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1000000',
    });
    expect(hybrid).toEqual(portable);
    expect(locked).toMatchObject({
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1000000',
      CLODEX_NATIVE_CONTEXT_OWNER: '1',
      DISABLE_AUTO_COMPACT: '1',
    });
    expect(locked.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
  });

  it('adds one generated switch guard and preserves user hooks', () => {
    const root = mkdtempSync(join(tmpdir(), 'clodex-claude-settings-'));
    const path = join(root, 'settings.json');
    writeFileSync(path, JSON.stringify({
      hooks: {
        PreModelSwitch: [
          { matcher: 'opus', hooks: [{ type: 'command', command: '/user/check' }] },
          {
            matcher: '',
            hooks: [{
              type: 'command',
              command: '/old/bun',
              args: ['/old/clodex.js', '__pre-model-switch'],
              timeout: 5,
            }],
          },
        ],
        PostModelSwitch: [
          { matcher: '', hooks: [{ type: 'command', command: '/user/observe' }] },
        ],
      },
    }));

    const options = {
      env: isolatedEnv(root),
      modelSwitchHook: {
        command: '/new/bun',
        args: ['/new/clodex.js', '__pre-model-switch'],
      },
    };
    expect(syncClaudeModelPickerSettings(routes, [], options)).toBe(true);
    const settings = JSON.parse(readFileSync(path, 'utf8'));
    expect(settings.hooks).toEqual({
      PreModelSwitch: [
        { matcher: 'opus', hooks: [{ type: 'command', command: '/user/check' }] },
        {
          matcher: '',
          hooks: [{
            type: 'command',
            command: '/new/bun',
            args: ['/new/clodex.js', '__pre-model-switch'],
            timeout: 5,
          }],
        },
      ],
      PostModelSwitch: [
        { matcher: '', hooks: [{ type: 'command', command: '/user/observe' }] },
      ],
    });
    expect(syncClaudeModelPickerSettings(routes, [], options)).toBe(false);
  });

  it('serializes settings read-modify-write across processes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'clodex-claude-settings-lock-'));
    const path = join(root, 'settings.json');
    const marker = join(root, 'worker-ready');
    const lockPath = `${path}.clodex.lock`;
    writeFileSync(path, JSON.stringify({ permissions: { defaultMode: 'default' } }));
    const lockModule = new URL('../src/registry/lock.ts', import.meta.url).href;
    const worker = Bun.spawn([
      process.execPath,
      '--eval',
      `import { withRegistryWriteLockSync } from ${JSON.stringify(lockModule)};
       import { readFileSync, writeFileSync } from 'node:fs';
       withRegistryWriteLockSync(() => {
         writeFileSync(${JSON.stringify(marker)}, 'ready');
         Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
         const settings = JSON.parse(readFileSync(${JSON.stringify(path)}, 'utf8'));
         settings.permissions.concurrent = 'kept';
         writeFileSync(${JSON.stringify(path)}, JSON.stringify(settings));
       }, { lockPath: ${JSON.stringify(lockPath)} });`,
    ], { stdout: 'pipe', stderr: 'pipe' });

    const deadline = Date.now() + 2_000;
    while (!existsSync(marker) && Date.now() < deadline) await Bun.sleep(10);
    expect(existsSync(marker)).toBe(true);
    syncClaudeModelPickerSettings(routes, [], { env: isolatedEnv(root) });
    expect(await worker.exited).toBe(0);

    const settings = JSON.parse(readFileSync(path, 'utf8'));
    expect(settings.permissions).toEqual({ defaultMode: 'default', concurrent: 'kept' });
    expect(settings.modelPicker.options).toHaveLength(2);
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
