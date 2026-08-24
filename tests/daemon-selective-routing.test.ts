import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DaemonAccountService } from '../src/daemon/account-service.js';
import { DaemonAccountStore } from '../src/daemon/account-store.js';
import { DaemonInferenceCollector } from '../src/daemon/collector.js';
import { daemonControlRequest } from '../src/daemon/control-client.js';
import { startDaemonControlApi } from '../src/daemon/control-api.js';
import { DaemonMetricsStore } from '../src/daemon/metrics.js';
import { createDaemonRuntimeState } from '../src/daemon/runtime.js';
import { ensureHttpProxyCertificates } from '../src/http-proxy/ca.js';
import { startHttpProxy } from '../src/http-proxy/server.js';
import { computeWrapperEnv } from '../src/runtime/wrapper-env.js';
import { requireTcpAddress } from './test-helpers.js';
import { postAnthropicThroughProxy } from './fixtures/http-proxy-client.js';

let root: string | undefined;
let previousHome: string | undefined;

afterEach(() => {
  if (previousHome === undefined) delete process.env['CLODEX_HOME'];
  else process.env['CLODEX_HOME'] = previousHome;
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

async function listen(server: http.Server | https.Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return requireTcpAddress(server.address(), 'test server did not bind').port;
}

async function readBody(request: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  request.on('data', chunk => chunks.push(Buffer.from(chunk)));
  await once(request, 'end');
  return Buffer.concat(chunks).toString();
}

describe('daemon selective routing acceptance', () => {
  it('keeps Fable native and signs the current compaction mode into Sol launches', async () => {
    previousHome = process.env['CLODEX_HOME'];
    root = mkdtempSync(join(tmpdir(), 'clodex-daemon-selective-'));
    process.env['CLODEX_HOME'] = root;

    const certificates = ensureHttpProxyCertificates();
    const anthropicModels: string[] = [];
    const translated: Array<{ model?: string; ticket?: string }> = [];
    const origin = https.createServer({
      key: certificates.serverKey,
      cert: certificates.serverCert,
    }, async (request, response) => {
      // SAFETY: This fixture only receives the request body created below.
      const body = JSON.parse(await readBody(request)) as { model: string };
      anthropicModels.push(body.model);
      response.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      response.end(JSON.stringify({
        type: 'message',
        role: 'assistant',
        model: body.model,
        content: [{ type: 'text', text: 'native' }],
      }));
    });
    const originPort = await listen(origin);
    const adapter = http.createServer(async (request, response) => {
      // SAFETY: This fixture only receives the request body created below.
      const body = JSON.parse(await readBody(request)) as { model?: string };
      const ticket = request.headers['x-clodex-launch-ticket'];
      translated.push({
        model: body.model,
        ticket: Array.isArray(ticket) ? ticket[0] : ticket,
      });
      response.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      response.end(JSON.stringify({
        type: 'message',
        role: 'assistant',
        model: 'sol',
        content: [{ type: 'text', text: 'translated' }],
      }));
    });
    const adapterPort = await listen(adapter);
    const solRoute = {
      aliasId: 'clodex:openai-oauth:gpt-5.6-sol',
      realModelId: 'gpt-5.6-sol',
      displayName: 'GPT-5.6 Sol',
      upstreamUrl: '',
      apiKey: 'boot-token',
      modelFormat: 'openai' as const,
      npm: '@ai-sdk/openai' as const,
      providerId: 'openai-oauth',
      authType: 'oauth' as const,
      contextWindow: 272_000,
    };
    const accountStore = new DaemonAccountStore({ CLODEX_HOME: root });
    accountStore.add({ label: 'One', authRef: 'keyring:one', accountId: 'account-one' });
    const accounts = new DaemonAccountService(accountStore, {
      resolveCredential: async () => 'account-token',
    });
    const proxy = await startHttpProxy({
      routes: [solRoute],
      modelAliases: [{ name: 'sol', routeId: solRoute.aliasId }],
      adapterHandle: { port: adapterPort, token: 'adapter-token', close: () => {} },
      anthropicOrigin: `https://127.0.0.1:${originPort}`,
      anthropicRejectUnauthorized: false,
    });
    const socketPath = join(root, 'control.sock');
    const collector = new DaemonInferenceCollector(
      new DaemonMetricsStore(join(root, 'metrics.jsonl')),
    );
    const control = await startDaemonControlApi({
      socketPath,
      runtime: createDaemonRuntimeState({
        pid: process.pid,
        bunPath: process.execPath,
        cliPath: '/tmp/clodex/cli.js',
        ready: true,
        mode: 'proxy',
        port: proxy.port,
        caPath: proxy.caCertPath,
        controlSocketPath: socketPath,
        version: 'test',
      }),
      collector,
      accounts,
      secondwind: {
        // SAFETY: These endpoints are not used by this acceptance test.
        snapshot: () => ({ mode: 'off' }) as never,
        setMode: () => {},
      },
      diagnosticLogs: { snapshot: () => ({ mode: 'error' }), setMode: () => {} },
      models: {
        snapshot: () => ({ effortPolicy: 'provider-default', models: [] }),
        setEnabled: async () => ({ effortPolicy: 'provider-default', models: [] }),
      },
      compactionMode: 'hybrid',
      requestRestart: () => {},
      requestStop: () => {},
    });

    try {
      const launch = await daemonControlRequest<{
        ticket: string;
        compactionMode: string;
      }>('/v1/launches/attach', { socketPath, method: 'POST', body: {} });
      const env = computeWrapperEnv({}, {
        mode: 'proxy',
        port: proxy.port,
        pid: process.pid,
        caPath: proxy.caCertPath,
        startedAt: new Date().toISOString(),
      }, launch.ticket);
      const send = (model: string) => postAnthropicThroughProxy({
        proxyUrl: env['HTTPS_PROXY']!,
        ca: certificates.caCert,
        body: { model, messages: [{ role: 'user', content: 'hello' }] },
      });

      expect(launch.compactionMode).toBe('hybrid');
      await expect(send('claude-fable-5')).resolves.toMatchObject({ statusCode: 200 });
      await expect(send('sol')).resolves.toMatchObject({ statusCode: 200 });
      expect(anthropicModels).toEqual(['claude-fable-5']);
      expect(translated).toEqual([{ model: 'sol', ticket: launch.ticket }]);
      await expect(accounts.routeForTicket(solRoute, launch.ticket)).resolves.toMatchObject({
        apiKey: 'account-token',
        compactionMode: 'hybrid',
        nativeCompaction: true,
      });

      await expect(daemonControlRequest('/v1/compaction', {
        socketPath,
        method: 'POST',
        body: { mode: 'portable' },
      })).resolves.toEqual({ mode: 'portable' });
      const next = await daemonControlRequest<{ ticket: string; compactionMode: string }>(
        '/v1/launches/attach',
        { socketPath, method: 'POST', body: {} },
      );
      expect(next.compactionMode).toBe('portable');
      await expect(accounts.routeForTicket(solRoute, next.ticket)).resolves.toMatchObject({
        compactionMode: 'portable',
        nativeCompaction: false,
      });
    } finally {
      await control.close();
      collector.metrics.close();
      await proxy.close();
      adapter.closeAllConnections();
      origin.closeAllConnections();
      adapter.close();
      origin.close();
    }
  }, 20_000);
});
