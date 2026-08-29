import { afterEach, describe, expect, it } from 'bun:test';
import { startProxyCatalog, type ProxyRoute } from '../src/proxy/index.js';

const handles: Array<Awaited<ReturnType<typeof startProxyCatalog>>> = [];

afterEach(async () => {
  await Promise.all(handles.splice(0).map(handle => handle.close()));
});

const claude: ProxyRoute = {
  aliasId: 'fable',
  realModelId: 'claude-fable-5',
  displayName: 'Fable',
  upstreamUrl: 'https://api.anthropic.com',
  apiKey: 'anthropic-token',
  modelFormat: 'anthropic',
  providerId: 'anthropic',
  authType: 'oauth',
};

function openAi(aliasId: string, realModelId: string): ProxyRoute {
  return {
    aliasId,
    realModelId,
    displayName: aliasId,
    upstreamUrl: 'https://chatgpt.com/backend-api/codex/responses',
    apiKey: 'openai-token',
    modelFormat: 'openai',
    npm: '@ai-sdk/openai',
    providerId: 'openai-oauth',
    authType: 'oauth',
  };
}

const compactRequest = {
  body: {
    model: 'fable',
    max_tokens: 1024,
    messages: [{ role: 'user' as const, content: 'compact this' }],
  },
  launchTicket: 'ticket',
};

describe('Hybrid hidden OpenAI route', () => {
  it('uses the first compatible enabled favorite without requiring a Sol alias', async () => {
    const terra = openAi('terra-only', 'gpt-5.6-terra');
    const luna = openAi('luna-only', 'gpt-5.6-luna');
    let selected: ProxyRoute | undefined;
    const handle = await startProxyCatalog(
      [claude, terra, luna],
      claude.aliasId,
      false,
      undefined,
      undefined,
      undefined,
      [],
      async route => {
        selected = route;
        throw new Error('stop after route selection');
      },
    );
    handles.push(handle);

    await expect(handle.compactForHybrid!(compactRequest))
      .rejects.toThrow('stop after route selection');
    expect(selected).toBe(terra);
  });

  it('fails clearly when no enabled route supports native OpenAI compaction', async () => {
    const handle = await startProxyCatalog([claude], claude.aliasId);
    handles.push(handle);

    await expect(handle.compactForHybrid!(compactRequest)).rejects.toThrow(
      'requires at least one enabled OpenAI OAuth model with native compaction',
    );
  });
});
