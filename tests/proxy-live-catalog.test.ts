import { describe, expect, it } from 'bun:test';
import { startProxyCatalog, type ProxyRoute } from '../src/proxy/index.js';

function route(modelId: string): ProxyRoute {
  return {
    aliasId: modelId,
    realModelId: modelId,
    displayName: modelId,
    upstreamUrl: 'https://example.test',
    apiKey: 'token',
    modelFormat: 'openai',
    npm: '@ai-sdk/openai',
  };
}

describe('live proxy catalog replacement', () => {
  it('case-folds saved aliases and only the synthetic Clodex namespace', async () => {
    const exact = route('clodex:Provider-X:Model-X');
    const handle = await startProxyCatalog(
      [exact],
      exact.aliasId,
      false,
      undefined,
      undefined,
      undefined,
      [{ name: 'sol', routeId: exact.aliasId }],
    );
    const modelStatus = (model: string) => fetch(
      `http://127.0.0.1:${handle.port}/v1/models/${encodeURIComponent(model)}`,
    ).then(response => response.status);
    try {
      expect(await modelStatus('SoL')).toBe(200);
      expect(await modelStatus('CLODEX:Provider-X:Model-X')).toBe(200);
      expect(await modelStatus('CLODEX:provider-x:model-x')).toBe(404);

      handle.replaceCatalog([exact], exact.aliasId, [{
        name: 'sol',
        unavailableReason: 'target disabled',
      }]);
      const disabled = await fetch(
        `http://127.0.0.1:${handle.port}/v1/messages/count_tokens`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': handle.token,
          },
          body: JSON.stringify({
            model: 'SOL',
            messages: [{ role: 'user', content: 'hello' }],
          }),
        },
      );
      expect(disabled.status).toBe(400);
      expect(await disabled.text()).toContain('target disabled');
    } finally {
      await handle.close();
    }
  });

  it('updates model discovery and routing lookup without restarting the server', async () => {
    const sol = route('sol');
    const luna = route('luna');
    const handle = await startProxyCatalog([sol], sol.aliasId);
    try {
      const modelsBefore = await fetch(`http://127.0.0.1:${handle.port}/v1/models`);
      expect(await modelsBefore.text()).toContain('"sol"');

      handle.replaceCatalog([luna], luna.aliasId);

      const modelsAfter = await fetch(`http://127.0.0.1:${handle.port}/v1/models`);
      expect(await modelsAfter.text()).toContain('"luna"');
      expect((await fetch(
        `http://127.0.0.1:${handle.port}/v1/models/sol`,
      )).status).toBe(404);
      expect((await fetch(
        `http://127.0.0.1:${handle.port}/v1/models/luna`,
      )).status).toBe(200);

      handle.replaceCatalog([luna], luna.aliasId, [{
        name: 'sol',
        unavailableReason: 'target disabled',
      }]);
      const disabledAlias = await fetch(
        `http://127.0.0.1:${handle.port}/v1/messages/count_tokens`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': handle.token,
          },
          body: JSON.stringify({
            model: 'sol',
            messages: [{ role: 'user', content: 'hello' }],
          }),
        },
      );
      expect(disabledAlias.status).toBe(400);
      expect(await disabledAlias.text()).toContain('target disabled');
    } finally {
      await handle.close();
    }
  });

  it('can disable legacy fallback for an internal selective-proxy adapter', async () => {
    const sol = route('sol');
    const handle = await startProxyCatalog(
      [sol],
      sol.aliasId,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      0,
      undefined,
      undefined,
      { allowDefaultRouteFallback: false },
    );
    try {
      const response = await fetch(`http://127.0.0.1:${handle.port}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': handle.token,
        },
        body: JSON.stringify({
          model: 'claude-native-unknown',
          messages: [{ role: 'user', content: 'hello' }],
        }),
      });
      expect(response.status).toBe(400);
      expect(await response.text()).toContain("'claude-native-unknown' is unavailable");
    } finally {
      await handle.close();
    }
  });
});
