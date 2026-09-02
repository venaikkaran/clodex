import { describe, expect, it } from 'bun:test';
import {
  claudeArgsRestoreSession,
  configuredModelIsUsable,
  parseClaudeCodeVersion,
  resolveDaemonLaunchModel,
  supportsClaudexModelSwitchHook,
} from '../src/cli/claude-command.js';
import type { LoadedHttpProxyRoutes } from '../src/http-proxy/index.js';
import type { ProxyRoute } from '../src/proxy/index.js';

function route(modelId: string, contextSuffix = ''): ProxyRoute {
  return {
    aliasId: `clodex:openai-oauth:${modelId}${contextSuffix}`,
    realModelId: modelId,
    displayName: modelId,
    upstreamUrl: '',
    apiKey: 'token',
    modelFormat: 'openai',
    npm: '@ai-sdk/openai',
    providerId: 'openai-oauth',
    authType: 'oauth',
  };
}

function loaded(overrides: Partial<LoadedHttpProxyRoutes> = {}): LoadedHttpProxyRoutes {
  return {
    routes: [route('gpt-5.6-sol')],
    aliases: [],
    unavailable: [],
    unsupported: [],
    unavailableAliases: [],
    favoriteCount: 1,
    builtinModelOverrides: {},
    ...overrides,
  };
}

describe('daemon Claude launch resolution', () => {
  it('requires the first pristine Claude Code release with PreModelSwitch', () => {
    const old = parseClaudeCodeVersion('2.1.256 (Claude Code)');
    const minimum = parseClaudeCodeVersion('2.1.257 (Claude Code)');
    const newer = parseClaudeCodeVersion('2.2.0-beta.1 (Claude Code)');

    expect(old && supportsClaudexModelSwitchHook(old)).toBe(false);
    expect(minimum && supportsClaudexModelSwitchHook(minimum)).toBe(true);
    expect(newer && supportsClaudexModelSwitchHook(newer)).toBe(true);
    expect(parseClaudeCodeVersion('Claude Code, unknown version')).toBeUndefined();
  });

  it('uses the last active alias for the exact enabled favorite', () => {
    const sol = route('gpt-5.6-sol', '[1m]');
    expect(resolveDaemonLaunchModel(loaded({
      routes: [sol, route('gpt-5.6-luna')],
      aliases: [
        { name: 'work-sol', routeId: sol.aliasId, displayName: 'Sol' },
        { name: 'sol', routeId: sol.aliasId, displayName: 'Sol' },
      ],
    }), {
      providerId: 'openai-oauth',
      modelId: 'gpt-5.6-sol',
    })).toEqual({ launchModel: 'sol', routeId: sol.aliasId });
  });

  it('uses the canonical daemon route when the favorite has no alias', () => {
    const sol = route('gpt-5.6-sol');
    expect(resolveDaemonLaunchModel(loaded({ routes: [sol] }), {
      providerId: 'openai-oauth',
      modelId: 'gpt-5.6-sol',
    })).toEqual({ launchModel: sol.aliasId, routeId: sol.aliasId });
  });

  it('fails clearly instead of silently launching a nonfavorite', () => {
    expect(resolveDaemonLaunchModel(loaded(), {
      providerId: 'openai-oauth',
      modelId: 'gpt-not-enabled',
    })).toEqual({
      error: 'Model is not enabled for the Clodex daemon: openai-oauth / gpt-not-enabled. Enable it with clodex models.',
    });
  });

  it('distinguishes an enabled but unavailable favorite', () => {
    expect(resolveDaemonLaunchModel(loaded({
      routes: [],
      unavailable: [{ providerId: 'openai-oauth', modelId: 'gpt-5.6-sol' }],
    }), {
      providerId: 'openai-oauth',
      modelId: 'gpt-5.6-sol',
    })).toEqual({
      error: 'Enabled daemon model is unavailable or missing credentials: openai-oauth / gpt-5.6-sol',
    });
  });

  it('keeps native Claude model requests and the daemon default unchanged', () => {
    expect(resolveDaemonLaunchModel(loaded(), undefined, 'fable')).toEqual({
      launchModel: 'fable',
    });
    const sol = route('gpt-5.6-sol');
    const luna = route('gpt-5.6-luna');
    expect(resolveDaemonLaunchModel(loaded({
      routes: [sol, luna],
      aliases: [
        { name: 'luna', routeId: luna.aliasId, displayName: 'Luna' },
        { name: 'work-sol', routeId: sol.aliasId, displayName: 'Sol' },
        { name: 'sol', routeId: `${sol.aliasId}[1m]`, displayName: 'Sol' },
      ],
    }))).toEqual({
      launchModel: 'sol',
    });
  });

  it('uses the saved launch target unless Claude --model overrides it', () => {
    const sol = route('gpt-5.6-sol');
    const luna = route('gpt-5.6-luna');
    const catalog = loaded({
      routes: [sol, luna],
      aliases: [{ name: 'luna', routeId: luna.aliasId, displayName: 'Luna' }],
    });
    const preferences = { lastProvider: 'openai-oauth', lastModel: 'gpt-5.6-luna' };

    expect(resolveDaemonLaunchModel(catalog, undefined, undefined, preferences)).toEqual({
      launchModel: 'luna',
      routeId: luna.aliasId,
    });
    expect(resolveDaemonLaunchModel(catalog, undefined, 'fable', preferences)).toEqual({
      launchModel: 'fable',
    });
    expect(resolveDaemonLaunchModel(catalog, {
      providerId: 'openai-oauth',
      modelId: 'gpt-5.6-sol',
    }, undefined, preferences)).toEqual({
      launchModel: sol.aliasId,
      routeId: sol.aliasId,
    });
  });

  it('accepts native and active configured models but rejects stale aliases', () => {
    const catalog = loaded({
      aliases: [{ name: 'sol', routeId: route('gpt-5.6-sol').aliasId, displayName: 'Sol' }],
    });
    expect(configuredModelIsUsable('fable', catalog)).toBe(true);
    expect(configuredModelIsUsable('sol[1m]', catalog)).toBe(true);
    expect(configuredModelIsUsable('removed-sol', catalog)).toBe(false);
  });

  it('lets Claude restore the saved model for resumed sessions', () => {
    expect(claudeArgsRestoreSession(['-c'])).toBe(true);
    expect(claudeArgsRestoreSession(['--resume', 'abc-123'])).toBe(true);
    expect(claudeArgsRestoreSession(['--resume=abc-123'])).toBe(true);
    expect(claudeArgsRestoreSession(['--print', 'hello'])).toBe(false);
  });
});
