// tests/cli.test.ts
import { describe, it, expect, vi, afterEach } from 'bun:test';
import {
  catalogUsesNativeContextOwner,
  parseArgs,
  rootHelpText,
  claudeHelpText,
  serverHelpText,
  modelsHelpText,
  patchHelpText,
  main,
} from '../src/cli.js';
import { VERSION } from '../src/constants.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('catalogUsesNativeContextOwner', () => {
  const nativeRoute = {
    providerId: 'openai-oauth',
    authType: 'oauth' as const,
    modelFormat: 'openai' as const,
    npm: '@ai-sdk/openai',
    realModelId: 'gpt-5.6-sol',
    contextWindow: 272_000,
  };

  it('reports native compaction when any selectable OpenAI OAuth route supports it', () => {
    const enabled = { CLODEX_OPENAI_COMPACTION: '1' };
    expect(catalogUsesNativeContextOwner([nativeRoute, nativeRoute], enabled)).toBe(true);
    expect(catalogUsesNativeContextOwner([
      nativeRoute,
      {
        providerId: 'anthropic', authType: 'oauth', modelFormat: 'anthropic',
        npm: '@ai-sdk/anthropic', realModelId: 'claude-opus-4-6', contextWindow: 200_000,
      },
    ], enabled)).toBe(true);
    expect(catalogUsesNativeContextOwner([
      {
        providerId: 'xai-oauth', authType: 'oauth', modelFormat: 'openai',
        npm: '@ai-sdk/xai', realModelId: 'grok-4.6', contextWindow: 500_000,
      },
    ], enabled)).toBe(false);
    expect(catalogUsesNativeContextOwner([nativeRoute], {})).toBe(true);
    expect(catalogUsesNativeContextOwner([nativeRoute], {
      CLODEX_OPENAI_COMPACTION: '0',
    })).toBe(false);
    expect(catalogUsesNativeContextOwner([{
      ...nativeRoute,
      authType: 'api',
      npm: '@ai-sdk/openai',
      realModelId: 'gpt-5.6-sol',
    }])).toBe(false);
    expect(catalogUsesNativeContextOwner([{
      ...nativeRoute,
      authType: 'oauth',
      npm: '@ai-sdk/openai',
      realModelId: 'davinci-002',
    }])).toBe(true);
    expect(catalogUsesNativeContextOwner([{
      ...nativeRoute,
      realModelId: 'gpt-future-unproven',
    }], enabled)).toBe(true);
    expect(catalogUsesNativeContextOwner([{
      ...nativeRoute,
      realModelId: 'gpt-5.6-luna',
      useResponsesLite: true,
    }], enabled)).toBe(true);
    expect(catalogUsesNativeContextOwner([{
      ...nativeRoute,
      realModelId: 'gpt-5.6-luna',
    }], enabled)).toBe(true);
    expect(catalogUsesNativeContextOwner([{
      ...nativeRoute,
      useResponsesLite: true,
    }], enabled)).toBe(true);
    expect(catalogUsesNativeContextOwner([], enabled)).toBe(false);
  });

  it('owns a single proven Responses-Lite Luna route', () => {
    expect(catalogUsesNativeContextOwner([{
      ...nativeRoute,
      realModelId: 'gpt-5.6-luna',
      useResponsesLite: true,
    }])).toBe(true);
  });
});

describe('parseArgs', () => {
  it('parses bare root command as the dashboard', () => {
    expect(parseArgs([])).toEqual({
      command: 'root',
      showHelp: false,
      showVersion: false,
      dryRun: false,
      trace: false,
      claudeArgs: [],
    });
  });

  it('parses root help and version', () => {
    expect(parseArgs(['--help'])).toMatchObject({ command: 'root', showHelp: true });
    expect(parseArgs(['-h'])).toMatchObject({ command: 'root', showHelp: true });
    expect(parseArgs(['--version'])).toMatchObject({ command: 'root', showVersion: true });
    expect(parseArgs(['-v'])).toMatchObject({ command: 'root', showVersion: true });
  });

  it('parses daemon lifecycle shortcuts', () => {
    expect(parseArgs(['start'])).toMatchObject({ command: 'start' });
    expect(parseArgs(['stop'])).toMatchObject({ command: 'stop' });
    expect(parseArgs(['start', '--unknown']).error).toBe(
      'Unknown start option: --unknown',
    );
  });

  it('parses claude command with no passthrough args', () => {
    expect(parseArgs(['claude'])).toMatchObject({
      command: 'claude',
      showHelp: false,
      dryRun: false,
      trace: false,
      claudeArgs: [],
    });
  });

  it('parses bridge-mode flags on claude and server', () => {
    expect(parseArgs(['claude', '--proxy', '-c'])).toMatchObject({
      command: 'claude',
      bridgeMode: 'proxy',
      claudeArgs: ['-c'],
    });
    expect(parseArgs(['claude', '--endpoint'])).toMatchObject({
      command: 'claude',
      bridgeMode: 'endpoint',
    });
    expect(parseArgs(['server', '--proxy'])).toMatchObject({
      command: 'server',
      bridgeMode: 'proxy',
    });
    expect(parseArgs(['server', '--endpoint'])).toMatchObject({
      command: 'server',
      bridgeMode: 'endpoint',
    });
    // bare commands leave bridgeMode undefined so the saved default applies
    expect(parseArgs(['claude']).bridgeMode).toBeUndefined();
    expect(parseArgs(['server']).bridgeMode).toBeUndefined();
  });

  it('rejects the removed --http-proxy alias', () => {
    // claude passes unknown flags through to Claude Code rather than erroring
    expect(parseArgs(['claude', '--http-proxy'])).toMatchObject({
      command: 'claude',
      claudeArgs: ['--http-proxy'],
    });
    expect(parseArgs(['claude', '--http-proxy']).bridgeMode).toBeUndefined();
    expect(parseArgs(['server', '--http-proxy'])).toMatchObject({
      error: 'Unknown server option: --http-proxy',
    });
  });

  it('parses --save-mode only together with a bridge-mode flag', () => {
    expect(parseArgs(['claude', '--proxy', '--save-mode'])).toMatchObject({
      command: 'claude',
      bridgeMode: 'proxy',
      saveBridgeMode: true,
    });
    expect(parseArgs(['server', '--endpoint', '--save-mode'])).toMatchObject({
      command: 'server',
      bridgeMode: 'endpoint',
      saveBridgeMode: true,
    });
    // order does not matter
    expect(parseArgs(['server', '--save-mode', '--proxy'])).toMatchObject({
      bridgeMode: 'proxy',
      saveBridgeMode: true,
    });
    // --save-mode without a mode flag is an error with command-specific guidance
    expect(parseArgs(['claude', '--save-mode']).error).toContain('--endpoint');
    expect(parseArgs(['claude', '--save-mode']).error).not.toContain('--proxy');
    expect(parseArgs(['server', '--save-mode']).error).toContain('--endpoint or --proxy');
  });

  it('parses claude dry-run, trace, and passthrough flags', () => {
    expect(parseArgs(['claude', '--dry-run', '-c'])).toMatchObject({
      command: 'claude',
      dryRun: true,
      claudeArgs: ['-c'],
    });
    expect(parseArgs(['claude', '--trace', '--resume', 'abc-123'])).toMatchObject({
      command: 'claude',
      trace: true,
      claudeArgs: ['--resume', 'abc-123'],
    });
    expect(parseArgs(['claude', '--', '--print', 'hello'])).toMatchObject({
      command: 'claude',
      claudeArgs: ['--print', 'hello'],
    });
    expect(parseArgs(['claude', '--fast', '-c'])).toMatchObject({
      command: 'claude',
      fast: true,
      claudeArgs: ['-c'],
    });
  });

  it('parses claude boot provider/model flags', () => {
    expect(parseArgs(['claude', '--provider', 'openai-oauth', '--model', 'gpt-5.6-sol'])).toMatchObject({
      command: 'claude',
      launchProvider: 'openai-oauth',
      launchModel: 'gpt-5.6-sol',
      claudeArgs: [],
    });
    expect(parseArgs(['claude', '--provider=openai', '--model=gpt-5.5'])).toMatchObject({
      launchProvider: 'openai',
      launchModel: 'gpt-5.5',
    });
    expect(parseArgs(['claude', '--provider'])).toMatchObject({
      error: 'Missing value for --provider',
    });
  });

  it('parses and validates the Claude compaction mode', () => {
    expect(parseArgs(['claude', '--compaction', 'portable'])).toMatchObject({
      compactionMode: 'portable',
      claudeArgs: [],
    });
    expect(parseArgs(['claude', '--compaction=openai-locked'])).toMatchObject({
      compactionMode: 'openai-locked',
    });
    expect(parseArgs(['claude', '--compaction'])).toMatchObject({
      error: 'Missing value for --compaction',
    });
    expect(parseArgs(['claude', '--compaction=opaque'])).toMatchObject({
      error: '--compaction must be one of: hybrid, portable, openai-locked',
    });
  });

  it('parses server options', () => {
    expect(parseArgs(['server', '--quick'])).toMatchObject({ command: 'server', serverQuick: true });
    expect(parseArgs(['server', '--listen', 'network'])).toMatchObject({ serverListenMode: 'network' });
    expect(parseArgs(['server', '--listen=bogus'])).toMatchObject({ error: '--listen must be "local" or "network"' });
    expect(parseArgs(['server', '--providers', 'favorites'])).toMatchObject({ serverProvidersMode: 'favorites' });
    expect(parseArgs(['server', '--providers=openai,openai-oauth'])).toMatchObject({
      serverProvidersMode: 'specific',
      serverProviderIds: ['openai', 'openai-oauth'],
    });
    expect(parseArgs(['server', '--password', 'pw'])).toMatchObject({ serverPassword: 'pw' });
    expect(parseArgs(['server', '--port', '8080'])).toMatchObject({ serverPort: 8080 });
    expect(parseArgs(['server', '--port', '99999'])).toMatchObject({ error: '--port must be an integer between 1 and 65535' });
    expect(parseArgs(['server', '--no-discovery'])).toMatchObject({ command: 'server', serverNoDiscovery: true });
    const proxyNoDiscovery = parseArgs(['server', '--proxy', '--no-discovery']);
    expect(proxyNoDiscovery).toMatchObject({ bridgeMode: 'proxy', serverNoDiscovery: true });
    expect(proxyNoDiscovery.error).toBeUndefined();
    expect(parseArgs(['server', '--bogus'])).toMatchObject({ error: 'Unknown server option: --bogus' });
  });

  it('parses models/favorites options', () => {
    expect(parseArgs(['models'])).toMatchObject({ command: 'models' });
    expect(parseArgs(['favorites'])).toMatchObject({ command: 'models' });
    expect(parseArgs(['models', '--list'])).toMatchObject({ favoritesList: true });
    expect(parseArgs(['models', '--alias', 'sol=clodex:openai-oauth:gpt-5.6-sol'])).toMatchObject({
      favoritesAlias: 'sol=clodex:openai-oauth:gpt-5.6-sol',
    });
    expect(parseArgs(['models', '--unalias', 'sol'])).toMatchObject({ favoritesUnalias: 'sol' });
    expect(parseArgs(['models', '--effort-policy', 'up'])).toMatchObject({ effortPolicy: 'up' });
    expect(parseArgs(['models', '--effort-policy=nearest'])).toMatchObject({
      error: '--effort-policy must be one of: provider-default, up, down, exact',
    });
    expect(parseArgs(['models', '--effort-policy', 'exact', '--list'])).toMatchObject({
      error: '--effort-policy cannot be combined with --list, --alias, or --unalias',
    });
    expect(parseArgs(['models', '--agy'])).toMatchObject({ error: 'Unknown models option: --agy' });
  });

  it('passes profile subcommands through to the profiles command', () => {
    expect(parseArgs(['profiles', 'save', 'work'])).toMatchObject({
      command: 'profiles',
      claudeArgs: ['save', 'work'],
    });
    expect(parseArgs(['profiles', '--help'])).toMatchObject({
      command: 'profiles',
      claudeArgs: ['--help'],
    });
  });

  it('parses the legacy patch compatibility command', () => {
    expect(parseArgs(['patch'])).toMatchObject({ command: 'patch', showHelp: false });
    expect(parseArgs(['patch', '--restore'])).toMatchObject({ command: 'patch', patchRestore: true });
    expect(parseArgs(['patch', '--help'])).toMatchObject({ command: 'patch', showHelp: true });
    expect(parseArgs(['patch', '--bogus'])).toMatchObject({ error: 'Unknown patch option: --bogus' });
  });

  it('keeps account management available as an explicit command', () => {
    expect(parseArgs(['accounts', 'list'])).toMatchObject({
      command: 'accounts',
      claudeArgs: ['list'],
    });
  });

  it('rejects stripped commands', () => {
    for (const cmd of ['ui', 'gemini', 'codex', 'codex-app', 'chatgpt', 'agy', 'antigravity', 'antigravity-ide', 'claude-app']) {
      expect(parseArgs([cmd]).error, cmd).toBe(`Unknown command: ${cmd}`);
    }
  });

  it('rejects unknown root options', () => {
    expect(parseArgs(['--ai']).error).toBe('Unknown root option: --ai');
  });
});

describe('help text', () => {
  const helps = [rootHelpText(), claudeHelpText(), serverHelpText(), modelsHelpText(), patchHelpText()];

  it('brands every help screen as clodex', () => {
    for (const help of helps) {
      expect(help).toContain('clodex');
      expect(help).not.toContain('relay-ai');
      expect(help).not.toContain('relay:');
      expect(help).not.toContain('Relay AI');
    }
    expect(rootHelpText()).toContain(`v${VERSION}`);
  });

  it('mentions no stripped features anywhere in help', () => {
    for (const help of helps) {
      expect(help).not.toContain('antigravity');
      expect(help).not.toContain('Gemini');
      expect(help).not.toContain('OpenCode');
      expect(help).not.toContain('Zen');
      expect(help).not.toContain('--vertex');
      expect(help).not.toContain('subscription tier');
    }
  });

  it('documents the single Claude endpoint and standalone server bridge modes', () => {
    const root = rootHelpText();
    expect(root).toContain('clodex claude');
    expect(root).toContain('clodex server');
    expect(root).toContain('clodex patch');
    expect(root).toContain('clodex models');
    expect(root).toContain('clodex providers');
    expect(root).toContain('single local endpoint');
    expect(root).toContain('standalone gateway');
    expect(serverHelpText()).toContain('--endpoint');
    expect(serverHelpText()).toContain('--proxy');
    expect(claudeHelpText()).toContain('--save-mode');
    expect(claudeHelpText()).toContain('--fast');
    expect(claudeHelpText()).toContain('--compaction');
    expect(claudeHelpText()).not.toContain('clodex claude --proxy');
    expect(serverHelpText()).toContain('--save-mode');
    expect(claudeHelpText()).toContain('single endpoint');
    expect(serverHelpText()).toContain('--no-discovery');
    expect(patchHelpText()).toContain('--restore');
  });

  it('keeps optional providers out of normal root and Claude launch help', () => {
    for (const help of [rootHelpText(), claudeHelpText()]) {
      expect(help).not.toContain('SuperGrok');
      expect(help).not.toContain('xAI');
      expect(help).not.toContain('xai-oauth');
      expect(help).not.toContain('Grok');
    }
    expect(rootHelpText()).not.toContain('accounts');
    expect(claudeHelpText()).not.toContain('clodex accounts');
    expect(claudeHelpText()).toContain('clodex providers auth openai');
  });

  it('describes the isolated Claude settings accurately', () => {
    expect(claudeHelpText()).toContain('isolated Claude settings');
    expect(claudeHelpText()).toContain('write to ~/.claude');
    expect(claudeHelpText()).not.toContain('may save the launched model to ~/.claude/settings.json');
  });

  it('no longer mentions the removed --http-proxy alias', () => {
    for (const help of helps) {
      expect(help).not.toContain('--http-proxy');
    }
  });
});

describe('main dispatch', () => {
  it('prints version for --version', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await main(['--version']);
    expect(code).toBe(0);
    expect(log).toHaveBeenCalledWith(VERSION);
  });

  it('prints root help for unknown commands and returns 1', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await main(['gemini']);
    expect(code).toBe(1);
    expect(error.mock.calls.some(call => String(call[0]).includes('Unknown command: gemini'))).toBe(true);
    expect(log.mock.calls.some(call => String(call[0]).includes('clodex'))).toBe(true);
  });

  it('prints patch help', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await main(['patch', '--help']);
    expect(code).toBe(0);
    expect(log.mock.calls.some(call => String(call[0]).includes('clodex patch'))).toBe(true);
  });

  it('keeps legacy patch scripts harmless without claiming a restore succeeded', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await main(['patch'])).toBe(0);
    expect(log.mock.calls.some(call => String(call[0]).includes('No binary patch is needed'))).toBe(true);
    expect(await main(['patch', '--trace'])).toBe(0);
    expect(await main(['patch', '--restore'])).toBe(1);
    expect(error.mock.calls.some(call => String(call[0]).includes('cannot restore'))).toBe(true);
  });
});
