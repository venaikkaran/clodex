import { afterEach, describe, expect, it, vi } from 'bun:test';
import type { ProxyRoute } from '../src/proxy/index.js';
import { launchClaudeViaCatalog } from '../src/cli/catalog-runtime.js';
import { createHoisted } from './test-helpers.js';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const originalCompactionFlag = process.env.CLODEX_OPENAI_COMPACTION;
const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
const originalCompactionMode = process.env.CLODEX_COMPACTION_MODE;

const state = createHoisted(() => ({
  // SAFETY: The launch mock records only ProxyRoute fixtures.
  routes: [] as ProxyRoute[],
  // SAFETY: The launch mock records the exact environment passed by production code.
  launchEnv: undefined as NodeJS.ProcessEnv | undefined,
  close: vi.fn(async () => undefined),
}));

vi.mock('../src/proxy/index.js', () => ({
  startProxyCatalog: vi.fn(async (routes: ProxyRoute[]) => {
    state.routes = routes;
    return {
      port: 3210,
      token: 'proxy-token',
      replaceCatalog: vi.fn(),
      close: state.close,
    };
  }),
}));

vi.mock('../src/runtime/launch.js', () => ({
  launchClaude: vi.fn(async (env: NodeJS.ProcessEnv) => {
    state.launchEnv = env;
    return 0;
  }),
}));

vi.mock('../src/observability/trace-log.js', () => ({
  prepareClaudeTraceLog: () => '/tmp/clodex-test-trace.log',
  printTraceLog: vi.fn(),
}));

const nativeRoute: ProxyRoute = {
  aliasId: 'claude-gpt-5-6-sol',
  realModelId: 'gpt-5.6-sol',
  displayName: 'GPT-5.6 Sol',
  upstreamUrl: '',
  apiKey: 'oauth-token',
  modelFormat: 'openai',
  contextWindow: 258_400,
  rawContextWindow: 272_000,
  npm: '@ai-sdk/openai',
  providerId: 'openai-oauth',
  authType: 'oauth',
};

const anthropicRoute: ProxyRoute = {
  aliasId: 'claude-opus-4-6',
  realModelId: 'claude-opus-4-6',
  displayName: 'Claude Opus 4.6',
  upstreamUrl: 'https://api.anthropic.com',
  apiKey: 'anthropic-token',
  modelFormat: 'anthropic',
  contextWindow: 200_000,
  providerId: 'anthropic',
  authType: 'api',
};

async function launch(routes: ProxyRoute[]): Promise<void> {
  await launchClaudeViaCatalog(routes, routes[0]!, [], routes[0]!.contextWindow, false, []);
}

afterEach(() => {
  state.routes = [];
  state.launchEnv = undefined;
  state.close.mockClear();
  if (originalCompactionFlag === undefined) delete process.env.CLODEX_OPENAI_COMPACTION;
  else process.env.CLODEX_OPENAI_COMPACTION = originalCompactionFlag;
  if (originalClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
  if (originalCompactionMode === undefined) delete process.env.CLODEX_COMPACTION_MODE;
  else process.env.CLODEX_COMPACTION_MODE = originalCompactionMode;
});

describe('catalog launch native compaction ownership', () => {
  it('enables native compaction for every route in a compatible catalog', async () => {
    process.env.CLODEX_OPENAI_COMPACTION = '1';
    process.env.CLODEX_COMPACTION_MODE = 'hybrid';

    await launch([
      nativeRoute,
      {
        ...nativeRoute,
        aliasId: 'claude-gpt-5-6-luna',
        realModelId: 'gpt-5.6-luna',
        useResponsesLite: true,
      },
    ]);

    expect(state.routes.map(route => route.nativeCompaction)).toEqual([true, true]);
    expect(state.launchEnv?.CLODEX_NATIVE_CONTEXT_OWNER).toBeUndefined();
    expect(state.launchEnv?.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('258400');
    expect(state.launchEnv?.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
    expect(state.launchEnv?.DISABLE_AUTO_COMPACT).toBeUndefined();
  });

  it('keeps native compaction available when the catalog also has an unrelated route', async () => {
    process.env.CLODEX_OPENAI_COMPACTION = '1';

    await launch([nativeRoute, anthropicRoute]);

    expect(state.routes.map(route => route.nativeCompaction)).toEqual([true, false]);
    expect(state.launchEnv?.CLODEX_NATIVE_CONTEXT_OWNER).toBeUndefined();
  });

  it('disables native compaction on every route when the launch opts out', async () => {
    process.env.CLODEX_OPENAI_COMPACTION = '0';

    await launch([nativeRoute, { ...nativeRoute, aliasId: 'claude-gpt-5-6-sol-alt' }]);

    expect(state.routes.map(route => route.nativeCompaction)).toEqual([false, false]);
    expect(state.launchEnv?.CLODEX_NATIVE_CONTEXT_OWNER).toBeUndefined();
  });

  it('owns Claude context only for an OpenAI-locked child', async () => {
    process.env.CLODEX_OPENAI_COMPACTION = '1';
    process.env.CLODEX_COMPACTION_MODE = 'openai-locked';

    await launch([nativeRoute]);

    expect(state.launchEnv?.CLODEX_NATIVE_CONTEXT_OWNER).toBe('1');
    expect(state.launchEnv?.DISABLE_AUTO_COMPACT).toBe('1');
    expect(state.launchEnv?.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
  });

  it('syncs the isolated native picker immediately before launch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'clodex-launch-settings-'));
    process.env.CLAUDE_CONFIG_DIR = root;

    await launch([nativeRoute]);

    const settings = JSON.parse(readFileSync(join(root, 'settings.json'), 'utf8'));
    expect(settings.modelPicker).toEqual({
      options: [{
        model: 'claude-gpt-5-6-sol',
        label: 'GPT-5.6 Sol',
        description: 'Clodex: claude-gpt-5-6-sol',
      }],
      replaceBuiltInOptions: false,
    });
  });
});
