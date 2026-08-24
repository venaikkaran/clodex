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
import { encodeToolUseId, wrapOpenAiPrivateState } from '../src/proxy/shared.js';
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
  it('keeps visible history across both provider switch and child-agent directions', async () => {
    const certificates = ensureHttpProxyCertificates();
    const logPath = join(home, 'mixed-routing.jsonl');
    const anthropicModels: string[] = [];
    const anthropicAgentIds: Array<string | undefined> = [];
    const anthropicBodies: Array<{ model: string; messages?: unknown[] }> = [];
    const adapterRequests: Array<{
      body: { model?: string; messages?: unknown[] };
      ticket?: string;
      agentId?: string;
    }> = [];
    const origin = https.createServer({
      key: certificates.serverKey,
      cert: certificates.serverCert,
    }, async (request, response) => {
      // SAFETY: This local fixture receives only the request bodies created below.
      const body = JSON.parse(await readBody(request)) as { model: string; messages?: unknown[] };
      anthropicBodies.push(body);
      anthropicModels.push(body.model);
      anthropicAgentIds.push(firstHeader(request.headers['x-claude-code-agent-id']));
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
        body: JSON.parse(await readBody(request)) as { model?: string; messages?: unknown[] },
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
    const foreignRoute = {
      ...solRoute,
      aliasId: 'clodex:foreign:compatible-model',
      realModelId: 'compatible-model',
      displayName: 'Foreign Compatible',
      npm: '@ai-sdk/openai-compatible' as const,
      providerId: 'foreign',
      authType: 'api' as const,
    };
    const malformedOpenAiRoute = {
      ...solRoute,
      aliasId: 'clodex:openai-oauth:malformed-sol',
      displayName: 'Malformed Sol',
      modelFormat: 'anthropic' as const,
    };
    const proxy = await startHttpProxy({
      routes: [solRoute, foreignRoute, malformedOpenAiRoute],
      modelAliases: [
        { name: 'sol', routeId: solRoute.aliasId, displayName: solRoute.displayName },
        { name: 'foreign', routeId: foreignRoute.aliasId, displayName: foreignRoute.displayName },
        {
          name: 'malformed-sol',
          routeId: malformedOpenAiRoute.aliasId,
          displayName: malformedOpenAiRoute.displayName,
        },
      ],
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
    const send = (
      model: string,
      messages: unknown[] = [{ role: 'user', content: 'private visible transcript' }],
      agentId = 'child-agent-7',
    ) => postAnthropicThroughProxy({
      proxyUrl: wrapperEnv['HTTPS_PROXY']!,
      ca: certificates.caCert,
      headers: {
        authorization: 'Bearer private-anthropic-token',
        'x-claude-code-session-id': '11111111-1111-4111-8111-111111111111',
        'x-claude-code-agent-id': agentId,
      },
      body: {
        model,
        messages,
        metadata: { opaque_state: 'private-provider-state' },
      },
    });
    const openAiState = wrapOpenAiPrivateState('private-encrypted-reasoning', {
      accountId: 'account-1',
      modelId: 'gpt-5.6-sol',
      effort: 'high',
    });
    const encodedToolId = encodeToolUseId('call_1', openAiState);
    const fableFirstTurn = [
      { role: 'user', content: 'Fable turn one' },
    ];
    const fableToSolHistory = [
      ...fableFirstTurn,
      { role: 'assistant', content: [{ type: 'text', text: 'Fable visible reply' }] },
      { role: 'user', content: 'Sol turn two' },
    ];
    const fableSolFableHistory = [
      ...fableToSolHistory,
      { role: 'assistant', content: [
        { type: 'thinking', thinking: 'private OpenAI thought', signature: openAiState },
        { type: 'text', text: 'Sol visible reply' },
        { type: 'tool_use', id: encodedToolId, name: 'Read', input: { file_path: 'README.md' } },
      ] },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: encodedToolId, content: 'tool result visible' },
      ] },
      { role: 'user', content: 'Fable turn three' },
    ];
    const solFirstTurn = [
      { role: 'user', content: 'Sol turn one' },
    ];
    const solToFableHistory = [
      ...solFirstTurn,
      { role: 'assistant', content: [{ type: 'text', text: 'Sol first visible reply' }] },
      { role: 'user', content: 'Fable turn two' },
    ];
    const solFableSolHistory = [
      ...solToFableHistory,
      { role: 'assistant', content: [{ type: 'text', text: 'Fable second visible reply' }] },
      { role: 'user', content: 'Sol turn three' },
    ];

    try {
      // Claude parent -> GPT child -> Claude parent, including one settled tool call.
      await expect(send('claude-fable-5', fableFirstTurn, 'claude-parent'))
        .resolves.toMatchObject({ statusCode: 200 });
      await expect(send('sol', fableToSolHistory, 'gpt-child-from-claude'))
        .resolves.toMatchObject({ statusCode: 200 });
      await expect(send('claude-fable-5', fableSolFableHistory, 'claude-parent'))
        .resolves.toMatchObject({ statusCode: 200 });

      // GPT parent -> Claude child -> GPT parent.
      await expect(send('sol', solFirstTurn, 'gpt-parent'))
        .resolves.toMatchObject({ statusCode: 200 });
      await expect(send('claude-fable-5', solToFableHistory, 'claude-child-from-gpt'))
        .resolves.toMatchObject({ statusCode: 200 });
      await expect(send('sol', solFableSolHistory, 'gpt-parent'))
        .resolves.toMatchObject({ statusCode: 200 });
      await expect(send('claude-fable-5', [{
        role: 'user',
        content: 'This session is being continued from a previous conversation that ran out of context. '
          + 'The summary below covers the earlier portion of the conversation.\n\n'
          + '<summary>Context compacted natively by OpenAI and retained in Clodex checkpoint test.</summary>',
      }])).resolves.toMatchObject({
        statusCode: 409,
        body: expect.stringContaining('can only continue on a compatible OpenAI route'),
      });
      await expect(send('foreign', [{
        role: 'user',
        content: 'This session is being continued from a previous conversation that ran out of context. '
          + 'The summary below covers the earlier portion of the conversation.\n\n'
          + '<summary>Context compacted natively by OpenAI and retained in Clodex checkpoint test.</summary>',
      }])).resolves.toMatchObject({ statusCode: 409 });
      await expect(send('malformed-sol', [{
        role: 'user',
        content: 'This session is being continued from a previous conversation that ran out of context. '
          + 'The summary below covers the earlier portion of the conversation.\n\n'
          + '<summary>Context compacted natively by OpenAI and retained in Clodex checkpoint test.</summary>',
      }])).resolves.toMatchObject({ statusCode: 409 });
      await expect(send('claude-future-unknown')).resolves.toMatchObject({ statusCode: 200 });

      expect(anthropicModels).toEqual([
        'claude-fable-5',
        'claude-fable-5',
        'claude-fable-5',
        'claude-future-unknown',
      ]);
      expect(adapterRequests).toHaveLength(3);
      expect(adapterRequests[0]?.body).toMatchObject({ model: 'sol' });
      expect(adapterRequests[0]?.ticket).toBe(ticket);
      expect(anthropicBodies[1]?.messages).toEqual([
        ...fableToSolHistory,
        { role: 'assistant', content: [
          { type: 'text', text: 'Sol visible reply' },
          { type: 'tool_use', id: 'call_1', name: 'Read', input: { file_path: 'README.md' } },
        ] },
        { role: 'user', content: [
          { type: 'tool_result', tool_use_id: 'call_1', content: 'tool result visible' },
        ] },
        { role: 'user', content: 'Fable turn three' },
      ]);
      expect(adapterRequests[0]?.body.messages).toEqual(fableToSolHistory);
      expect(anthropicBodies[2]?.messages).toEqual(solToFableHistory);
      expect(adapterRequests[2]?.body.messages).toEqual(solFableSolHistory);
      expect(JSON.stringify(anthropicBodies)).not.toContain('private-encrypted-reasoning');
      expect(JSON.stringify(anthropicBodies)).not.toContain('private OpenAI thought');

      await flushTraceLogs(logPath);
      const log = readFileSync(logPath, 'utf8');
      const routes = log.trim().split('\n')
        .map(line => /* SAFETY: Clodex produced this JSONL trace line. */ JSON.parse(line) as {
          event?: string;
          route?: string;
        })
        .filter(entry => !entry.event && entry.route)
        .map(entry => entry.route);
      expect(routes).toEqual([
        'passthrough',
        'translated',
        'passthrough',
        'translated',
        'passthrough',
        'translated',
        'passthrough',
      ]);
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
      expect(adapterRequests.map(request => request.agentId)).toEqual([
        'gpt-child-from-claude',
        'gpt-parent',
        'gpt-parent',
      ]);
      expect(anthropicAgentIds).toEqual([
        'claude-parent',
        'claude-parent',
        'claude-child-from-gpt',
        'child-agent-7',
      ]);
    } finally {
      await proxy.close();
      adapter.closeAllConnections();
      origin.closeAllConnections();
      adapter.close();
      origin.close();
    }
  }, 20_000);
});
