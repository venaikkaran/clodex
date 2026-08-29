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
import { startProxyCatalog, type ProxyRoute } from '../src/proxy/index.js';
import { computeWrapperEnv } from '../src/runtime/wrapper-env.js';
import { encodeToolUseId, wrapOpenAiPrivateState } from '../src/proxy/shared.js';
import { requireTcpAddress, type JsonObject } from './test-helpers.js';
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
  it('drops Claude signed thinking before a configured OpenAI request reaches upstream', async () => {
    const certificates = ensureHttpProxyCertificates();
    let upstreamBody = '';
    const upstream = http.createServer(async (request, response) => {
      upstreamBody = await readBody(request);
      response.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      response.end(JSON.stringify({
        id: 'chatcmpl_signed_thinking',
        object: 'chat.completion',
        created: 1,
        model: 'gpt-test',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: 'OpenAI result' },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    });
    const upstreamPort = await listen(upstream);
    const route: ProxyRoute = {
      aliasId: 'clodex:test:gpt-test',
      realModelId: 'gpt-test',
      displayName: 'GPT Test',
      upstreamUrl: '',
      apiKey: 'provider-openai-key',
      modelFormat: 'openai',
      npm: '@ai-sdk/openai-compatible',
      baseURL: `http://127.0.0.1:${upstreamPort}/v1`,
      providerId: 'test',
    };
    const aliases = [{ name: 'sol', routeId: route.aliasId }];
    const adapter = await startProxyCatalog([route], route.aliasId, false, undefined, undefined, undefined, aliases);
    const proxy = await startHttpProxy({
      routes: [route],
      modelAliases: aliases,
      adapterHandle: { port: adapter.port, token: adapter.token, close: () => {} },
    });

    try {
      const response = await postAnthropicThroughProxy({
        proxyUrl: `http://127.0.0.1:${proxy.port}`,
        ca: certificates.caCert,
        body: {
          model: 'sol',
          messages: [
            { role: 'assistant', content: [
              { type: 'thinking', thinking: 'private Claude reasoning', signature: 'signed-by-anthropic' },
              { type: 'text', text: 'visible Claude answer' },
            ] },
            { role: 'user', content: 'continue with OpenAI' },
          ],
        },
      });

      expect(response.statusCode).toBe(200);
      expect(upstreamBody).toContain('visible Claude answer');
      expect(upstreamBody).not.toContain('private Claude reasoning');
      expect(upstreamBody).not.toContain('signed-by-anthropic');
    } finally {
      await proxy.close();
      await adapter.close();
      upstream.closeAllConnections();
      upstream.close();
    }
  }, 20_000);

  it('enforces configured Anthropic identity, beta, alias, and body policy through the full MITM path', async () => {
    const certificates = ensureHttpProxyCertificates();
    let upstreamHeaders: http.IncomingHttpHeaders = {};
    let upstreamBody = '';
    const upstream = http.createServer(async (request, response) => {
      upstreamHeaders = request.headers;
      upstreamBody = await readBody(request);
      response.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      response.end(JSON.stringify({
        id: 'msg_fable',
        type: 'message',
        role: 'assistant',
        model: 'claude-fable-upstream',
        content: [{ type: 'text', text: 'Fable result' }],
      }));
    });
    const upstreamPort = await listen(upstream);
    const route: ProxyRoute = {
      aliasId: 'clodex:anthropic:claude-fable-upstream',
      realModelId: 'claude-fable-upstream',
      displayName: 'Claude Fable',
      upstreamUrl: `http://127.0.0.1:${upstreamPort}`,
      apiKey: 'provider-anthropic-key',
      modelFormat: 'anthropic',
      providerId: 'anthropic',
      authType: 'api',
      anthropicAuthMode: 'x-api-key-only',
      headers: { 'Anthropic-Beta': 'configured-provider-beta' },
    };
    const aliases = [{ name: 'fable', routeId: route.aliasId }];
    const adapter = await startProxyCatalog([route], route.aliasId, false, undefined, undefined, undefined, aliases);
    const proxy = await startHttpProxy({
      routes: [route],
      modelAliases: aliases,
      adapterHandle: { port: adapter.port, token: adapter.token, close: () => {} },
    });

    try {
      const response = await postAnthropicThroughProxy({
        proxyUrl: `http://127.0.0.1:${proxy.port}`,
        ca: certificates.caCert,
        headers: {
          authorization: 'Bearer private-client-auth',
          'x-api-key': 'private-client-key',
          'x-claude-code-session-id': '11111111-1111-4111-8111-111111111111',
          'x-claude-code-agent-id': 'private-agent-id',
          'anthropic-beta': 'context-management-2025-06-27,arbitrary-client-beta',
        },
        body: {
          model: 'fable',
          speed: 'standard',
          context_management: { edits: [{ type: 'clear_thinking_20251015' }] },
          messages: [{ role: 'user', content: 'hello Fable' }],
        },
      });
      // SAFETY: The local upstream fixture receives the JSON request sent by Clodex.
      const body = JSON.parse(upstreamBody) as JsonObject;

      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body)).toMatchObject({ model: 'fable' });
      expect(upstreamHeaders.authorization).toBeUndefined();
      expect(upstreamHeaders['x-api-key']).toBe('provider-anthropic-key');
      expect(upstreamHeaders['x-claude-code-session-id']).toBeUndefined();
      expect(upstreamHeaders['x-claude-code-agent-id']).toBeUndefined();
      expect(upstreamHeaders['anthropic-beta']).toBe(
        'configured-provider-beta,context-management-2025-06-27',
      );
      expect(upstreamHeaders['anthropic-beta']).not.toContain('arbitrary-client-beta');
      expect(body).not.toHaveProperty('speed');
      expect(body).toMatchObject({ model: route.realModelId });
    } finally {
      await proxy.close();
      await adapter.close();
      upstream.closeAllConnections();
      upstream.close();
    }
  }, 20_000);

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
          + '<summary>Context compacted natively by OpenAI and retained in Clodex checkpoint '
          + '24cb2fb6-a8a3-42c8-bc57-7bc9e3dd25cb. Continue from the attached native context.</summary>',
      }])).resolves.toMatchObject({
        statusCode: 409,
        body: expect.stringContaining('can only continue on a compatible OpenAI route'),
      });
      await expect(send('foreign', [{
        role: 'user',
        content: 'This session is being continued from a previous conversation that ran out of context. '
          + 'The summary below covers the earlier portion of the conversation.\n\n'
          + '<summary>Context compacted natively by OpenAI and retained in Clodex checkpoint '
          + '24cb2fb6-a8a3-42c8-bc57-7bc9e3dd25cb. Continue from the attached native context.</summary>',
      }])).resolves.toMatchObject({ statusCode: 409 });
      await expect(send('malformed-sol', [{
        role: 'user',
        content: 'This session is being continued from a previous conversation that ran out of context. '
          + 'The summary below covers the earlier portion of the conversation.\n\n'
          + '<summary>Context compacted natively by OpenAI and retained in Clodex checkpoint '
          + '24cb2fb6-a8a3-42c8-bc57-7bc9e3dd25cb. Continue from the attached native context.</summary>',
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
