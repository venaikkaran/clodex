import { describe, expect, it } from 'bun:test';
import * as http from 'node:http';
import * as https from 'node:https';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { ensureHttpProxyCertificates } from '../src/http-proxy/ca.js';
import { startHttpProxy } from '../src/http-proxy/server.js';
import type { DualCompactionNativeHalf } from '../src/oauth/dual-compaction.js';
import {
  type HybridCheckpointEnsureResult,
  type HybridNativeCompactionRequest,
} from '../src/proxy/index.js';
import type { AnthropicRequest } from '../src/sdk-adapter.js';
import { MAX_REQUEST_BODY_BYTES } from '../src/transport/http-utils.js';
import { requireTcpAddress } from './test-helpers.js';

async function listen(server: http.Server | https.Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return requireTcpAddress(server.address(), 'fixture did not bind').port;
}

async function requestBody(request: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  request.on('data', chunk => chunks.push(Buffer.from(chunk)));
  await once(request, 'end');
  return Buffer.concat(chunks).toString('utf8');
}

function nativeHalf(modelId = 'gpt-5.6-sol'): DualCompactionNativeHalf {
  return {
    checkpoint: {
      connectionId: 1,
      lineageId: 1,
      lineageKey: 'native-lineage',
      key: 'a'.repeat(64),
      requestInputHashes: ['input-hash'],
      requestInputKinds: ['user'],
      expectedAssistantHashes: [],
      expectedAssistantKinds: [],
      compactedInput: [{ type: 'compaction', encrypted_content: 'opaque-openai-state' }],
      lastUsedAt: Date.now(),
      ttlMs: 60_000,
      retention: 'locked',
    },
    accountId: 'openai-account',
    modelId,
    compHash: '3000',
  };
}

const COMPACT_INSTRUCTION = [
  'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.',
  'Summarize the conversation.',
  'REMINDER: Do NOT call any tools. Respond with plain text only',
].join('\n');

async function hybridFailure(
  anthropicResponse: (request: AnthropicRequest) => {
    body?: string;
    statusCode?: number;
    contentType?: string;
    reset?: boolean;
    resetAfterHeaders?: boolean;
  },
  compactForHybrid?: (
    request: HybridNativeCompactionRequest,
  ) => Promise<DualCompactionNativeHalf>,
  claudeSessionId: string | null = '11111111-1111-4111-8111-111111111111',
  requestModel = 'claude-fable-5',
): Promise<{
  status: number;
  body: string;
  nativeStatus: string | null;
  pairFiles: string[];
  journalFiles: string[];
}> {
  const previousHome = process.env['CLODEX_HOME'];
  const home = mkdtempSync(join(tmpdir(), 'clodex-dual-endpoint-failure-'));
  process.env['CLODEX_HOME'] = home;
  const certificates = ensureHttpProxyCertificates();
  const origin = https.createServer({
    key: certificates.serverKey,
    cert: certificates.serverCert,
  }, async (request, response) => {
    const body = await requestBody(request);
    // SAFETY: The local HTTPS fixture accepts only the JSON request emitted by startHttpProxy.
    const parsedRequest = JSON.parse(body) as AnthropicRequest;
    const fixture = anthropicResponse(parsedRequest);
    if (fixture.reset) {
      request.socket.destroy();
      return;
    }
    if (fixture.resetAfterHeaders) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('event: message_start\ndata: {"type":"message_start","message":{"type":"message","content":[]}}\n\n');
      setImmediate(() => request.socket.destroy());
      return;
    }
    response.writeHead(fixture.statusCode ?? 200, {
      'content-type': fixture.contentType ?? 'application/json',
      'x-clodex-hybrid-native-status': 'paired',
    });
    response.end(fixture.body ?? '');
  });
  const originPort = await listen(origin);
  const route = {
    aliasId: 'clodex:openai-oauth:gpt-5.6-sol',
    realModelId: 'gpt-5.6-sol',
    displayName: 'Sol',
    upstreamUrl: '',
    apiKey: 'boot-token',
    modelFormat: 'openai' as const,
    npm: '@ai-sdk/openai' as const,
    providerId: 'openai-oauth',
    authType: 'oauth' as const,
  };
  const endpoint = await startHttpProxy({
    routes: [route],
    modelAliases: [{ name: 'sol', routeId: route.aliasId }],
    endpointMode: true,
    compactionModeForLaunchTicket: ticket => ticket === 'signed-ticket' ? 'hybrid' : undefined,
    adapterHandle: {
      port: 1,
      token: 'unused',
      compactForHybrid,
      replaceCatalog: () => {},
      close: () => {},
    },
    anthropicOrigin: `https://127.0.0.1:${originPort}`,
    anthropicRejectUnauthorized: false,
  });
  try {
    const response = await fetch(`http://127.0.0.1:${endpoint.port}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-clodex-launch-ticket': 'signed-ticket',
        ...(claudeSessionId && { 'x-claude-code-session-id': claudeSessionId }),
      },
      body: JSON.stringify({
        model: requestModel,
        messages: [
          { role: 'user', content: 'remember this visible turn' },
          { role: 'user', content: COMPACT_INSTRUCTION },
        ],
      }),
    });
    const body = await response.text();
    const checkpointDirectory = join(home, 'responses-checkpoints');
    const checkpointFiles = existsSync(checkpointDirectory)
      ? readdirSync(checkpointDirectory)
      : [];
    return {
      status: response.status,
      body,
      nativeStatus: response.headers.get('x-clodex-hybrid-native-status'),
      pairFiles: checkpointFiles.filter(name => name.startsWith('v5-p-')),
      journalFiles: checkpointFiles.filter(name => name.startsWith('v5-j-')),
    };
  } finally {
    await endpoint.close();
    origin.closeAllConnections();
    origin.close();
    if (previousHome === undefined) delete process.env['CLODEX_HOME'];
    else process.env['CLODEX_HOME'] = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
}

async function preservesOneMillionModelIdentity(): Promise<void> {
  const certificates = ensureHttpProxyCertificates();
  const upstreamModels: string[] = [];
  const origin = https.createServer({
    key: certificates.serverKey,
    cert: certificates.serverCert,
  }, async (request, response) => {
    // SAFETY: this fixture sends only the Anthropic request shape below.
    const body = JSON.parse(await requestBody(request)) as AnthropicRequest;
    upstreamModels.push(body.model);
    if (body.stream) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end([
        'event: message_start',
        `data: ${JSON.stringify({
          type: 'message_start',
          message: { type: 'message', model: body.model, content: [] },
        })}`,
        '',
        '',
      ].join('\n'));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ type: 'message', model: body.model, content: [] }));
  });
  const originPort = await listen(origin);
  const endpoint = await startHttpProxy({
    routes: [],
    endpointMode: true,
    compactionModeForLaunchTicket: ticket => ticket === 'signed-ticket' ? 'hybrid' : undefined,
    anthropicOrigin: `https://127.0.0.1:${originPort}`,
    anthropicRejectUnauthorized: false,
  });
  const send = (model: string, stream: boolean) => fetch(
    `http://127.0.0.1:${endpoint.port}/v1/messages`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-clodex-launch-ticket': 'signed-ticket',
      },
      body: JSON.stringify({
        model,
        stream,
        messages: [{ role: 'user', content: 'hello' }],
      }),
    },
  );
  try {
    const json = await send('claude-fable-5[1M]', false);
    expect(json.status).toBe(200);
    expect(await json.json()).toMatchObject({ model: 'claude-fable-5[1M]' });

    const sse = await send('claude-fable-5[1m]', true);
    expect(sse.status).toBe(200);
    expect(await sse.text()).toContain('"model":"claude-fable-5[1m]"');
    expect(upstreamModels).toEqual(['claude-fable-5', 'claude-fable-5']);
  } finally {
    await endpoint.close();
    origin.closeAllConnections();
    origin.close();
  }
}

async function startRollingHybridFixture(
  ensureHybridCheckpoint: (
    request: HybridNativeCompactionRequest,
  ) => Promise<HybridCheckpointEnsureResult>,
) {
  const certificates = ensureHttpProxyCertificates();
  const origin = https.createServer({
    key: certificates.serverKey,
    cert: certificates.serverCert,
  }, async (request, response) => {
    // SAFETY: this fixture receives only requests emitted by startHttpProxy.
    const body = JSON.parse(await requestBody(request)) as AnthropicRequest;
    const latest = body.messages.at(-1)?.content;
    if (latest === 'fail upstream') {
      response.writeHead(529, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        type: 'error',
        error: { type: 'overloaded_error', message: 'fixture failure' },
      }));
      return;
    }
    if (latest === 'stream error') {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end([
        'event: message_start',
        `data: ${JSON.stringify({
          type: 'message_start',
          message: { type: 'message', model: body.model, content: [] },
        })}`,
        '',
        'event: content_block_delta',
        `data: ${JSON.stringify({
          type: 'content_block_delta',
          delta: { type: 'text_delta', text: 'partial text' },
        })}`,
        '',
        'event: error',
        `data: ${JSON.stringify({
          type: 'error',
          error: { type: 'overloaded_error', message: 'stream failed' },
        })}`,
        '',
        '',
      ].join('\n'));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      type: 'message',
      model: body.model,
      content: [{
        type: 'text',
        text: `<summary>${'portable checkpoint context '.repeat(12)}</summary>`,
      }],
    }));
  });
  const originPort = await listen(origin);
  const endpoint = await startHttpProxy({
    routes: [],
    endpointMode: true,
    adapterHandle: {
      port: 1,
      token: 'unused',
      ensureHybridCheckpoint,
      replaceCatalog: () => {},
      close: () => Promise.resolve(),
    },
    compactionModeForLaunchTicket: ticket => ticket === 'hybrid-ticket'
      ? 'hybrid'
      : 'portable',
    anthropicOrigin: `https://127.0.0.1:${originPort}`,
    anthropicRejectUnauthorized: false,
  });
  const send = async ({
    text,
    ticket = 'hybrid-ticket',
    sessionId = '22222222-2222-4222-8222-222222222222',
    agentId,
    compact = false,
  }: {
    text: string;
    ticket?: string;
    sessionId?: string;
    agentId?: string;
    compact?: boolean;
  }) => {
    const response = await fetch(`http://127.0.0.1:${endpoint.port}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-clodex-launch-ticket': ticket,
        'x-claude-code-session-id': sessionId,
        ...(agentId && { 'x-claude-code-agent-id': agentId }),
      },
      body: JSON.stringify({
        model: 'claude-fable-5',
        messages: [
          { role: 'user', content: text },
          ...(compact ? [{ role: 'user', content: COMPACT_INSTRUCTION }] : []),
        ],
      }),
    });
    await response.text();
    return response;
  };
  return {
    endpoint,
    send,
    close: async () => {
      await endpoint.close();
      origin.closeAllConnections();
      origin.close();
    },
  };
}

function registerRollingHybridTests(): void {
  it('rolls only after a successful ordinary Hybrid Claude turn', async () => {
    const calls: HybridNativeCompactionRequest[] = [];
    let firstCall!: () => void;
    const called = new Promise<void>(resolve => { firstCall = resolve; });
    const fixture = await startRollingHybridFixture(request => {
      calls.push(request);
      firstCall();
      return Promise.resolve({ status: 'updated', native: nativeHalf('gpt-5.6-terra') });
    });
    try {
      expect((await fixture.send({ text: 'successful hybrid turn' })).status).toBe(200);
      await called;
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        activeModelId: 'claude-fable-5',
        claudeSessionId: '22222222-2222-4222-8222-222222222222',
      });
      expect(calls[0]?.body.messages).toEqual([
        { role: 'user', content: 'successful hybrid turn' },
      ]);
      await fixture.endpoint.waitForHybridCheckpoint({
        sessionId: '22222222-2222-4222-8222-222222222222',
      }, 1_000);
      expect(fixture.endpoint.hybridRollingCheckpoints()).toEqual([expect.objectContaining({
        ownerModel: 'terra',
        state: 'healthy',
      })]);

      expect((await fixture.send({ text: 'fail upstream' })).status).toBe(529);
      expect((await fixture.send({ text: 'portable turn', ticket: 'portable-ticket' })).status)
        .toBe(200);
      expect((await fixture.send({ text: 'manual compact', compact: true })).status).toBe(200);
      await Bun.sleep(10);
      expect(calls).toHaveLength(1);
    } finally {
      await fixture.close();
    }
  });

  it('does not roll after a 200 SSE response ends with an error', async () => {
    let calls = 0;
    const fixture = await startRollingHybridFixture(() => {
      calls += 1;
      return Promise.resolve({ status: 'not-needed' });
    });
    try {
      expect((await fixture.send({ text: 'stream error' })).status).toBe(200);
      await Bun.sleep(10);
      expect(calls).toBe(0);
    } finally {
      await fixture.close();
    }
  });

  it('coalesces pending rolls to the latest turn and reports wait timeouts', async () => {
    const calls: HybridNativeCompactionRequest[] = [];
    let firstStarted!: () => void;
    let releaseFirst!: () => void;
    const started = new Promise<void>(resolve => { firstStarted = resolve; });
    const blocked = new Promise<void>(resolve => { releaseFirst = resolve; });
    const fixture = await startRollingHybridFixture(async request => {
      calls.push(request);
      if (calls.length === 1) {
        firstStarted();
        await blocked;
      }
      return { status: 'not-needed' };
    });
    const session = { sessionId: '22222222-2222-4222-8222-222222222222' };
    try {
      expect((await fixture.send({ text: 'first turn' })).status).toBe(200);
      await started;
      expect(await fixture.endpoint.waitForHybridCheckpoint(session, 10)).toBe(false);
      expect(fixture.endpoint.hybridRollingCheckpoints()).toEqual([expect.objectContaining({
        ownerModel: 'sol',
        state: 'rolling',
      })]);

      expect((await fixture.send({ text: 'superseded second turn' })).status).toBe(200);
      expect((await fixture.send({ text: 'latest third turn' })).status).toBe(200);
      await Bun.sleep(0);
      expect(calls).toHaveLength(1);

      releaseFirst();
      expect(await fixture.endpoint.waitForHybridCheckpoint(session, 1_000)).toBe(true);
      expect(calls).toHaveLength(2);
      expect(calls.map(call => call.body.messages.at(-1)?.content)).toEqual([
        'first turn',
        'latest third turn',
      ]);
      expect(fixture.endpoint.hybridRollingCheckpoints()).toEqual([expect.objectContaining({
        ownerModel: 'sol',
        state: 'missing',
      })]);
    } finally {
      releaseFirst();
      await fixture.close();
    }
  });
}

function registerHybridFallbackTests(): void {
  it('uses the active model policy and falls back through typed readable failures', async () => {
    const summary = `<summary>${'Opus fallback context '.repeat(12)}</summary>`;
    const readableModels: string[] = [];
    const readableMessages: AnthropicRequest['messages'][] = [];
    const nativeRequests: HybridNativeCompactionRequest[] = [];
    const result = await hybridFailure(
      request => {
        readableModels.push(request.model);
        readableMessages.push(request.messages);
        if (request.model === 'claude-fable-5-1') {
          return {
            statusCode: 529,
            body: JSON.stringify({
              type: 'error',
              error: { type: 'overloaded_error', message: 'temporarily overloaded' },
            }),
          };
        }
        return {
          body: JSON.stringify({
            type: 'message',
            model: request.model,
            content: [{ type: 'text', text: summary }],
          }),
        };
      },
      async request => {
        nativeRequests.push(request);
        return nativeHalf();
      },
      '11111111-1111-4111-8111-111111111112',
      'sol',
    );

    expect(result.status).toBe(200);
    expect(result.nativeStatus).toBe('paired');
    expect(result.body).toContain(summary);
    expect(result.body).toContain('"model":"sol"');
    expect(readableModels).toEqual(['claude-fable-5-1', 'claude-opus-5']);
    expect(readableMessages[1]).toEqual(readableMessages[0]);
    expect(nativeRequests).toHaveLength(1);
    expect(nativeRequests[0]).toMatchObject({
      activeModelId: 'gpt-5.6-sol',
    });
    expect(nativeRequests[0]?.modelId).toBeUndefined();
    expect(nativeRequests[0]?.body.messages).toEqual(readableMessages[0]);
  });

  it('falls back after a readable compactor connection fails', async () => {
    const summary = `<summary>${'Opus recovery context '.repeat(12)}</summary>`;
    const readableModels: string[] = [];
    const result = await hybridFailure(
      request => {
        readableModels.push(request.model);
        if (request.model === 'claude-fable-5-1') return { reset: true };
        return {
          body: JSON.stringify({
            type: 'message',
            model: request.model,
            content: [{ type: 'text', text: summary }],
          }),
        };
      },
      () => Promise.resolve(nativeHalf()),
      '11111111-1111-4111-8111-111111111114',
      'sol',
    );

    expect(result.status).toBe(200);
    expect(result.body).toContain(summary);
    expect(readableModels).toEqual(['claude-fable-5-1', 'claude-opus-5']);
  });

  it('does not fall back after a readable compactor response starts', async () => {
    const readableModels: string[] = [];
    const result = await hybridFailure(request => {
      readableModels.push(request.model);
      return { resetAfterHeaders: true };
    });

    expect(result.status).toBe(502);
    expect(result.body).toContain('Anthropic readable compaction failed');
    expect(readableModels).toEqual(['claude-fable-5-1']);
  });

  it('does not fall back after a malformed successful compaction response', async () => {
    const readableModels: string[] = [];
    const result = await hybridFailure(request => {
      readableModels.push(request.model);
      return {
        body: JSON.stringify({
          type: 'message',
          model: request.model,
          content: [{ type: 'compaction', content: null }],
        }),
      };
    });

    expect(result.status).toBe(502);
    expect(result.body).toContain('Anthropic readable compaction failed');
    expect(readableModels).toEqual(['claude-fable-5-1']);
  });

  it('stores the actual native winner returned by the fallback coordinator', async () => {
    const summary = `<summary>${'Fable portable context '.repeat(12)}</summary>`;
    const nativeModels: Array<string | undefined> = [];
    const result = await hybridFailure(
      () => ({
        body: JSON.stringify({
          type: 'message',
          model: 'claude-fable-5',
          content: [{ type: 'text', text: summary }],
        }),
      }),
      async request => {
        nativeModels.push(request.modelId);
        expect(request.activeModelId).toBe('claude-fable-5');
        return nativeHalf('gpt-5.6-terra');
      },
      '11111111-1111-4111-8111-111111111113',
    );

    expect(result.status).toBe(200);
    expect(result.nativeStatus).toBe('paired');
    expect(nativeModels).toEqual([undefined]);
    expect(result.pairFiles).toHaveLength(1);
    expect(result.journalFiles).toEqual([]);
  });

  it('does not spend native or fallback requests after an unapproved readable failure', async () => {
    const readableModels: string[] = [];
    let nativeCalls = 0;
    const result = await hybridFailure(
      request => {
        readableModels.push(request.model);
        return {
          statusCode: 401,
          body: JSON.stringify({
            type: 'error',
            error: { type: 'authentication_error', message: 'invalid credential' },
          }),
        };
      },
      async () => {
        nativeCalls += 1;
        return nativeHalf();
      },
    );

    expect(result.status).toBe(401);
    expect(readableModels).toEqual(['claude-fable-5-1']);
    expect(nativeCalls).toBe(0);
    expect(result.pairFiles).toEqual([]);
    expect(result.journalFiles).toEqual([]);
  });

  it('falls back but never publishes partial readable text after an SSE error', async () => {
    const partial = `<summary>${'partial context '.repeat(12)}</summary>`;
    const readableModels: string[] = [];
    let nativeCalls = 0;
    const result = await hybridFailure(
      request => {
        readableModels.push(request.model);
        return {
          contentType: 'text/event-stream',
          body: [
            'event: message_start',
            `data: ${JSON.stringify({
              type: 'message_start',
              message: { type: 'message', model: request.model, content: [] },
            })}`,
            '',
            'event: content_block_delta',
            `data: ${JSON.stringify({
              type: 'content_block_delta',
              delta: { type: 'text_delta', text: partial },
            })}`,
            '',
            'event: error',
            `data: ${JSON.stringify({
              type: 'error',
              error: { type: 'overloaded_error', message: 'stream failed' },
            })}`,
            '',
            '',
          ].join('\n'),
        };
      },
      async () => {
        nativeCalls += 1;
        return nativeHalf();
      },
    );

    expect(result.status).toBe(502);
    expect(result.body).not.toContain(partial);
    expect(readableModels).toEqual([
      'claude-fable-5-1',
      'claude-opus-5',
      'claude-sonnet-5',
    ]);
    expect(nativeCalls).toBe(0);
    expect(result.pairFiles).toEqual([]);
    expect(result.journalFiles).toEqual([]);
  });
}

describe('zero-patch Anthropic endpoint', () => {
  it('rejects a compressed body that expands past the request limit', async () => {
    const endpoint = await startHttpProxy({
      routes: [],
      endpointMode: true,
      compactionModeForLaunchTicket: ticket => ticket === 'signed-ticket' ? 'hybrid' : undefined,
    });
    try {
      const compressed = gzipSync(Buffer.alloc(MAX_REQUEST_BODY_BYTES + 1, 0x20));
      expect(compressed.length).toBeLessThan(MAX_REQUEST_BODY_BYTES);
      const response = await fetch(`http://127.0.0.1:${endpoint.port}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-encoding': 'gzip',
          'content-type': 'application/json',
          'x-clodex-launch-ticket': 'signed-ticket',
        },
        body: compressed,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: {
          type: 'invalid_request_error',
          message: 'Unable to inspect compressed request body',
        },
      });
    } finally {
      await endpoint.close();
    }
  });

  it('forwards the verified effort through the endpoint identity resolver', async () => {
    let observed: [modelId: string, launchTicket: string, requestedEffort: string | undefined] | undefined;
    const endpoint = await startHttpProxy({
      routes: [],
      endpointMode: true,
      adapterHandle: {
        port: 1,
        token: 'unused',
        resolveNativeCompactionIdentity: async (modelId, launchTicket, requestedEffort) => {
          observed = [modelId, launchTicket, requestedEffort];
          return {
            accountId: 'account-one',
            endpoint: 'wss://example.test/responses',
            modelId: 'gpt-5.6-sol',
            resolvedEffort: 'high',
          };
        },
        replaceCatalog: () => {},
        close: () => {},
      },
    });
    try {
      expect(await endpoint.resolveNativeCompactionIdentity('sol', 'ticket', 'high'))
        .toMatchObject({ modelId: 'gpt-5.6-sol', resolvedEffort: 'high' });
      expect(observed).toEqual(['sol', 'ticket', 'high']);
    } finally {
      await endpoint.close();
    }
  });

  it('requires a signed launch ticket, preserves Claude OAuth, and strips local headers upstream', async () => {
    const certificates = ensureHttpProxyCertificates();
    const observed: Array<{ url?: string; host?: string; authorization?: string; ticket?: string }> = [];
    const origin = https.createServer({
      key: certificates.serverKey,
      cert: certificates.serverCert,
    }, async (request, response) => {
      await requestBody(request);
      observed.push({
        url: request.url,
        host: request.headers.host,
        authorization: request.headers.authorization,
        ticket: Array.isArray(request.headers['x-clodex-launch-ticket'])
          ? request.headers['x-clodex-launch-ticket'][0]
          : request.headers['x-clodex-launch-ticket'],
      });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ type: 'message', content: [] }));
    });
    const originPort = await listen(origin);
    const endpoint = await startHttpProxy({
      routes: [],
      endpointMode: true,
      compactionModeForLaunchTicket: ticket => ticket === 'signed-ticket' ? 'hybrid' : undefined,
      anthropicOrigin: `https://127.0.0.1:${originPort}`,
      anthropicRejectUnauthorized: false,
    });
    const send = (path: string, ticket?: string) => fetch(
      `http://127.0.0.1:${endpoint.port}${path}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer claude-subscription-oauth',
          ...(ticket && { 'x-clodex-launch-ticket': ticket }),
        },
        body: JSON.stringify({
          model: 'claude-fable-5',
          messages: [{ role: 'user', content: 'hello' }],
        }),
      },
    );

    try {
      expect(endpoint.caCertPath).toBe('');
      expect((await fetch(`http://127.0.0.1:${endpoint.port}/`, { method: 'HEAD' })).status).toBe(200);
      expect((await fetch(`http://127.0.0.1:${endpoint.port}/api/hello`, { method: 'HEAD' })).status).toBe(200);
      expect((await send('/v1/messages')).status).toBe(401);
      expect((await fetch(`http://127.0.0.1:${endpoint.port}/v1/models`)).status).toBe(401);
      expect((await fetch(`http://127.0.0.1:${endpoint.port}/v1/models`, {
        headers: {
          origin: 'https://evil.example',
          'x-clodex-launch-ticket': 'signed-ticket',
        },
      })).status).toBe(403);
      expect((await send('/unknown', 'signed-ticket')).status).toBe(404);
      expect((await fetch(`http://127.0.0.1:${endpoint.port}/v1/messages`, {
        headers: { 'x-clodex-launch-ticket': 'signed-ticket' },
      })).status).toBe(405);
      expect((await send('/v1/messages', 'signed-ticket')).status).toBe(200);
      expect((await send('/anthropic/v1/messages/count_tokens', 'signed-ticket')).status).toBe(200);
      expect(observed).toEqual([
        {
          url: '/v1/messages',
          host: `127.0.0.1:${originPort}`,
          authorization: 'Bearer claude-subscription-oauth',
          ticket: undefined,
        },
        {
          url: '/v1/messages/count_tokens',
          host: `127.0.0.1:${originPort}`,
          authorization: 'Bearer claude-subscription-oauth',
          ticket: undefined,
        },
      ]);
    } finally {
      await endpoint.close();
      origin.closeAllConnections();
      origin.close();
    }
  });

  it('strips the client-only 1M suffix upstream and preserves the response model id',
    preservesOneMillionModelIdentity);

  registerRollingHybridTests();

  it('does not pass Anthropic credentials into translated routes', async () => {
    const observed: http.IncomingHttpHeaders[] = [];
    const adapter = http.createServer(async (request, response) => {
      await requestBody(request);
      observed.push(request.headers);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ type: 'message', content: [] }));
    });
    const adapterPort = await listen(adapter);
    const route = {
      aliasId: 'clodex:openai-oauth:gpt-5.6-sol',
      realModelId: 'gpt-5.6-sol',
      displayName: 'Sol',
      upstreamUrl: '',
      apiKey: 'boot-token',
      modelFormat: 'openai' as const,
      npm: '@ai-sdk/openai' as const,
      providerId: 'openai-oauth',
      authType: 'oauth' as const,
    };
    const endpoint = await startHttpProxy({
      routes: [route],
      modelAliases: [{ name: 'sol', routeId: route.aliasId }],
      endpointMode: true,
      compactionModeForLaunchTicket: ticket => ticket === 'signed-ticket' ? 'hybrid' : undefined,
      adapterHandle: {
        port: adapterPort,
        token: 'adapter-token',
        replaceCatalog: () => {},
        close: () => {},
      },
    });
    try {
      const models = await fetch(`http://127.0.0.1:${endpoint.port}/v1/models`, {
        headers: { 'x-clodex-launch-ticket': 'signed-ticket' },
      });
      expect(models.status).toBe(200);
      // SAFETY: this test fixture controls the local model-list response.
      expect((await models.json() as { data: Array<{ id: string }> }).data.map(model => model.id))
        .toEqual(['sol', route.aliasId]);
      const model = await fetch(`http://127.0.0.1:${endpoint.port}/v1/models/sol`, {
        headers: { 'x-clodex-launch-ticket': 'signed-ticket' },
      });
      expect(model.status).toBe(200);
      expect(await model.json()).toMatchObject({
        id: 'sol',
        type: 'model',
        display_name: 'Sol',
      });
      const unknownModel = await fetch(`http://127.0.0.1:${endpoint.port}/v1/models/unknown`, {
        headers: { 'x-clodex-launch-ticket': 'signed-ticket' },
      });
      expect(unknownModel.status).toBe(404);
      const response = await fetch(`http://127.0.0.1:${endpoint.port}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer claude-subscription-oauth',
          'x-api-key': 'anthropic-api-key',
          'x-clodex-launch-ticket': 'signed-ticket',
        },
        body: JSON.stringify({ model: 'sol', messages: [{ role: 'user', content: 'hello' }] }),
      });
      expect(response.status).toBe(200);
      expect(observed).toHaveLength(1);
      expect(observed[0]?.authorization).toBeUndefined();
      expect(observed[0]?.['x-api-key']).toBe('adapter-token');
      expect(observed[0]?.['x-clodex-launch-ticket']).toBe('signed-ticket');

      const replacement = {
        ...route,
        aliasId: 'clodex:openai-oauth:gpt-5.6-luna',
        realModelId: 'gpt-5.6-luna',
        displayName: 'Luna',
      };
      endpoint.replaceCatalog(
        [replacement],
        replacement.aliasId,
        [{ name: 'luna', routeId: replacement.aliasId }],
      );
      const refreshedModels = await fetch(`http://127.0.0.1:${endpoint.port}/v1/models`, {
        headers: { 'x-clodex-launch-ticket': 'signed-ticket' },
      });
      // SAFETY: this test fixture controls the local model-list response.
      const refreshedBody = await refreshedModels.json() as { data: Array<{ id: string }> };
      expect(refreshedBody.data.map(entry => entry.id)).toEqual(['luna', replacement.aliasId]);
    } finally {
      await endpoint.close();
      adapter.closeAllConnections();
      adapter.close();
    }
  });

  it('rejects malformed and structurally invalid message bodies before routing', async () => {
    let anthropicRequests = 0;
    let adapterRequests = 0;
    const certificates = ensureHttpProxyCertificates();
    const origin = https.createServer({
      key: certificates.serverKey,
      cert: certificates.serverCert,
    }, async (request, response) => {
      anthropicRequests += 1;
      await requestBody(request);
      response.end(JSON.stringify({ type: 'message', content: [] }));
    });
    const adapter = http.createServer(async (request, response) => {
      adapterRequests += 1;
      await requestBody(request);
      response.end(JSON.stringify({ type: 'message', content: [] }));
    });
    const originPort = await listen(origin);
    const adapterPort = await listen(adapter);
    const route = {
      aliasId: 'clodex:openai-oauth:gpt-5.6-sol',
      realModelId: 'gpt-5.6-sol',
      displayName: 'Sol',
      upstreamUrl: '',
      apiKey: 'boot-token',
      modelFormat: 'openai' as const,
      npm: '@ai-sdk/openai' as const,
      providerId: 'openai-oauth',
      authType: 'oauth' as const,
    };
    const endpoint = await startHttpProxy({
      routes: [route],
      modelAliases: [{ name: 'sol', routeId: route.aliasId }],
      endpointMode: true,
      compactionModeForLaunchTicket: ticket => ticket === 'signed-ticket' ? 'hybrid' : undefined,
      adapterHandle: {
        port: adapterPort,
        token: 'adapter-token',
        replaceCatalog: () => {},
        close: () => {},
      },
      anthropicOrigin: `https://127.0.0.1:${originPort}`,
      anthropicRejectUnauthorized: false,
    });
    const send = (body: string) => fetch(`http://127.0.0.1:${endpoint.port}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-clodex-launch-ticket': 'signed-ticket',
      },
      body,
    });

    try {
      const malformed = await send('{"model":"sol",');
      expect(malformed.status).toBe(400);
      expect(await malformed.json()).toMatchObject({
        error: { type: 'invalid_request_error', message: 'Invalid Anthropic request body' },
      });
      const invalidBodies = [
        { model: 'sol' },
        { model: 'sol', messages: [null] },
        { model: 'sol', messages: [{ role: 'operator', content: 'hello' }] },
        { model: 'sol', messages: [{ role: 'user', content: null }] },
        { model: 'sol', messages: [{ role: 'user', content: [null] }] },
        { model: 'sol', messages: [{ role: 'user', content: [{ type: 'text', text: 42 }] }] },
        { model: 'sol', messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: '1' }] }] },
        {
          model: 'sol',
          messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: '1', content: {} }] }],
        },
        { model: 'sol', messages: [{ role: 'user', content: [{ type: 'future_block' }] }] },
        { model: 'sol', messages: [{ role: 'user', content: 'hello' }], tools: [null] },
        { model: 'sol', messages: [{ role: 'user', content: 'hello' }], tools: [{ name: 42 }] },
        { model: 'sol', messages: [{ role: 'user', content: 'hello' }], max_tokens: 'many' },
        { model: 'sol', messages: [{ role: 'user', content: 'hello' }], temperature: 2 },
        { model: 'sol', messages: [{ role: 'user', content: 'hello' }], stream: 'yes' },
        {
          model: 'sol',
          system: [{ type: 'future_system_block', text: 'future instruction' }],
          messages: [{ role: 'user', content: 'hello' }],
        },
        { model: 'sol', messages: [{ role: 'user', content: 'hello' }], tool_choice: { type: 'tool' } },
        { model: 'sol', messages: [{ role: 'user', content: 'hello' }], output_config: { effort: 42 } },
      ];
      for (const body of invalidBodies) {
        const invalid = await send(JSON.stringify(body));
        expect(invalid.status).toBe(400);
        expect(await invalid.json()).toMatchObject({
          error: { type: 'invalid_request_error', message: 'Invalid Anthropic request body' },
        });
      }
      expect(anthropicRequests).toBe(0);
      expect(adapterRequests).toBe(0);

      const valid = await send(JSON.stringify({
        model: 'sol',
        system: ['Keep working.', { text: 'Use tools when needed.' }],
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'Inspect the file.' }] },
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tool-1', name: 'read_file', input: { path: 'a.txt' } }],
          },
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: [{ type: 'text', text: 'ok' }] }],
          },
        ],
        tools: [{
          name: 'read_file',
          description: 'Read one file',
          input_schema: { type: 'object', properties: { path: { type: 'string' } } },
        }],
      }));
      expect(valid.status).toBe(200);
      expect(adapterRequests).toBe(1);

      const futureAnthropicBlock = await send(JSON.stringify({
        model: 'claude-sonnet-4-6',
        system: [{ type: 'future_system_block', text: 'future instruction' }],
        messages: [{ role: 'user', content: [{ type: 'future_anthropic_block', payload: {} }] }],
      }));
      expect(futureAnthropicBlock.status).toBe(200);
      expect(anthropicRequests).toBe(1);
    } finally {
      await endpoint.close();
      origin.closeAllConnections();
      origin.close();
      adapter.closeAllConnections();
      adapter.close();
    }
  });

  it('uses the readable Claude summary as canonical and pairs compatible native state', async () => {
    const previousHome = process.env['CLODEX_HOME'];
    const home = mkdtempSync(join(tmpdir(), 'clodex-dual-endpoint-'));
    process.env['CLODEX_HOME'] = home;
    const certificates = ensureHttpProxyCertificates();
    const summary = `<summary>${'portable Fable context '.repeat(12)}</summary>`;
    let readableRequestBody = '';
    let readableBeta: string | undefined;
    let readableArrived!: () => void;
    const readableReady = new Promise<void>(resolve => { readableArrived = resolve; });
    const origin = https.createServer({
      key: certificates.serverKey,
      cert: certificates.serverCert,
    }, async (request, response) => {
      readableRequestBody = await requestBody(request);
      readableBeta = Array.isArray(request.headers['anthropic-beta'])
        ? request.headers['anthropic-beta'].join(',')
        : request.headers['anthropic-beta'];
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'x-readable-checkpoint': 'held',
      });
      response.end([
        'event: message_start',
        `data: ${JSON.stringify({
          type: 'message_start',
          message: { type: 'message', model: 'claude-fable-5', content: [] },
        })}`,
        '',
        'event: content_block_delta',
        `data: ${JSON.stringify({
          type: 'content_block_delta',
          delta: { type: 'text_delta', text: summary },
        })}`,
        '',
        'event: message_stop',
        `data: ${JSON.stringify({ type: 'message_stop' })}`,
        '',
        '',
      ].join('\n'));
      readableArrived();
    });
    const originPort = await listen(origin);
    let releaseNative!: (value: {
      checkpoint: {
        connectionId: number;
        lineageId: number;
        lineageKey: string;
        key: string;
        requestInputHashes: string[];
        requestInputKinds: string[];
        expectedAssistantHashes: string[];
        expectedAssistantKinds: string[];
        compactedInput: Array<{ type: string; encrypted_content: string }>;
        lastUsedAt: number;
        ttlMs: number;
        retention: 'locked';
      };
      accountId: string;
      modelId: string;
      compHash: string;
    }) => void;
    const nativeReady = new Promise<Parameters<typeof releaseNative>[0]>(resolve => {
      releaseNative = resolve;
    });
    let nativeRequestBody: AnthropicRequest | undefined;
    const route = {
      aliasId: 'clodex:openai-oauth:gpt-5.6-sol',
      realModelId: 'gpt-5.6-sol',
      displayName: 'Sol',
      upstreamUrl: '',
      apiKey: 'boot-token',
      modelFormat: 'openai' as const,
      npm: '@ai-sdk/openai' as const,
      providerId: 'openai-oauth',
      authType: 'oauth' as const,
    };
    const endpoint = await startHttpProxy({
      routes: [route],
      modelAliases: [{ name: 'sol', routeId: route.aliasId }],
      endpointMode: true,
      compactionModeForLaunchTicket: ticket => ticket === 'signed-ticket' ? 'hybrid' : undefined,
      adapterHandle: {
        port: 1,
        token: 'unused',
        compactForHybrid: async request => {
          nativeRequestBody = request.body;
          return nativeReady;
        },
        replaceCatalog: () => {},
        close: () => {},
      },
      anthropicOrigin: `https://127.0.0.1:${originPort}`,
      anthropicRejectUnauthorized: false,
    });
    let downstreamSettled = false;
    const downstream = fetch(`http://127.0.0.1:${endpoint.port}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-clodex-launch-ticket': 'signed-ticket',
        'x-claude-code-session-id': '11111111-1111-4111-8111-111111111111',
      },
      body: JSON.stringify({
        model: 'sol',
        stream: true,
        messages: [
          { role: 'user', content: 'remember this visible turn' },
          { role: 'user', content: COMPACT_INSTRUCTION },
        ],
      }),
    }).then(response => {
      downstreamSettled = true;
      return response;
    });

    try {
      await readableReady;
      await Bun.sleep(10);
      expect(downstreamSettled).toBe(false);
      releaseNative(nativeHalf());
      const response = await downstream;
      expect(downstreamSettled).toBe(true);
      expect(response.status).toBe(200);
      expect(response.headers.get('x-clodex-hybrid-native-status')).toBe('paired');
      expect(response.headers.get('x-readable-checkpoint')).toBe('held');
      const responseBody = await response.text();
      expect(responseBody).toContain(summary);
      expect(responseBody).toContain('"model":"sol"');
      expect(responseBody).not.toContain('"model":"claude-fable-5-1"');
      expect(responseBody).not.toContain('Context compacted natively by OpenAI');
      // SAFETY: The fixture records the JSON body accepted by the Anthropic endpoint.
      const readableRequest = JSON.parse(readableRequestBody) as AnthropicRequest;
      expect(readableRequest.model).toBe('claude-fable-5-1');
      expect(readableBeta).toBe('context-1m-2025-08-07,compact-2026-01-12');
      expect(readableRequest.messages.at(-1)?.content).toBe(COMPACT_INSTRUCTION);
      expect(nativeRequestBody?.messages).toEqual(readableRequest.messages);
      expect(readdirSync(join(home, 'responses-checkpoints'))
        .filter(name => name.startsWith('v5-p-'))).toHaveLength(1);
      expect(readdirSync(join(home, 'responses-checkpoints'))
        .filter(name => name.startsWith('v5-j-'))).toHaveLength(0);
    } finally {
      await endpoint.close();
      origin.closeAllConnections();
      origin.close();
      if (previousHome === undefined) delete process.env['CLODEX_HOME'];
      else process.env['CLODEX_HOME'] = previousHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('commits the readable summary when OpenAI rejects the larger Fable prefix', async () => {
    const summary = `<summary>${'private readable context '.repeat(12)}</summary>`;
    const result = await hybridFailure(
      () => ({
        body: JSON.stringify({ type: 'message', content: [{ type: 'text', text: summary }] }),
      }),
      () => Promise.reject(new Error('input exceeds the OpenAI context window')),
    );
    expect(result.status).toBe(200);
    expect(result.body).toContain(summary);
    expect(result.nativeStatus).toBe('compaction-failed');
    expect(result.pairFiles).toEqual([]);
    expect(result.journalFiles).toEqual([]);
  });

  registerHybridFallbackTests();

  it('commits the readable summary when no optional OpenAI compactor is available', async () => {
    const summary = `<summary>${'canonical readable context '.repeat(12)}</summary>`;
    const result = await hybridFailure(
      () => ({
        body: JSON.stringify({ type: 'message', content: [{ type: 'text', text: summary }] }),
      }),
    );
    expect(result.status).toBe(200);
    expect(result.body).toContain(summary);
    expect(result.nativeStatus).toBe('unavailable');
    expect(result.pairFiles).toEqual([]);
    expect(result.journalFiles).toEqual([]);
  });

  it('commits the readable summary without a session id needed only by native state', async () => {
    const summary = `<summary>${'session-independent readable context '.repeat(12)}</summary>`;
    const result = await hybridFailure(
      () => ({
        body: JSON.stringify({ type: 'message', content: [{ type: 'text', text: summary }] }),
      }),
      () => Promise.reject(new Error('must not run')),
      null,
    );
    expect(result.status).toBe(200);
    expect(result.body).toContain(summary);
    expect(result.nativeStatus).toBe('session-unavailable');
    expect(result.pairFiles).toEqual([]);
    expect(result.journalFiles).toEqual([]);
  });

  it('does not publish a pair when the readable compact response is invalid', async () => {
    const result = await hybridFailure(
      () => ({ body: JSON.stringify({ type: 'message', content: [] }) }),
      () => Promise.resolve(nativeHalf()),
    );
    expect(result.status).toBe(502);
    expect(result.body).toContain('Anthropic readable compaction failed');
    expect(result.pairFiles).toEqual([]);
    expect(result.journalFiles).toEqual([]);
  });

});
