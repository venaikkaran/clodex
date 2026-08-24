import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { ensureHttpProxyCertificates } from '../src/http-proxy/ca.js';
import { startHttpProxy } from '../src/http-proxy/server.js';
import { flushTraceLogs } from '../src/observability/trace-log.js';
import { computeWrapperEnv } from '../src/runtime/wrapper-env.js';
import { requireTcpAddress } from './test-helpers.js';
import { postAnthropicThroughProxy } from './fixtures/http-proxy-client.js';

const home = mkdtempSync(join(tmpdir(), 'clodex-mixed-routing-'));
const previousHome = process.env['CLODEX_HOME'];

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

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

beforeAll(() => {
  process.env['CLODEX_HOME'] = home;
});

afterAll(() => {
  if (previousHome === undefined) delete process.env['CLODEX_HOME'];
  else process.env['CLODEX_HOME'] = previousHome;
  rmSync(home, { recursive: true, force: true });
});

describe('mixed-provider selective routing', () => {
  it('routes Fable -> Sol -> Fable without leaking private request state', async () => {
    const certificates = ensureHttpProxyCertificates();
    const logPath = join(home, 'mixed-routing.jsonl');
    const anthropicModels: string[] = [];
    const adapterRequests: Array<{
      body: { model?: string };
      ticket?: string;
      agentId?: string;
    }> = [];
    const origin = https.createServer({
      key: certificates.serverKey,
      cert: certificates.serverCert,
    }, async (request, response) => {
      // SAFETY: This local fixture receives only the request bodies created below.
      const body = JSON.parse(await readBody(request)) as { model: string };
      anthropicModels.push(body.model);
      response.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      response.end(JSON.stringify({
        id: `msg_${anthropicModels.length}`,
        type: 'message',
        role: 'assistant',
        model: body.model,
        content: [{ type: 'text', text: 'anthropic result' }],
      }));
    });
    const originPort = await listen(origin);
    const adapter = http.createServer(async (request, response) => {
      const ticketHeader = request.headers['x-clodex-launch-ticket'];
      const agentIdHeader = request.headers['x-claude-code-agent-id'];
      adapterRequests.push({
        // SAFETY: This local fixture receives only the request bodies created below.
        body: JSON.parse(await readBody(request)) as { model?: string },
        ticket: firstHeader(ticketHeader),
        agentId: firstHeader(agentIdHeader),
      });
      response.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      response.end(JSON.stringify({
        id: 'msg_sol',
        type: 'message',
        role: 'assistant',
        model: 'sol',
        content: [{ type: 'text', text: 'openai result' }],
      }));
    });
    const adapterPort = await listen(adapter);
    const solRoute = {
      aliasId: 'clodex:openai-oauth:gpt-5.6-sol',
      realModelId: 'gpt-5.6-sol',
      displayName: 'GPT-5.6 Sol',
      upstreamUrl: '',
      apiKey: 'private-openai-token',
      modelFormat: 'openai' as const,
      npm: '@ai-sdk/openai' as const,
      providerId: 'openai-oauth',
      authType: 'oauth' as const,
    };
    const proxy = await startHttpProxy({
      routes: [solRoute],
      modelAliases: [{ name: 'sol', routeId: solRoute.aliasId, displayName: solRoute.displayName }],
      adapterHandle: {
        port: adapterPort,
        token: 'private-adapter-token',
        close: () => {},
      },
      anthropicOrigin: `https://127.0.0.1:${originPort}`,
      anthropicRejectUnauthorized: false,
      inferenceLogPath: logPath,
    });

    const ticket = 'private-launch-ticket';
    const wrapperEnv = computeWrapperEnv({}, {
      mode: 'proxy',
      port: proxy.port,
      pid: process.pid,
      caPath: proxy.caCertPath,
      startedAt: new Date().toISOString(),
    }, ticket);
    const send = (model: string) => postAnthropicThroughProxy({
      proxyUrl: wrapperEnv['HTTPS_PROXY']!,
      ca: certificates.caCert,
      headers: {
        authorization: 'Bearer private-anthropic-token',
        'x-claude-code-session-id': '11111111-1111-4111-8111-111111111111',
        'x-claude-code-agent-id': 'child-agent-7',
      },
      body: {
        model,
        messages: [{ role: 'user', content: 'private visible transcript' }],
        metadata: { opaque_state: 'private-provider-state' },
      },
    });

    try {
      await expect(send('claude-fable-5')).resolves.toMatchObject({ statusCode: 200 });
      await expect(send('sol')).resolves.toMatchObject({ statusCode: 200 });
      await expect(send('claude-fable-5')).resolves.toMatchObject({ statusCode: 200 });
      await expect(send('claude-future-unknown')).resolves.toMatchObject({ statusCode: 200 });

      expect(anthropicModels).toEqual([
        'claude-fable-5',
        'claude-fable-5',
        'claude-future-unknown',
      ]);
      expect(adapterRequests).toHaveLength(1);
      expect(adapterRequests[0]?.body).toMatchObject({ model: 'sol' });
      expect(adapterRequests[0]?.ticket).toBe(ticket);

      await flushTraceLogs(logPath);
      const log = readFileSync(logPath, 'utf8');
      const routes = log.trim().split('\n')
        .map(line => /* SAFETY: Clodex produced this JSONL trace line. */ JSON.parse(line) as {
          event?: string;
          route?: string;
        })
        .filter(entry => !entry.event && entry.route)
        .map(entry => entry.route);
      expect(routes).toEqual(['passthrough', 'translated', 'passthrough', 'passthrough']);
      for (const secret of [
        'private-anthropic-token',
        'private-openai-token',
        'private-adapter-token',
        ticket,
        'private visible transcript',
        'private-provider-state',
      ]) {
        expect(log).not.toContain(secret);
      }
      expect(adapterRequests[0]?.agentId).toBe('child-agent-7');
    } finally {
      await proxy.close();
      adapter.closeAllConnections();
      origin.closeAllConnections();
      adapter.close();
      origin.close();
    }
  }, 20_000);
});
