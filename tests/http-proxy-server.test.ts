import { afterAll, beforeAll, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as https from 'node:https';
import * as http from 'node:http';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { EventEmitter, once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { ensureHttpProxyCaBundle, ensureHttpProxyCertificates } from '../src/http-proxy/ca.js';
import { shouldInterceptConnect, startHttpProxy } from '../src/http-proxy/server.js';
import { flushTraceLogs } from '../src/observability/trace-log.js';
import { UPSTREAM_MAX_RETRIES_HEADER } from '../src/transport/upstream-retry.js';
import { requireTcpAddress, type JsonObject } from './test-helpers.js';

const testHome = mkdtempSync(join(tmpdir(), 'clodex-http-proxy-'));
const previousRelayHome = process.env['CLODEX_HOME'];
const rawMitmSockets = new WeakMap<tls.TLSSocket, net.Socket>();
const outboundProxyEnvNames = [
  'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy',
] as const;

function replaceOutboundProxyEnv(httpsProxy?: string): () => void {
  // SAFETY: Every key comes from outboundProxyEnvNames and every value from process.env.
  const previous = Object.fromEntries(
    outboundProxyEnvNames.map(name => [name, process.env[name]]),
  ) as Record<typeof outboundProxyEnvNames[number], string | undefined>;
  for (const name of outboundProxyEnvNames) delete process.env[name];
  if (httpsProxy !== undefined) process.env['HTTPS_PROXY'] = httpsProxy;
  return () => {
    for (const name of outboundProxyEnvNames) {
      const value = previous[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

async function readFlushedLog(path: string): Promise<string> {
  await flushTraceLogs(path);
  return readFileSync(path, 'utf8');
}

async function listen(server: http.Server | https.Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = requireTcpAddress(server.address(), 'test server did not bind');
  return address.port;
}

async function connectMitm(
  proxyPort: number,
  ca: string,
  proxyAuthorization?: string,
): Promise<tls.TLSSocket> {
  const socket = net.connect(proxyPort, '127.0.0.1');
  await once(socket, 'connect');
  socket.write([
    'CONNECT api.anthropic.com:443 HTTP/1.1',
    'Host: api.anthropic.com:443',
    ...(proxyAuthorization ? [`Proxy-Authorization: ${proxyAuthorization}`] : []),
    '',
    '',
  ].join('\r\n'));

  let response = Buffer.alloc(0);
  while (!response.includes(Buffer.from('\r\n\r\n'))) {
    // SAFETY: The test fixture defines the asserted runtime shape.
    const [chunk] = await once(socket, 'data') as [Buffer];
    response = Buffer.concat([response, chunk]);
  }
  const boundary = response.indexOf('\r\n\r\n') + 4;
  expect(response.subarray(0, boundary).toString()).toContain('200 Connection Established');
  const remainder = response.subarray(boundary);
  if (remainder.length > 0) socket.unshift(remainder);

  const secure = tls.connect({ socket, servername: 'api.anthropic.com', ca });
  rawMitmSockets.set(secure, socket);
  await once(secure, 'secureConnect');
  return secure;
}

function destroyMitmConnection(socket: tls.TLSSocket): void {
  socket.end();
  rawMitmSockets.get(socket)?.end();
}

async function requestMitm(
  proxyPort: number,
  ca: string,
  path: string,
  body: string | Buffer,
  headers: Record<string, string> = {},
  proxyAuthorization?: string,
): Promise<string> {
  const socket = await connectMitm(proxyPort, ca, proxyAuthorization);
  let response = '';
  socket.on('data', chunk => { response += chunk.toString(); });
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const hasAuthorization = Object.keys(headers).some(name => name.toLowerCase() === 'authorization');
  socket.write([
    `POST ${path} HTTP/1.1`,
    'Host: api.anthropic.com',
    ...(hasAuthorization ? [] : ['Authorization: Bearer subscription-oauth-token']),
    'Content-Type: application/json',
    `Content-Length: ${payload.length}`,
    'Connection: close',
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
    '',
    '',
  ].join('\r\n'));
  socket.write(payload);
  await waitForSocketResponseEnd(socket);
  return response;
}

function keepAliveMessagesRequest(body: string): string {
  return [
    'POST /v1/messages HTTP/1.1',
    'Host: api.anthropic.com',
    'Content-Type: application/json',
    `Content-Length: ${Buffer.byteLength(body)}`,
    'Connection: keep-alive',
    '',
    '',
  ].join('\r\n') + body;
}

async function waitForResponseBodies(
  socket: tls.TLSSocket,
  read: () => string,
  body: string,
  count: number,
): Promise<void> {
  const markerCount = () => read().split(body).length - 1;
  if (markerCount() >= count) return;
  await new Promise<void>((resolve, reject) => {
    const check = () => {
      if (markerCount() >= count) finish();
    };
    const finish = (error?: Error) => {
      clearInterval(poll);
      clearTimeout(timer);
      socket.off('data', check);
      if (error) reject(error); else resolve();
    };
    const poll = setInterval(check, 10);
    const timer = setTimeout(() => finish(new Error('timed out waiting for passthrough response')), 5_000);
    socket.on('data', check);
    check();
  });
}

/**
 * Bun's TLS compatibility layer emits `end` when the HTTP peer half-closes but
 * does not always follow it with Node's `close` until the local side closes.
 */
async function waitForSocketResponseEnd(socket: tls.TLSSocket): Promise<void> {
  if (socket.destroyed) return;
  await new Promise<void>((resolve, reject) => {
    let received = Buffer.alloc(0);
    const timer = setTimeout(() => {
      cleanup();
      socket.destroy();
      reject(new Error(
        `MITM response did not complete (${received.length} bytes): `
        + received.subarray(0, 256).toString('latin1'),
      ));
    }, 5_000);
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('end', onEnd);
      socket.off('close', onClose);
      socket.off('error', onError);
    };
    const finish = () => {
      cleanup();
      socket.destroy();
      resolve();
    };
    const onEnd = () => finish();
    const onClose = () => finish();
    const onData = (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      const headerEnd = received.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const headers = received.subarray(0, headerEnd).toString('latin1');
      const body = received.subarray(headerEnd + 4);
      const contentLength = headers.match(/\r\ncontent-length:\s*(\d+)/i);
      if (contentLength && body.length >= Number(contentLength[1])) {
        finish();
        return;
      }
      if (/\r\ntransfer-encoding:\s*chunked/i.test(headers)
        && body.includes(Buffer.from('\r\n0\r\n\r\n'))) {
        finish();
      }
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    socket.on('data', onData);
    socket.once('end', onEnd);
    socket.once('close', onClose);
    socket.once('error', onError);
  });
}

function activeProxySockets(proxyPort: number): net.Socket[] {
  // SAFETY: The test fixture defines the asserted runtime shape.
  const { _getActiveHandles: getActiveHandles } = process as typeof process & {
    _getActiveHandles(): unknown[];
  };
  return getActiveHandles.call(process).filter((handle): handle is net.Socket =>
    handle instanceof net.Socket
    && handle.localPort === proxyPort
    && !handle.destroyed);
}

function adapterRequestWithResponseEvents(
  emitEvents: (response: http.IncomingMessage) => void,
): typeof http.request {
  // SAFETY: The test fixture defines the asserted runtime shape.
  return ((
    _options: http.RequestOptions,
    onResponse: (response: http.IncomingMessage) => void,
  ) => {
    // SAFETY: The test fixture defines the asserted runtime shape.
    const request = new EventEmitter() as EventEmitter & {
      end(body: Buffer): void;
      destroy(error?: Error): void;
    };
    request.end = () => {
      queueMicrotask(() => {
        // SAFETY: The test fixture defines the asserted runtime shape.
        const response = Object.assign(new PassThrough(), {
          statusCode: 200,
          statusMessage: 'OK',
          headers: { 'content-type': 'text/event-stream' },
          rawHeaders: ['Content-Type', 'text/event-stream'],
          complete: false,
        }) as http.IncomingMessage;
        onResponse(response);
        emitEvents(response);
      });
    };
    request.destroy = () => {};
    return request;
  }) as typeof http.request;
}

function closedAdapterRequest() {
  // SAFETY: The test fixture defines the asserted runtime shape.
  const request = new EventEmitter() as EventEmitter & {
    end(body: Buffer): void;
    destroy(error?: Error): void;
  };
  request.end = () => queueMicrotask(() => request.emit('close'));
  request.destroy = () => {};
  return request;
}

async function adapterResponseFailureEntries(
  logName: string,
  emitEvents: (response: http.IncomingMessage) => void,
): Promise<JsonObject[]> {
  const certificates = ensureHttpProxyCertificates();
  const inferenceLogPath = join(testHome, logName);
  const route = {
    aliasId: 'clodex:test:translated-model',
    realModelId: 'translated-model',
    displayName: 'Translated Model',
    upstreamUrl: '',
    apiKey: 'provider-key',
    modelFormat: 'openai' as const,
    npm: '@ai-sdk/openai-compatible',
    providerId: 'test-provider',
  };
  const proxy = await startHttpProxy({
    routes: [route],
    adapterHandle: {
      port: 1,
      token: 'adapter-local-token',
      close: () => {},
    },
    inferenceLogPath,
    adapterRequest: adapterRequestWithResponseEvents(emitEvents),
  });

  try {
    const body = JSON.stringify({
      model: route.aliasId,
      messages: [{ role: 'user', content: 'test adapter response failure' }],
      stream: true,
    });
    const secure = await connectMitm(proxy.port, certificates.caCert);
    secure.resume();
    secure.write([
      'POST /v1/messages HTTP/1.1',
      'Host: api.anthropic.com',
      'Content-Type: application/json',
      `Content-Length: ${Buffer.byteLength(body)}`,
      'Connection: close',
      '',
      '',
    ].join('\r\n') + body);
    await waitForSocketResponseEnd(secure).catch(() => {});
    await new Promise(resolve => setImmediate(resolve));

    return (await readFlushedLog(inferenceLogPath))
      .trim()
      .split('\n')
      // SAFETY: The test fixture defines the asserted runtime shape.
      .map(line => /* SAFETY: Each trace line is a serialized JSON object. */ JSON.parse(line) as JsonObject);
  } finally {
    await proxy.close();
  }
}

beforeAll(() => {
  process.env['CLODEX_HOME'] = testHome;
});

afterAll(() => {
  if (previousRelayHome === undefined) delete process.env['CLODEX_HOME'];
  else process.env['CLODEX_HOME'] = previousRelayHome;
  rmSync(testHome, { recursive: true, force: true });
});

it('preserves an existing custom CA in the child trust bundle', () => {
    const certificates = ensureHttpProxyCertificates();
    const extraPath = join(testHome, 'corporate-ca.pem');
    writeFileSync(extraPath, '-----BEGIN CERTIFICATE-----\ncorporate-test\n-----END CERTIFICATE-----\n');
    const combinedPath = ensureHttpProxyCaBundle(certificates.caCertPath, extraPath);
    const combined = readFileSync(combinedPath, 'utf8');
    expect(combinedPath).not.toBe(certificates.caCertPath);
    expect(combined).toContain(certificates.caCert.trim());
    expect(combined).toContain('corporate-test');
  });

  it('reports an inherited CA path that cannot be loaded', () => {
    const certificates = ensureHttpProxyCertificates();
    const missingPath = join(testHome, 'missing-corporate-ca.pem');
    const warnings: string[] = [];

    expect(ensureHttpProxyCaBundle(certificates.caCertPath, missingPath, message => warnings.push(message)))
      .toBe(certificates.caCertPath);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`NODE_EXTRA_CA_CERTS=${missingPath}`);
    expect(warnings[0]).toContain('not part of the proxy CA bundle');
    expect(warnings[0]).toContain(certificates.caCertPath);
  });

  it('reports an inherited empty CA without claiming built-in roots were removed', () => {
    const certificates = ensureHttpProxyCertificates();
    const emptyPath = join(testHome, 'empty-corporate-ca.pem');
    writeFileSync(emptyPath, ' \n');
    const warnings: string[] = [];

    expect(ensureHttpProxyCaBundle(certificates.caCertPath, emptyPath, message => warnings.push(message)))
      .toBe(certificates.caCertPath);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('is empty');
    expect(warnings[0]).toContain("node's built-in roots are unaffected");
  });

  it('intercepts only api.anthropic.com on port 443', () => {
    expect(shouldInterceptConnect('api.anthropic.com:443')).toBe(true);
    expect(shouldInterceptConnect('API.ANTHROPIC.COM.:443')).toBe(true);
    expect(shouldInterceptConnect('api.anthropic.com:8443')).toBe(false);
    expect(shouldInterceptConnect('statsig.anthropic.com:443')).toBe(false);
    expect(shouldInterceptConnect('example.com:443')).toBe(false);
  });

  it('guards pre-lock Claude context while preserving compact and agent isolation', async () => {
    const certificates = ensureHttpProxyCertificates();
    let anthropicRequests = 0;
    const origin = https.createServer({
      key: certificates.serverKey,
      cert: certificates.serverCert,
    }, (req, res) => {
      anthropicRequests += 1;
      req.resume();
      req.once('end', () => {
        const body = JSON.stringify({
          id: 'msg_test',
          type: 'message',
          role: 'assistant',
          model: 'claude-fable-5',
          content: [{
            type: 'text',
            text: '<summary>Preserve the current task, completed work, decisions, test evidence, risks, and exact next action for continuation.</summary>',
          }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        });
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'Connection': 'close',
        });
        res.end(body);
      });
    });
    const originPort = await listen(origin);
    const proxy = await startHttpProxy({
      routes: [],
      anthropicOrigin: `https://127.0.0.1:${originPort}`,
      anthropicRejectUnauthorized: false,
      compactionModeForLaunchTicket: ticket => (
        ticket === 'locked-ticket' ? 'openai-locked' : undefined
      ),
    });
    const authorization = `Basic ${Buffer.from('clodex:locked-ticket').toString('base64')}`;
    const request = (messages: object[], agentId?: string) => requestMitm(
      proxy.port,
      certificates.caCert,
      '/v1/messages',
      JSON.stringify({ model: 'claude-fable-5', messages, max_tokens: 1024 }),
      agentId ? { 'x-claude-code-agent-id': agentId } : {},
      authorization,
    );

    try {
      const longHistory = { role: 'user', content: 'x'.repeat(3_700_000) };
      const guarded = await request([longHistory]);
      expect(guarded).toContain('400 Bad Request');
      expect(guarded).toContain('Run /compact with this Claude model');
      expect(anthropicRequests).toBe(0);

      const compact = await request([
        longHistory,
        {
          role: 'user',
          content: 'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n'
            + 'Summarize the conversation.\n'
            + 'REMINDER: Do NOT call any tools. Respond with plain text only',
        },
      ]);
      expect(compact).toContain('400 Bad Request');
      expect(compact).toContain('switch to Sol, Terra, or Luna before running /compact');
      expect(anthropicRequests).toBe(0);

      const lowContext = await request([{ role: 'user', content: 'continue' }]);
      expect(lowContext).toContain('200 OK');

      const lockedMarker = 'This session is being continued from a previous conversation that ran out of context. '
        + 'The summary below covers the earlier portion of the conversation.\n\n'
        + '<summary>Context compacted natively by OpenAI and retained in Clodex checkpoint '
        + `${randomUUID()}. Continue from the attached native context.</summary>`;
      const parent = await request([{ role: 'user', content: lockedMarker }], 'parent-agent');
      expect(parent).toContain('400 Bad Request');
      expect(parent).toContain('can only continue on a compatible OpenAI route');

      const child = await request([{ role: 'user', content: 'independent child' }], 'child-agent');
      expect(child).toContain('200 OK');
      expect(anthropicRequests).toBe(2);
    } finally {
      await proxy.close();
      await new Promise<void>(resolve => origin.close(() => resolve()));
    }
  }, 20_000);

  it('stores Anthropic native compaction privately and restores it on the same route', async () => {
    const certificates = ensureHttpProxyCertificates();
    const sessionId = randomUUID();
    const accountUuid = randomUUID();
    const differentAccountUuid = randomUUID();
    const summary = '<summary>Preserve the active task, completed work, decisions, test evidence, risks, files changed, and exact next action.</summary>';
    const secondSummary = '<summary>Keep the first checkpoint plus the newer user request, response, decisions, and exact next action.</summary>';
    const encrypted = 'private-anthropic-checkpoint';
    const secondEncrypted = 'private-anthropic-checkpoint-2';
    const observed: Array<{ body: JsonObject; beta?: string }> = [];
    let nativeResponses = 0;
    const origin = https.createServer({
      key: certificates.serverKey,
      cert: certificates.serverCert,
    }, (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.once('end', () => {
        // SAFETY: This test server only receives JSON object request bodies.
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as JsonObject;
        observed.push({
          body,
          beta: Array.isArray(req.headers['anthropic-beta'])
            ? req.headers['anthropic-beta'][0]
            : req.headers['anthropic-beta'],
        });
        // SAFETY: The fixture uses an object for context_management when present.
        const context = body.context_management as JsonObject | undefined;
        const native = Array.isArray(context?.edits)
          && context.edits.some(edit => (
            edit instanceof Object && 'type' in edit
              && edit.type === 'compact_20260112'
          ));
        const nativeSummary = nativeResponses === 0 ? summary : secondSummary;
        const nativeEncrypted = nativeResponses === 0 ? encrypted : secondEncrypted;
        if (native) nativeResponses += 1;
        const response = JSON.stringify({
          id: `msg_${observed.length}`,
          type: 'message',
          role: 'assistant',
          model: 'claude-fable-5-1',
          content: native
            ? [{ type: 'compaction', content: nativeSummary, encrypted_content: nativeEncrypted }]
            : [{ type: 'text', text: 'continued with the restored checkpoint' }],
          stop_reason: native ? 'compaction' : 'end_turn',
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            iterations: native
              ? [{ input_tokens: 50_100, output_tokens: 400 }]
              : undefined,
          },
        });
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(response),
          'Connection': 'close',
        });
        res.end(response);
      });
    });
    const originPort = await listen(origin);
    const proxy = await startHttpProxy({
      routes: [],
      anthropicOrigin: `https://127.0.0.1:${originPort}`,
      anthropicRejectUnauthorized: false,
      compactionModeForLaunchTicket: ticket => ticket === 'portable-ticket' ? 'portable' : undefined,
    });
    const authorization = `Basic ${Buffer.from('clodex:portable-ticket').toString('base64')}`;
    const common = {
      model: 'claude-fable-5-1',
      system: 'stable system',
      tools: [{ name: 'Read', input_schema: { type: 'object' } }],
      output_config: { effort: 'high' },
      metadata: { user_id: JSON.stringify({ session_id: sessionId, account_uuid: accountUuid }) },
      max_tokens: 1024,
      context_management: {
        edits: [{ type: 'clear_thinking_20251015', keep: 'all' }],
      },
    };
    const headers = {
      'x-claude-code-session-id': sessionId,
      'anthropic-beta': 'context-management-2025-06-27',
    };

    try {
      const compact = await requestMitm(
        proxy.port,
        certificates.caCert,
        '/v1/messages',
        JSON.stringify({
          ...common,
          messages: [{
            role: 'user',
            content: 'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n'
              + 'Summarize the conversation in a durable <summary> block.\n'
              + 'REMINDER: Do NOT call any tools. Respond with plain text only',
          }],
          tool_choice: { type: 'any' },
        }),
        headers,
        authorization,
      );
      expect(compact).toContain('200 OK');
      expect(compact).toContain(summary);
      expect(compact).not.toContain(encrypted);

      const envelope = 'This session is being continued from a previous conversation that ran out of context. '
        + 'The summary below covers the earlier portion of the conversation.\n\n'
        + summary
        + '\nContinue the conversation from where it left off without asking the user any further questions. '
        + 'Resume directly — do not acknowledge the summary, do not recap what was happening, '
        + 'do not preface with "I\'ll continue" or similar. Pick up the last task as if the break never happened.';

      await requestMitm(
        proxy.port,
        certificates.caCert,
        '/v1/messages',
        JSON.stringify({ ...common, messages: [{ role: 'user', content: envelope }] }),
        { ...headers, Authorization: 'Bearer refreshed-subscription-oauth-token' },
        authorization,
      );
      expect(observed.at(-1)!.body.messages).toEqual([{
        role: 'assistant',
        content: [{ type: 'compaction', content: summary, encrypted_content: encrypted }],
      }]);

      const mismatches = [
        { body: { ...common, model: 'claude-opus-5' } },
        { body: { ...common, output_config: { effort: 'max' } } },
        { body: { ...common, system: 'different system' } },
        { body: { ...common, tools: [{ name: 'Write', input_schema: { type: 'object' } }] } },
        { body: common, headers: { ...headers, 'x-claude-code-agent-id': 'child-agent' } },
        {
          body: {
            ...common,
            metadata: {
              user_id: JSON.stringify({
                session_id: sessionId,
                account_uuid: differentAccountUuid,
              }),
            },
          },
        },
        { body: common, path: '/v1/messages?different-endpoint=1' },
      ];
      for (const mismatch of mismatches) {
        await requestMitm(
          proxy.port,
          certificates.caCert,
          mismatch.path ?? '/v1/messages',
          JSON.stringify({ ...mismatch.body, messages: [{ role: 'user', content: envelope }] }),
          mismatch.headers ?? headers,
          authorization,
        );
        expect(JSON.stringify(observed.at(-1)!.body)).not.toContain(encrypted);
      }

      const continued = await requestMitm(
        proxy.port,
        certificates.caCert,
        '/v1/messages',
        JSON.stringify({
          ...common,
          messages: [{ role: 'user', content: envelope }],
        }),
        headers,
        authorization,
      );
      expect(continued).toContain('200 OK');
      expect(JSON.stringify(observed[0]!.body)).toContain('compact_20260112');
      expect(JSON.stringify(observed[0]!.body)).not.toContain('clear_thinking_20251015');
      expect(JSON.stringify(observed[0]!.body)).not.toContain('"tool_choice"');
      expect(observed[0]!.beta).not.toContain('context-management-2025-06-27');
      expect(observed.at(-1)!.beta).toContain('compact-2026-01-12');
      expect(observed.at(-1)!.body).not.toHaveProperty('context_management');
      expect(observed.at(-1)!.body.messages).toEqual([{
        role: 'assistant',
        content: [{ type: 'compaction', content: summary, encrypted_content: encrypted }],
      }]);

      const secondCompact = await requestMitm(
        proxy.port,
        certificates.caCert,
        '/v1/messages',
        JSON.stringify({
          ...common,
          messages: [
            { role: 'user', content: envelope },
            { role: 'assistant', content: 'new work after the first compact' },
            {
              role: 'user',
              content: 'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n'
                + 'Summarize the conversation in a durable <summary> block.\n'
                + 'REMINDER: Do NOT call any tools. Respond with plain text only',
            },
          ],
        }),
        headers,
        authorization,
      );
      expect(secondCompact).toContain(secondSummary);
      expect(secondCompact).not.toContain(secondEncrypted);
      expect(observed.at(-1)!.body.messages).toEqual([
        {
          role: 'assistant',
          content: [{ type: 'compaction', content: summary, encrypted_content: encrypted }],
        },
        { role: 'assistant', content: 'new work after the first compact' },
        {
          role: 'user',
          content: 'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n'
            + 'Summarize the conversation in a durable <summary> block.\n'
            + 'REMINDER: Do NOT call any tools. Respond with plain text only',
        },
      ]);

      const secondEnvelope = envelope.replace(summary, secondSummary);
      await requestMitm(
        proxy.port,
        certificates.caCert,
        '/v1/messages',
        JSON.stringify({ ...common, messages: [{ role: 'user', content: secondEnvelope }] }),
        headers,
        authorization,
      );
      expect(observed.at(-1)!.body.messages).toEqual([{
        role: 'assistant',
        content: [{ type: 'compaction', content: secondSummary, encrypted_content: secondEncrypted }],
      }]);
    } finally {
      await proxy.close();
      await new Promise<void>(resolve => origin.close(() => resolve()));
    }
  }, 20_000);

  it('pins translated requests to the opaque launch ticket from CONNECT', async () => {
    const certificates = ensureHttpProxyCertificates();
    const observed: Array<string | undefined> = [];
    const proxy = await startHttpProxy({
      routes: [{
        aliasId: 'clodex:openai-oauth:test-model',
        realModelId: 'test-model',
        displayName: 'Test Model',
        upstreamUrl: '',
        apiKey: 'unused',
        modelFormat: 'openai',
        npm: '@ai-sdk/openai-compatible',
        providerId: 'openai-oauth',
        authType: 'oauth',
      }],
      resolveRouteForRequest: async (_route, context) => {
        observed.push(context.launchTicket);
        throw new Error('account route resolved for test');
      },
    });
    try {
      const ticket = 'opaque-ticket';
      const authorization = `Basic ${Buffer.from(`clodex:${ticket}`).toString('base64')}`;
      const socket = await connectMitm(proxy.port, certificates.caCert, authorization);
      let response = '';
      socket.on('data', chunk => { response += chunk.toString(); });
      const body = JSON.stringify({
        model: 'clodex:openai-oauth:test-model',
        messages: [{ role: 'user', content: 'hello' }],
        max_tokens: 16,
      });
      socket.write([
        'POST /v1/messages HTTP/1.1',
        'Host: api.anthropic.com',
        'Content-Type: application/json',
        `Content-Length: ${Buffer.byteLength(body)}`,
        'Connection: close',
        '',
        body,
      ].join('\r\n'));
      const deadline = Date.now() + 2_000;
      while (!response.includes('account route resolved for test') && Date.now() < deadline) {
        await Promise.race([
          once(socket, 'data'),
          new Promise(resolve => setTimeout(resolve, 20)),
        ]);
      }
      socket.destroy();
      expect(response).toContain('401');
      expect(response).toContain('account route resolved for test');
      expect(observed).toEqual([ticket]);
    } finally {
      await proxy.close();
    }
  });

  it('sends Grok requests through Secondwind before provider translation', async () => {
    const certificates = ensureHttpProxyCertificates();
    let adapterBody = '';
    let adapterAgentId: string | undefined;
    const observed: JsonObject[] = [];
    const adapterServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(Buffer.from(chunk)));
      await once(req, 'end');
      adapterBody = Buffer.concat(chunks).toString();
      // SAFETY: The test sends this header as one string value.
      adapterAgentId = req.headers['x-claude-code-agent-id'] as string | undefined;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'close' });
      res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    });
    const adapterPort = await listen(adapterServer);
    const route = {
      aliasId: 'clodex:xai-oauth:grok-4.6',
      realModelId: 'grok-4.6',
      displayName: 'Grok 4.6',
      upstreamUrl: '',
      apiKey: 'unused',
      modelFormat: 'openai' as const,
      npm: '@ai-sdk/openai-compatible',
      providerId: 'xai-oauth',
    };
    const proxy = await startHttpProxy({
      routes: [route],
      adapterHandle: {
        port: adapterPort,
        token: 'adapter-token',
        close: () => {
          adapterServer.closeAllConnections();
          adapterServer.close();
        },
      },
      optimizeTranslatedRequest: async context => {
        observed.push(context);
        return Buffer.from(JSON.stringify({
          ...context.request,
          messages: [{ role: 'user', content: 'optimized' }],
        }));
      },
    });

    try {
      const body = JSON.stringify({
        model: route.aliasId,
        messages: [{ role: 'user', content: 'original' }],
        stream: true,
      });
      const response = await requestMitm(
        proxy.port,
        certificates.caCert,
        '/v1/messages',
        body,
        {
          'X-Claude-Code-Session-Id': '11111111-1111-4111-8111-111111111111',
          'X-Claude-Code-Agent-Id': 'agent-7',
        },
      );

      expect(response).toContain('200 OK');
      expect(JSON.parse(adapterBody)).toMatchObject({
        model: route.aliasId,
        messages: [{ role: 'user', content: 'optimized' }],
      });
      expect(adapterAgentId).toBe('agent-7');
      expect(observed).toHaveLength(1);
      expect(observed[0]).toMatchObject({
        route,
        claudeSessionId: '11111111-1111-4111-8111-111111111111',
        claudeAgentId: 'agent-7',
        endpoint: 'messages',
      });
    } finally {
      await proxy.close();
    }
  });

  it('replaces the adapter before publishing a new outer routing snapshot', async () => {
    const certificates = ensureHttpProxyCertificates();
    const sol = {
      aliasId: 'clodex:test:sol',
      realModelId: 'sol',
      displayName: 'Sol',
      upstreamUrl: '',
      apiKey: 'unused',
      modelFormat: 'openai' as const,
      npm: '@ai-sdk/openai-compatible',
      providerId: 'test',
    };
    const luna = { ...sol, aliasId: 'clodex:test:luna', realModelId: 'luna', displayName: 'Luna' };
    const adapterServer = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end('{"type":"message","content":[]}');
    });
    const adapterPort = await listen(adapterServer);
    let modelIdsDuringAdapterUpdate: string[] = [];
    let proxy!: Awaited<ReturnType<typeof startHttpProxy>>;
    proxy = await startHttpProxy({
      routes: [sol],
      modelAliases: [{ name: 'sol', routeId: sol.aliasId }],
      adapterHandle: {
        port: adapterPort,
        token: 'adapter-token',
        replaceCatalog: () => {
          modelIdsDuringAdapterUpdate = [...proxy.modelIds];
        },
        close: async () => {},
      },
    });

    try {
      proxy.replaceCatalog([luna], luna.aliasId, [
        { name: 'luna', routeId: luna.aliasId },
        { name: 'sol', savedName: 'Sol', unavailableReason: 'target disabled' },
      ]);

      expect(modelIdsDuringAdapterUpdate).toEqual(['sol', sol.aliasId]);
      expect(proxy.modelIds).toEqual(['luna', luna.aliasId]);

      const disabled = await requestMitm(
        proxy.port,
        certificates.caCert,
        '/v1/messages',
        JSON.stringify({ model: 'Sol', messages: [] }),
      );
      expect(disabled).toContain('400 Bad Request');
      expect(disabled).toContain('target disabled');

      const active = await requestMitm(
        proxy.port,
        certificates.caCert,
        '/v1/messages',
        JSON.stringify({ model: 'luna', messages: [] }),
      );
      expect(active).toContain('200 OK');
    } finally {
      await proxy.close();
      adapterServer.closeAllConnections();
      adapterServer.close();
    }
  });

  it('keeps an in-flight request on its resolved route across replacement', async () => {
    const certificates = ensureHttpProxyCertificates();
    const oldRoute = {
      aliasId: 'clodex:test:old',
      realModelId: 'old-model',
      displayName: 'Old',
      upstreamUrl: '',
      apiKey: 'unused',
      modelFormat: 'openai' as const,
      npm: '@ai-sdk/openai-compatible',
      providerId: 'test',
    };
    const newRoute = {
      ...oldRoute,
      aliasId: 'clodex:test:new',
      realModelId: 'new-model',
      displayName: 'New',
    };
    let pauseOld!: () => void;
    const oldPaused = new Promise<void>(resolve => { pauseOld = resolve; });
    let resumeOld!: () => void;
    const oldResume = new Promise<void>(resolve => { resumeOld = resolve; });
    const resolvedModels: string[] = [];
    const proxy = await startHttpProxy({
      routes: [oldRoute],
      modelAliases: [{ name: 'old', routeId: oldRoute.aliasId }],
      optimizeTranslatedRequest: async context => {
        if (context.route === oldRoute) {
          pauseOld();
          await oldResume;
        }
        return context.body;
      },
      resolveRouteForRequest: async route => {
        resolvedModels.push(route.realModelId);
        throw new Error(`resolved ${route.realModelId}`);
      },
    });

    try {
      const oldRequest = requestMitm(
        proxy.port,
        certificates.caCert,
        '/v1/messages',
        JSON.stringify({ model: 'old', messages: [] }),
      );
      await oldPaused;

      proxy.replaceCatalog([newRoute], newRoute.aliasId, [
        { name: 'new', routeId: newRoute.aliasId },
        { name: 'old', unavailableReason: 'route replaced' },
      ]);
      resumeOld();

      expect(await oldRequest).toContain('resolved old-model');
      expect(resolvedModels).toEqual(['old-model']);

      const removed = await requestMitm(
        proxy.port,
        certificates.caCert,
        '/v1/messages',
        JSON.stringify({ model: 'old', messages: [] }),
      );
      expect(removed).toContain('400 Bad Request');
      expect(removed).toContain('route replaced');
      expect(resolvedModels).toEqual(['old-model']);

      const current = await requestMitm(
        proxy.port,
        certificates.caCert,
        '/v1/messages',
        JSON.stringify({ model: 'new', messages: [] }),
      );
      expect(current).toContain('resolved new-model');
      expect(resolvedModels).toEqual(['old-model', 'new-model']);
    } finally {
      resumeOld();
      await proxy.close();
    }
  });

  it('releases both sides of a passthrough CONNECT tunnel when upstream closes', async () => {
    const upstream = net.createServer(socket => socket.end());
    const upstreamPort = await listen(upstream);
    const proxy = await startHttpProxy({ routes: [] });
    const clients: net.Socket[] = [];

    try {
      for (let index = 0; index < 25; index += 1) {
        const client = net.connect({
          host: '127.0.0.1',
          port: proxy.port,
          allowHalfOpen: true,
        });
        clients.push(client);
        await once(client, 'connect');
        client.resume();
        client.write(`CONNECT 127.0.0.1:${upstreamPort} HTTP/1.1\r\nHost: 127.0.0.1:${upstreamPort}\r\n\r\n`);
        await once(client, 'end');
      }
      await new Promise(resolve => setImmediate(resolve));

      expect(activeProxySockets(proxy.port)).toHaveLength(0);
    } finally {
      for (const client of clients) client.destroy();
      await proxy.close();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
    }
  });

  it('forwards first-party request bytes and auth unchanged', async () => {
    const certificates = ensureHttpProxyCertificates();
    const inferenceLogPath = join(testHome, 'anthropic-inference.jsonl');
    const webSocketDiagnosticsLogPath = join(testHome, 'websocket-diagnostics.jsonl');
    const claudeSessionId = '00000000-0000-4000-8000-000000000004';
    const previousRequestPreview = process.env['CLODEX_LOG_REQUEST_PREVIEW'];
    process.env['CLODEX_LOG_REQUEST_PREVIEW'] = '1';
    let receivedBody = Buffer.alloc(0);
    let receivedAuth: string | undefined;
    let receivedPath: string | undefined;
    const origin = https.createServer({
      key: certificates.serverKey,
      cert: certificates.serverCert,
    }, async (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(Buffer.from(chunk)));
      await once(req, 'end');
      receivedBody = Buffer.concat(chunks);
      receivedAuth = req.headers.authorization;
      receivedPath = req.url;
      const sse = [
        'event: message_start',
        'data: {"type":"message_start","message":{"usage":{"input_tokens":321,"output_tokens":1,"cache_creation_input_tokens":12,"cache_read_input_tokens":210}}}',
        '',
        'event: content_block_delta',
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"private response text"}}',
        '',
        'event: message_delta',
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":19,"output_tokens":8,"cache_creation_input_tokens":100,"cache_read_input_tokens":220}}',
        '',
        '',
      ].join('\n');
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Content-Encoding': 'gzip',
      });
      res.end(gzipSync(sse));
    });
    const originPort = await listen(origin);
    const proxy = await startHttpProxy({
      routes: [],
      inferenceLogPath,
      webSocketDiagnosticsLogPath,
      anthropicOrigin: `https://127.0.0.1:${originPort}`,
      anthropicRejectUnauthorized: false,
    });

    try {
      const body = Buffer.from('{\n  "model" : "claude-sonnet-4-6",\n  "messages":[{"role":"user","content":[{"type":"image","source":{"type":"base64","media_type":"image/png","data":"private-image-data"}},{"type":"text","text":"identify this Sonnet request"}]}],\n  "stream":true\n}\n');
      const secure = await connectMitm(proxy.port, certificates.caCert);
      let rawResponse = '';
      secure.on('data', chunk => { rawResponse += chunk.toString(); });
      secure.write([
        'POST /v1/messages?beta=true HTTP/1.1',
        'Host: api.anthropic.com',
        'Authorization: Bearer subscription-oauth-token',
        `x-claude-code-session-id: ${claudeSessionId}`,
        'Content-Type: application/json',
        `Content-Length: ${body.length}`,
        'Connection: close',
        '',
        '',
      ].join('\r\n') + body.toString());
      await waitForSocketResponseEnd(secure);

      expect(rawResponse).toContain('200 OK');
      expect(receivedPath).toBe('/v1/messages?beta=true');
      expect(receivedAuth).toBe('Bearer subscription-oauth-token');
      expect(receivedBody.equals(body)).toBe(true);
      // Usage decoding and downstream completion are logged by independent
      // asynchronous paths. Wait for every asserted lifecycle event instead of
      // assuming that response_completed is always recorded last.
      const logDeadline = Date.now() + 5000;
      let inferenceLog = await readFlushedLog(inferenceLogPath);
      let entries = inferenceLog.trim().split('\n').map(line => JSON.parse(line));
      while (
        (!entries.some(entry => entry.event === 'response_completed') ||
          !entries.some(entry => entry.event === 'response_usage' && entry.usageStage === 'message_start') ||
          !entries.some(entry => entry.event === 'response_usage' && entry.usageStage === 'message_delta')) &&
        Date.now() < logDeadline
      ) {
        await new Promise(resolve => setTimeout(resolve, 20));
        inferenceLog = await readFlushedLog(inferenceLogPath);
        entries = inferenceLog.trim().split('\n').map(line => JSON.parse(line));
      }
      expect(entries[0]).toMatchObject({
        modelId: 'claude-sonnet-4-6',
        provider: 'anthropic',
        route: 'passthrough',
        claudeSessionId,
        requestPreview: 'user: identify this Sonnet request',
      });
      const responseStarted = entries.find(entry => entry.event === 'response_started');
      const messageStartUsage = entries.find(entry => entry.event === 'response_usage' && entry.usageStage === 'message_start');
      const messageDeltaUsage = entries.find(entry => entry.event === 'response_usage' && entry.usageStage === 'message_delta');
      const responseCompleted = entries.find(entry => entry.event === 'response_completed');
      expect(responseStarted).toMatchObject({
        requestId: entries[0].requestId,
        statusCode: 200,
        route: 'passthrough',
        claudeSessionId,
      });
      expect(messageStartUsage).toMatchObject({
        event: 'response_usage',
        requestId: entries[0].requestId,
        modelId: 'claude-sonnet-4-6',
        provider: 'anthropic',
        route: 'passthrough',
        claudeSessionId,
        usageStage: 'message_start',
        inputTokens: 321,
        outputTokens: 1,
        cacheCreationInputTokens: 12,
        cacheReadInputTokens: 210,
      });
      expect(messageDeltaUsage).toMatchObject({
        event: 'response_usage',
        requestId: entries[0].requestId,
        modelId: 'claude-sonnet-4-6',
        provider: 'anthropic',
        route: 'passthrough',
        claudeSessionId,
        usageStage: 'message_delta',
        inputTokens: 19,
        outputTokens: 8,
        cacheCreationInputTokens: 100,
        cacheReadInputTokens: 220,
      });
      expect(responseCompleted).toMatchObject({
        requestId: entries[0].requestId,
        statusCode: 200,
        route: 'passthrough',
        claudeSessionId,
      });
      expect(inferenceLog).not.toContain('private-image-data');
      expect(inferenceLog).not.toContain('private response text');
      const diagnosticRaw = await readFlushedLog(webSocketDiagnosticsLogPath);
      const diagnostic = JSON.parse(diagnosticRaw.trim());
      expect(diagnostic).toMatchObject({
        event: 'request_diagnostic',
        requestId: entries[0].requestId,
        headers: { authorization: '[REDACTED]' },
        body: {
          parameters: { model: 'claude-sonnet-4-6', stream: true },
          messages: { count: 1 },
        },
      });
      expect(diagnosticRaw).not.toContain('subscription-oauth-token');
      expect(diagnosticRaw).not.toContain('private-image-data');
      expect(diagnosticRaw).not.toContain('identify this Sonnet request');
    } finally {
      if (previousRequestPreview === undefined) delete process.env['CLODEX_LOG_REQUEST_PREVIEW'];
      else process.env['CLODEX_LOG_REQUEST_PREVIEW'] = previousRequestPreview;
      await proxy.close();
      await new Promise<void>(resolve => origin.close(() => resolve()));
    }
  }, 20_000);

  it('rewrites unsupported effort in compressed first-party token counts', async () => {
    const certificates = ensureHttpProxyCertificates();
    let receivedBody = Buffer.alloc(0);
    let receivedEncoding: string | undefined;
    let receivedLength: string | undefined;
    let receivedTransferEncoding: string | undefined;
    let receivedPath: string | undefined;
    const origin = https.createServer({
      key: certificates.serverKey,
      cert: certificates.serverCert,
    }, async (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(Buffer.from(chunk)));
      await once(req, 'end');
      receivedBody = Buffer.concat(chunks);
      receivedEncoding = req.headers['content-encoding'];
      receivedLength = req.headers['content-length'];
      receivedTransferEncoding = req.headers['transfer-encoding'];
      receivedPath = req.url;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
    const originPort = await listen(origin);
    const proxy = await startHttpProxy({
      routes: [],
      effortPolicy: 'down',
      anthropicOrigin: `https://127.0.0.1:${originPort}`,
      anthropicRejectUnauthorized: false,
    });

    try {
      const encodedBody = gzipSync(JSON.stringify({
        model: 'claude-sonnet-4-6',
        output_config: { effort: 'xhigh', format: { type: 'json_schema' } },
        messages: [{ role: 'user', content: 'hello' }],
      }));
      const secure = await connectMitm(proxy.port, certificates.caCert);
      let response = '';
      secure.on('data', chunk => { response += chunk.toString(); });
      secure.write([
        'POST /v1/messages/count_tokens HTTP/1.1',
        'Host: api.anthropic.com',
        'Authorization: Bearer subscription-oauth-token',
        'Content-Type: application/json',
        'Content-Encoding: gzip',
        'Transfer-Encoding: chunked',
        'Connection: close',
        '',
        encodedBody.length.toString(16),
        '',
      ].join('\r\n'));
      secure.write(encodedBody);
      secure.write('\r\n0\r\n\r\n');
      await waitForSocketResponseEnd(secure);

      expect(response).toContain('200 OK');
      expect(response.toLowerCase()).toContain('x-clodex-effort-resolution:');
      expect(receivedEncoding).toBeUndefined();
      expect(receivedTransferEncoding).toBeUndefined();
      expect(receivedLength).toBe(String(receivedBody.length));
      expect(receivedPath).toBe('/v1/messages/count_tokens');
      const forwarded = JSON.parse(receivedBody.toString());
      expect(forwarded).toMatchObject({
        thinking: { type: 'adaptive' },
        output_config: {
          effort: 'high',
          format: { type: 'json_schema' },
        },
      });
    } finally {
      await proxy.close();
      await new Promise<void>(resolve => origin.close(() => resolve()));
    }
  });

  it('preserves Claude Code beta headers on unmatched native Anthropic requests', async () => {
    const certificates = ensureHttpProxyCertificates();
    const claudeCodeBeta = [
      'claude-code-20250219',
      'oauth-2025-04-20',
      'interleaved-thinking-2025-05-14',
      'thinking-token-count-2026-05-13',
      'context-management-2025-06-27',
      'prompt-caching-scope-2026-01-05',
      'mid-conversation-system-2026-04-07',
      'advisor-tool-2026-03-01',
      'advanced-tool-use-2025-11-20',
      'effort-2025-11-24',
      'server-side-fallback-2026-07-01',
      'fallback-credit-2026-06-01',
      'thinking-display-updates-2026-08-18',
      'afk-mode-2026-01-31',
      'extended-cache-ttl-2025-04-11',
      'cache-diagnosis-2026-04-07',
    ].join(', ');
    const received: Array<{
      path: string;
      beta: string | undefined;
      body: JsonObject;
    }> = [];
    const origin = https.createServer({
      key: certificates.serverKey,
      cert: certificates.serverCert,
    }, async (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(Buffer.from(chunk)));
      await once(req, 'end');
      received.push({
        path: req.url ?? '',
        beta: Array.isArray(req.headers['anthropic-beta'])
          ? req.headers['anthropic-beta'].join(',')
          : req.headers['anthropic-beta'],
        body: JSON.parse(Buffer.concat(chunks).toString()),
      });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Connection': 'close' });
      res.end('{}');
    });
    const originPort = await listen(origin);
    const proxy = await startHttpProxy({
      routes: [],
      effortPolicy: 'down',
      anthropicOrigin: `https://127.0.0.1:${originPort}`,
      anthropicRejectUnauthorized: false,
    });

    try {
      const messageResponse = await requestMitm(
        proxy.port,
        certificates.caCert,
        '/v1/messages?source=test',
        JSON.stringify({
          model: 'claude-sonnet-4-6',
          speed: 'standard',
          stream: true,
          max_tokens: 32_000,
          thinking: { type: 'adaptive', display: 'updates' },
          output_config: { effort: 'high' },
          context_management: { edits: [{ type: 'clear_tool_uses_20250919' }] },
          fallbacks: [{ model: 'claude-haiku-4-5' }],
          system: [{
            type: 'text',
            text: 'You are Claude Code.',
            cache_control: { type: 'ephemeral', ttl: '1h', scope: 'global' },
          }],
          tools: [{ name: 'Read', input_schema: { type: 'object' } }],
          messages: [{ role: 'user', content: 'hello' }],
        }),
        { 'Anthropic-Beta': claudeCodeBeta },
      );
      const countResponse = await requestMitm(
        proxy.port,
        certificates.caCert,
        '/v1/messages/count_tokens',
        JSON.stringify({
          model: 'claude-sonnet-4-6',
          thinking: { type: 'adaptive', display: 'updates' },
          output_config: { effort: 'high' },
          tools: [{ type: 'tool_search_tool_bm25_20251119' }],
          messages: [{ role: 'user', content: 'count this' }],
        }),
        { 'anthropic-beta': claudeCodeBeta },
      );
      const unknownResponse = await requestMitm(
        proxy.port,
        certificates.caCert,
        '/v1/unknown',
        JSON.stringify({ model: 'claude-sonnet-4-6' }),
        { 'anthropic-beta': claudeCodeBeta },
      );

      expect(messageResponse).toContain('200 OK');
      expect(countResponse).toContain('200 OK');
      expect(unknownResponse).toContain('200 OK');
      expect(received).toHaveLength(3);
      expect(received[0]).toMatchObject({
        path: '/v1/messages?source=test',
        beta: claudeCodeBeta,
        body: {
          thinking: { type: 'adaptive', display: 'updates' },
          output_config: { effort: 'high' },
          context_management: { edits: [{ type: 'clear_tool_uses_20250919' }] },
          fallbacks: [{ model: 'claude-haiku-4-5' }],
          system: [{
            cache_control: { type: 'ephemeral', ttl: '1h', scope: 'global' },
          }],
        },
      });
      expect(received[0]!.body).not.toHaveProperty('speed');
      expect(received[1]).toMatchObject({
        path: '/v1/messages/count_tokens',
        beta: claudeCodeBeta,
        body: {
          thinking: { type: 'adaptive', display: 'updates' },
          output_config: { effort: 'high' },
        },
      });
      expect(received[2]).toMatchObject({ path: '/v1/unknown', beta: claudeCodeBeta });
    } finally {
      await proxy.close();
      await new Promise<void>(resolve => origin.close(() => resolve()));
    }
  }, 20_000);

  it('rejects unsupported first-party token-count effort under exact policy', async () => {
    const certificates = ensureHttpProxyCertificates();
    let upstreamRequests = 0;
    const origin = https.createServer({
      key: certificates.serverKey,
      cert: certificates.serverCert,
    }, (_req, res) => {
      upstreamRequests += 1;
      res.end('{}');
    });
    const originPort = await listen(origin);
    const proxy = await startHttpProxy({
      routes: [],
      effortPolicy: 'exact',
      anthropicOrigin: `https://127.0.0.1:${originPort}`,
      anthropicRejectUnauthorized: false,
    });

    try {
      const response = await requestMitm(
        proxy.port,
        certificates.caCert,
        '/v1/messages/count_tokens',
        JSON.stringify({
          model: 'claude-sonnet-4-6',
          output_config: { effort: 'xhigh' },
          messages: [{ role: 'user', content: 'count this' }],
        }),
      );
      expect(response).toContain('400 Bad Request');
      expect(upstreamRequests).toBe(0);
    } finally {
      await proxy.close();
      await new Promise<void>(resolve => origin.close(() => resolve()));
    }
  });

  it('preserves compressed first-party request bytes, encoding, and auth', async () => {
    const certificates = ensureHttpProxyCertificates();
    let receivedBody = Buffer.alloc(0);
    let receivedEncoding: string | undefined;
    let receivedAuth: string | undefined;
    const origin = https.createServer({
      key: certificates.serverKey,
      cert: certificates.serverCert,
    }, async (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(Buffer.from(chunk)));
      await once(req, 'end');
      receivedBody = Buffer.concat(chunks);
      receivedEncoding = req.headers['content-encoding'];
      receivedAuth = req.headers.authorization;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Connection': 'close' });
      res.end('{}');
    });
    const originPort = await listen(origin);
    const proxy = await startHttpProxy({
      routes: [],
      anthropicOrigin: `https://127.0.0.1:${originPort}`,
      anthropicRejectUnauthorized: false,
    });

    try {
      const compressedBody = gzipSync(Buffer.from(JSON.stringify({
        model: 'claude-synthetic-1',
        messages: [{ role: 'user', content: 'test request' }],
      })));
      const response = await requestMitm(
        proxy.port,
        certificates.caCert,
        '/v1/messages',
        compressedBody,
        { 'Content-Encoding': 'gzip' },
      );

      expect(response).toContain('200 OK');
      expect(receivedBody.equals(compressedBody)).toBe(true);
      expect(receivedEncoding).toBe('gzip');
      expect(receivedAuth).toBe('Bearer subscription-oauth-token');
    } finally {
      await proxy.close();
      await new Promise<void>(resolve => origin.close(() => resolve()));
    }
  });

  it('streams raw passthrough through the configured CONNECT proxy', async () => {
    const certificates = ensureHttpProxyCertificates();
    let receivedBody = '';
    const origin = https.createServer({
      key: certificates.serverKey,
      cert: certificates.serverCert,
    }, async (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(Buffer.from(chunk)));
      await once(req, 'end');
      receivedBody = Buffer.concat(chunks).toString();
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Connection': 'close' });
      res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    });
    const originPort = await listen(origin);
    let connectLine: string | undefined;
    const tunnelSockets = new Set<net.Socket>();
    const corporateProxy = net.createServer(client => {
      tunnelSockets.add(client);
      client.once('close', () => tunnelSockets.delete(client));
      let buffered = Buffer.alloc(0);
      const onData = (chunk: Buffer) => {
        buffered = Buffer.concat([buffered, chunk]);
        const boundary = buffered.indexOf('\r\n\r\n');
        if (boundary < 0) return;
        client.off('data', onData);
        connectLine = buffered.subarray(0, boundary).toString('ascii').split('\r\n')[0];
        const target = net.connect(originPort, '127.0.0.1');
        tunnelSockets.add(target);
        target.once('close', () => tunnelSockets.delete(target));
        target.once('connect', () => {
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          const remainder = buffered.subarray(boundary + 4);
          if (remainder.length) target.write(remainder);
          client.pipe(target);
          target.pipe(client);
        });
      };
      client.on('data', onData);
    });
    const corporateProxyPort = await listen(corporateProxy);
    const restore = replaceOutboundProxyEnv(`http://127.0.0.1:${corporateProxyPort}`);
    let proxy: Awaited<ReturnType<typeof startHttpProxy>> | undefined;
    try {
      proxy = await startHttpProxy({
        routes: [],
        anthropicOrigin: `https://127.0.0.1:${originPort}`,
        anthropicRejectUnauthorized: false,
      });
      const body = '{"model":"claude-test","stream":true}';
      const response = await requestMitm(proxy.port, certificates.caCert, '/v1/messages', body);
      expect(response).toContain('event: message_stop');
      expect(connectLine).toBe(`CONNECT 127.0.0.1:${originPort} HTTP/1.1`);
      expect(receivedBody).toBe(body);
    } finally {
      restore();
      await proxy?.close();
      for (const socket of tunnelSockets) socket.destroy();
      await new Promise<void>(resolve => corporateProxy.close(() => resolve()));
      await new Promise<void>(resolve => origin.close(() => resolve()));
    }
  });

  it('replays once when a reused Anthropic socket resets before response headers', async () => {
    const certificates = ensureHttpProxyCertificates();
    const inferenceLogPath = join(testHome, 'passthrough-retry.jsonl');
    const originBody = JSON.stringify({ type: 'message', content: [] });
    let originRequests = 0;
    const requestsPerSocket = new WeakMap<net.Socket, number>();
    const origin = https.createServer({
      key: certificates.serverKey,
      cert: certificates.serverCert,
    }, (req, res) => {
      req.resume();
      const seen = (requestsPerSocket.get(req.socket) ?? 0) + 1;
      requestsPerSocket.set(req.socket, seen);
      originRequests += 1;
      if (seen === 2) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(originBody)),
      });
      res.end(originBody);
    });
    const originPort = await listen(origin);
    const previousRetries = process.env['CLODEX_UPSTREAM_MAX_RETRIES'];
    delete process.env['CLODEX_UPSTREAM_MAX_RETRIES'];
    const proxy = await startHttpProxy({
      routes: [],
      inferenceLogPath,
      anthropicOrigin: `https://127.0.0.1:${originPort}`,
      anthropicRejectUnauthorized: false,
    });

    try {
      const secure = await connectMitm(proxy.port, certificates.caCert);
      let response = '';
      secure.on('data', chunk => { response += chunk.toString(); });
      const firstBody = JSON.stringify({ model: 'claude-test', messages: [{ role: 'user', content: 'first' }] });
      const secondBody = JSON.stringify({ model: 'claude-test', messages: [{ role: 'user', content: 'second' }] });
      secure.write(keepAliveMessagesRequest(firstBody));
      await waitForResponseBodies(secure, () => response, originBody, 1);
      secure.write(keepAliveMessagesRequest(secondBody));
      await waitForResponseBodies(secure, () => response, originBody, 2);
      secure.destroy();

      expect(originRequests).toBe(3);
      const entries = (await readFlushedLog(inferenceLogPath)).trim()
        .split('\n').map(line => JSON.parse(line));
      expect(entries).toContainEqual(expect.objectContaining({
        event: 'response_retried',
        route: 'passthrough',
        errorType: 'ECONNRESET',
        attempt: 1,
        reusedSocket: true,
      }));
    } finally {
      if (previousRetries === undefined) delete process.env['CLODEX_UPSTREAM_MAX_RETRIES'];
      else process.env['CLODEX_UPSTREAM_MAX_RETRIES'] = previousRetries;
      await proxy.close();
      await new Promise<void>(resolve => origin.close(() => resolve()));
    }
  }, 20_000);

  it('does not replay a reused Anthropic socket when this Claude launch disables retries', async () => {
    const certificates = ensureHttpProxyCertificates();
    const originBody = JSON.stringify({ type: 'message', content: [] });
    const receivedRetryHeaders: Array<string | string[] | undefined> = [];
    let originRequests = 0;
    const requestsPerSocket = new WeakMap<net.Socket, number>();
    const origin = https.createServer({
      key: certificates.serverKey,
      cert: certificates.serverCert,
    }, (req, res) => {
      req.resume();
      receivedRetryHeaders.push(req.headers[UPSTREAM_MAX_RETRIES_HEADER]);
      const seen = (requestsPerSocket.get(req.socket) ?? 0) + 1;
      requestsPerSocket.set(req.socket, seen);
      originRequests += 1;
      if (seen === 2) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(originBody)),
      });
      res.end(originBody);
    });
    const originPort = await listen(origin);
    const previousRetries = process.env['CLODEX_UPSTREAM_MAX_RETRIES'];
    process.env['CLODEX_UPSTREAM_MAX_RETRIES'] = '1';
    const proxy = await startHttpProxy({
      routes: [],
      anthropicOrigin: `https://127.0.0.1:${originPort}`,
      anthropicRejectUnauthorized: false,
    });

    try {
      const secure = await connectMitm(proxy.port, certificates.caCert);
      let response = '';
      secure.on('data', chunk => { response += chunk.toString(); });
      const firstBody = JSON.stringify({ model: 'claude-test', messages: [{ role: 'user', content: 'first' }] });
      const secondBody = JSON.stringify({ model: 'claude-test', messages: [{ role: 'user', content: 'second' }] });
      secure.write(keepAliveMessagesRequest(firstBody));
      await waitForResponseBodies(secure, () => response, originBody, 1);
      secure.write([
        'POST /v1/messages HTTP/1.1',
        'Host: api.anthropic.com',
        'Content-Type: application/json',
        `Content-Length: ${Buffer.byteLength(secondBody)}`,
        `${UPSTREAM_MAX_RETRIES_HEADER}: 0`,
        'Connection: keep-alive',
        '',
        '',
      ].join('\r\n') + secondBody);
      await waitForResponseBodies(secure, () => response, 'Anthropic upstream unreachable', 1);
      secure.destroy();

      expect(response).toContain('502 Bad Gateway');
      expect(originRequests).toBe(2);
      expect(receivedRetryHeaders).toEqual([undefined, undefined]);
    } finally {
      if (previousRetries === undefined) delete process.env['CLODEX_UPSTREAM_MAX_RETRIES'];
      else process.env['CLODEX_UPSTREAM_MAX_RETRIES'] = previousRetries;
      await proxy.close();
      await new Promise<void>(resolve => origin.close(() => resolve()));
    }
  }, 20_000);

  it('does not replay a reused Anthropic socket after response headers', async () => {
    const certificates = ensureHttpProxyCertificates();
    const inferenceLogPath = join(testHome, 'passthrough-no-retry-after-headers.jsonl');
    const originBody = JSON.stringify({ type: 'message', content: [] });
    const partial = 'event: message_start\n\n';
    let originRequests = 0;
    const requestsPerSocket = new WeakMap<net.Socket, number>();
    const origin = https.createServer({
      key: certificates.serverKey,
      cert: certificates.serverCert,
    }, (req, res) => {
      req.resume();
      const seen = (requestsPerSocket.get(req.socket) ?? 0) + 1;
      requestsPerSocket.set(req.socket, seen);
      originRequests += 1;
      if (seen === 2) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(partial);
        setImmediate(() => req.socket.destroy());
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(originBody)),
      });
      res.end(originBody);
    });
    const originPort = await listen(origin);
    const proxy = await startHttpProxy({
      routes: [],
      inferenceLogPath,
      anthropicOrigin: `https://127.0.0.1:${originPort}`,
      anthropicRejectUnauthorized: false,
    });

    try {
      const secure = await connectMitm(proxy.port, certificates.caCert);
      let response = '';
      secure.on('data', chunk => { response += chunk.toString(); });
      secure.write(keepAliveMessagesRequest(JSON.stringify({
        model: 'claude-test', messages: [{ role: 'user', content: 'first' }],
      })));
      await waitForResponseBodies(secure, () => response, originBody, 1);
      secure.write(keepAliveMessagesRequest(JSON.stringify({
        model: 'claude-test', messages: [{ role: 'user', content: 'second' }],
      })));
      await waitForResponseBodies(secure, () => response, partial, 1);
      await waitForSocketResponseEnd(secure);

      expect(originRequests).toBe(2);
      const entries = (await readFlushedLog(inferenceLogPath)).trim()
        .split('\n').map(line => JSON.parse(line));
      expect(entries.some(entry => entry.event === 'response_retried')).toBe(false);
    } finally {
      await proxy.close();
      await new Promise<void>(resolve => origin.close(() => resolve()));
    }
  }, 20_000);

  it('does not replay an ECONNRESET from a newly opened Anthropic socket', async () => {
    const certificates = ensureHttpProxyCertificates();
    let originRequests = 0;
    const origin = https.createServer({
      key: certificates.serverKey,
      cert: certificates.serverCert,
    }, req => {
      originRequests += 1;
      req.socket.destroy();
    });
    const originPort = await listen(origin);
    const proxy = await startHttpProxy({
      routes: [],
      anthropicOrigin: `https://127.0.0.1:${originPort}`,
      anthropicRejectUnauthorized: false,
    });

    try {
      const response = await requestMitm(
        proxy.port,
        certificates.caCert,
        '/v1/messages',
        JSON.stringify({ model: 'claude-test', messages: [{ role: 'user', content: 'do not duplicate' }] }),
      );
      expect(response).toContain('502 Bad Gateway');
      expect(response).toContain('Anthropic upstream unreachable');
      expect(originRequests).toBe(1);
    } finally {
      await proxy.close();
      await new Promise<void>(resolve => origin.close(() => resolve()));
    }
  }, 20_000);

  it('logs Haiku passthrough status, error body, and system fallback preview', async () => {
    const certificates = ensureHttpProxyCertificates();
    const inferenceLogPath = join(testHome, 'haiku-error-inference.jsonl');
    const previousRequestPreview = process.env['CLODEX_LOG_REQUEST_PREVIEW'];
    process.env['CLODEX_LOG_REQUEST_PREVIEW'] = '1';
    const origin = https.createServer({
      key: certificates.serverKey,
      cert: certificates.serverCert,
    }, async (req, res) => {
      const ended = once(req, 'end');
      req.resume();
      await ended;
      res.writeHead(529, { 'Content-Type': 'application/json', 'Connection': 'close' });
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'overloaded_error', message: 'Haiku overloaded for Bearer sk-secret123456789' },
      }));
    });
    const originPort = await listen(origin);
    const proxy = await startHttpProxy({
      routes: [],
      inferenceLogPath,
      anthropicOrigin: `https://127.0.0.1:${originPort}`,
      anthropicRejectUnauthorized: false,
    });

    try {
      const body = JSON.stringify({
        model: 'claude-haiku-4-5',
        system: [{ type: 'text', text: 'Generate a concise title for this Claude Code session.' }],
        messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_test', content: 'private tool output' }] }],
        stream: true,
      });
      const secure = await connectMitm(proxy.port, certificates.caCert);
      let response = '';
      secure.on('data', chunk => { response += chunk.toString(); });
      secure.write([
        'POST /v1/messages HTTP/1.1',
        'Host: api.anthropic.com',
        'Authorization: Bearer subscription-oauth-token',
        'Content-Type: application/json',
        `Content-Length: ${Buffer.byteLength(body)}`,
        'Connection: close',
        '',
        '',
      ].join('\r\n') + body);
      await waitForSocketResponseEnd(secure);

      expect(response).toContain('529');
      const entries = (await readFlushedLog(inferenceLogPath)).trim().split('\n').map(line => JSON.parse(line));
      expect(entries[0]).toMatchObject({
        modelId: 'claude-haiku-4-5',
        provider: 'anthropic',
        route: 'passthrough',
        requestPreview: 'user: [tool_result] | system: Generate a concise title for this Claude Code session.',
      });
      const upstreamError = entries.find(entry => entry.event === 'upstream_error');
      expect(upstreamError).toMatchObject({
        event: 'upstream_error',
        modelId: 'claude-haiku-4-5',
        provider: 'anthropic',
        route: 'passthrough',
        statusCode: 529,
      });
      expect(upstreamError.errorContent).toContain('Haiku overloaded');
      expect(upstreamError.errorContent).toContain('[REDACTED]');
      expect(entries).toContainEqual(expect.objectContaining({
        event: 'response_completed',
        requestId: entries[0].requestId,
        statusCode: 529,
      }));
      expect(await readFlushedLog(inferenceLogPath)).not.toContain('private tool output');
    } finally {
      if (previousRequestPreview === undefined) delete process.env['CLODEX_LOG_REQUEST_PREVIEW'];
      else process.env['CLODEX_LOG_REQUEST_PREVIEW'] = previousRequestPreview;
      await proxy.close();
      await new Promise<void>(resolve => origin.close(() => resolve()));
    }
  }, 20_000);

  it('logs a partial upstream error body when the origin resets before end', async () => {
    const certificates = ensureHttpProxyCertificates();
    const inferenceLogPath = join(testHome, 'partial-error-inference.jsonl');
    const previousRequestPreview = process.env['CLODEX_LOG_REQUEST_PREVIEW'];
    process.env['CLODEX_LOG_REQUEST_PREVIEW'] = '1';
    const origin = https.createServer({
      key: certificates.serverKey,
      cert: certificates.serverCert,
    }, async (req, res) => {
      const ended = once(req, 'end');
      req.resume();
      await ended;
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.flushHeaders();
      await new Promise<void>((resolve, reject) => {
        res.write('{"error":{"message":"partial outage', error => {
          if (error) reject(error);
          else resolve();
        });
      });
      await new Promise<void>(resolve => setTimeout(resolve, 100));
      res.destroy(new Error('origin reset'));
    });
    const originPort = await listen(origin);
    const proxy = await startHttpProxy({
      routes: [],
      inferenceLogPath,
      anthropicOrigin: `https://127.0.0.1:${originPort}`,
      anthropicRejectUnauthorized: false,
    });

    try {
      const body = JSON.stringify({
        model: 'claude-haiku-4-5',
        messages: [{ role: 'user', content: 'test partial error logging' }],
        stream: true,
      });
      const secure = await connectMitm(proxy.port, certificates.caCert);
      secure.resume();
      secure.write([
        'POST /v1/messages HTTP/1.1',
        'Host: api.anthropic.com',
        'Content-Type: application/json',
        `Content-Length: ${Buffer.byteLength(body)}`,
        'Connection: close',
        '',
        '',
      ].join('\r\n') + body);
      await waitForSocketResponseEnd(secure).catch(() => {});

      const entries = (await readFlushedLog(inferenceLogPath)).trim().split('\n').map(line => JSON.parse(line));
      const upstreamError = entries.find(entry => entry.event === 'upstream_error');
      expect(upstreamError).toMatchObject({
        event: 'upstream_error',
        modelId: 'claude-haiku-4-5',
        statusCode: 503,
      });
      expect(upstreamError.errorContent).toContain('partial outage');
      expect(upstreamError.errorContent).toContain('stream error');
      expect(entries).toContainEqual(expect.objectContaining({
        event: 'response_failed',
        requestId: entries[0].requestId,
        statusCode: 503,
        terminationSource: 'upstream_failure',
      }));
    } finally {
      if (previousRequestPreview === undefined) delete process.env['CLODEX_LOG_REQUEST_PREVIEW'];
      else process.env['CLODEX_LOG_REQUEST_PREVIEW'] = previousRequestPreview;
      await proxy.close();
      await new Promise<void>(resolve => origin.close(() => resolve()));
    }
  }, 20_000);

  it('logs an Anthropic connection failure as an upstream response failure', async () => {
    const certificates = ensureHttpProxyCertificates();
    const inferenceLogPath = join(testHome, 'connection-refused-inference.jsonl');
    const unavailableOrigin = https.createServer({
      key: certificates.serverKey,
      cert: certificates.serverCert,
    });
    const unavailablePort = await listen(unavailableOrigin);
    await new Promise<void>(resolve => unavailableOrigin.close(() => resolve()));
    const proxy = await startHttpProxy({
      routes: [],
      inferenceLogPath,
      anthropicOrigin: `https://127.0.0.1:${unavailablePort}`,
      anthropicRejectUnauthorized: false,
    });

    try {
      const body = JSON.stringify({
        model: 'claude-opus-4-8',
        messages: [{ role: 'user', content: 'test refused origin' }],
        stream: true,
      });
      const secure = await connectMitm(proxy.port, certificates.caCert);
      let response = '';
      secure.on('data', chunk => { response += chunk.toString(); });
      secure.write([
        'POST /v1/messages HTTP/1.1',
        'Host: api.anthropic.com',
        'Content-Type: application/json',
        `Content-Length: ${Buffer.byteLength(body)}`,
        'Connection: close',
        '',
        '',
      ].join('\r\n') + body);
      await waitForSocketResponseEnd(secure);

      expect(response).toContain('502');
      const entries = (await readFlushedLog(inferenceLogPath)).trim().split('\n').map(line => JSON.parse(line));
      const requestEntry = entries.find(entry => !entry.event);
      expect(entries).toContainEqual(expect.objectContaining({
        event: 'response_failed',
        requestId: requestEntry.requestId,
        route: 'passthrough',
        statusCode: 502,
        phase: 'waiting_for_headers',
        errorType: expect.stringMatching(/^ECONN(?:REFUSED|RESET)$/),
        terminationSource: 'upstream_failure',
      }));
      expect(entries).toContainEqual(expect.objectContaining({
        event: 'upstream_error',
        requestId: requestEntry.requestId,
        statusCode: 502,
      }));
    } finally {
      await proxy.close();
    }
  }, 20_000);

  it('routes exact relay models and short aliases while stripping Anthropic auth from the adapter hop', async () => {
    const certificates = ensureHttpProxyCertificates();
    const inferenceLogPath = join(testHome, 'relay-inference.jsonl');
    let adapterAuth: string | undefined;
    let adapterApiKey: string | undefined;
    let adapterClaudeSessionId: string | undefined;
    let adapterBody = '';
    let anthropicRequests = 0;
    let fallbackAuth: string | undefined;

    const origin = https.createServer({
      key: certificates.serverKey,
      cert: certificates.serverCert,
    }, async (req, res) => {
      anthropicRequests += 1;
      fallbackAuth = req.headers.authorization;
      const ended = once(req, 'end');
      req.resume();
      await ended;
      res.setHeader('Connection', 'close');
      res.end('{"unexpected":true}');
    });
    const originPort = await listen(origin);

    const adapterServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(Buffer.from(chunk)));
      await once(req, 'end');
      adapterAuth = req.headers.authorization;
      // SAFETY: The test fixture defines the asserted runtime shape.
      adapterApiKey = req.headers['x-api-key'] as string | undefined;
      // SAFETY: The test fixture defines the asserted runtime shape.
      adapterClaudeSessionId = req.headers['x-claude-code-session-id'] as string | undefined;
      adapterBody = Buffer.concat(chunks).toString();
      await new Promise(resolve => setTimeout(resolve, 35));
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Connection': 'close' });
      res.end([
        'event: message_start',
        'data: {"type":"message_start","message":{"usage":{"input_tokens":0,"output_tokens":0}}}',
        '',
        'event: message_stop',
        'data: {"type":"message_stop"}',
        '',
        '',
      ].join('\n'));
    });
    const adapterPort = await listen(adapterServer);
    const proxy = await startHttpProxy({
      routes: [{
        aliasId: 'clodex:groq:llama-3.3-70b',
        realModelId: 'llama-3.3-70b-versatile',
        displayName: 'Llama 3.3 70B (Groq)',
        upstreamUrl: '',
        apiKey: 'provider-key',
        modelFormat: 'openai',
        npm: '@ai-sdk/groq',
        providerId: 'groq',
      }],
      modelAliases: [{
        name: 'llama',
        routeId: 'clodex:groq:llama-3.3-70b',
        displayName: 'Llama 3.3 70B (Groq)',
        sourceNames: ['LLaMa', 'LLAMA'],
      }],
      reservedModelIds: ['missing-route', 'orbit', 'Orbit', 'ORBIT'],
      adapterHandle: {
        port: adapterPort,
        token: 'adapter-local-token',
        close: () => {
          adapterServer.closeAllConnections();
          adapterServer.close();
        },
      },
      anthropicOrigin: `https://127.0.0.1:${originPort}`,
      anthropicRejectUnauthorized: false,
      inferenceLogPath,
      responseProgressIntervalMs: 10,
    });

    try {
      const body = JSON.stringify({
        model: 'clodex:groq:llama-3.3-70b',
        output_config: { effort: 'medium' },
        messages: [],
        stream: true,
      });
      const secure = await connectMitm(proxy.port, certificates.caCert);
      let providerResponse = '';
      secure.on('data', chunk => { providerResponse += chunk.toString(); });
      secure.write([
        'POST /v1/messages HTTP/1.1',
        'Host: api.anthropic.com',
        'Authorization: Bearer subscription-oauth-token',
        'X-Claude-Code-Session-Id: 11111111-1111-4111-8111-111111111111',
        'Content-Type: application/json',
        `Content-Length: ${Buffer.byteLength(body)}`,
        'Connection: close',
        '',
        '',
      ].join('\r\n') + body);
      await waitForSocketResponseEnd(secure);

      expect(providerResponse).toContain('200 OK');
      expect(anthropicRequests).toBe(0);
      expect(adapterAuth).toBeUndefined();
      expect(adapterApiKey).toBe('adapter-local-token');
      expect(adapterClaudeSessionId).toBe('11111111-1111-4111-8111-111111111111');
      expect(adapterBody).toBe(body);
      const relayEntries = (await readFlushedLog(inferenceLogPath)).trim().split('\n').map(line => JSON.parse(line));
      const requestEntry = relayEntries.find(entry => !entry.event);
      expect(requestEntry).toMatchObject({
        modelId: 'clodex:groq:llama-3.3-70b',
        effort: 'medium',
        provider: 'groq',
        route: 'translated',
        stream: true,
      });
      expect(requestEntry.requestId).toEqual(expect.any(String));
      expect(relayEntries).toContainEqual(expect.objectContaining({
        event: 'response_progress',
        requestId: requestEntry.requestId,
        phase: 'waiting_for_headers',
        bytes: 0,
        chunks: 0,
      }));
      expect(relayEntries).toContainEqual(expect.objectContaining({
        event: 'response_started',
        requestId: requestEntry.requestId,
        statusCode: 200,
      }));
      expect(relayEntries).toContainEqual(expect.objectContaining({
        event: 'response_usage',
        requestId: requestEntry.requestId,
        modelId: 'clodex:groq:llama-3.3-70b',
        provider: 'groq',
        route: 'translated',
        usageStage: 'message_start',
        inputTokens: 0,
        outputTokens: 0,
      }));
      expect(relayEntries).toContainEqual(expect.objectContaining({
        event: 'response_completed',
        requestId: requestEntry.requestId,
        statusCode: 200,
      }));

      const aliasBody = JSON.stringify({ model: 'LLaMa', messages: [], stream: true });
      const aliasSocket = await connectMitm(proxy.port, certificates.caCert);
      aliasSocket.resume();
      aliasSocket.write([
        'POST /v1/messages HTTP/1.1',
        'Host: api.anthropic.com',
        'Authorization: Bearer subscription-oauth-token',
        'Content-Type: application/json',
        `Content-Length: ${Buffer.byteLength(aliasBody)}`,
        'Connection: close',
        '',
        '',
      ].join('\r\n') + aliasBody);
      await once(aliasSocket, 'close');

      expect(anthropicRequests).toBe(0);
      // The alias name reaches the adapter unrewritten: the adapter resolves it
      // via its own modelAliases and echoes it back as the response model id.
      expect(JSON.parse(adapterBody)).toMatchObject({
        model: 'LLaMa',
        messages: [],
      });
      const aliasEntries = (await readFlushedLog(inferenceLogPath)).trim().split('\n').map(line => JSON.parse(line));
      expect(aliasEntries.find(entry => !entry.event && entry.modelId === 'LLaMa')).toMatchObject({
        provider: 'groq',
        route: 'translated',
      });

      const normalizedRouteBody = JSON.stringify({
        model: 'CLODEX:groq:llama-3.3-70b[1M]',
        messages: [],
        stream: true,
      });
      const normalizedRouteResponse = await requestMitm(
        proxy.port,
        certificates.caCert,
        '/v1/messages',
        normalizedRouteBody,
      );
      expect(normalizedRouteResponse).toContain('200 OK');
      expect(JSON.parse(adapterBody).model).toBe('CLODEX:groq:llama-3.3-70b[1M]');

      const compressedRouteBody = JSON.stringify({ model: 'LLAMA', messages: [], stream: true });
      const compressedRouteResponse = await requestMitm(
        proxy.port,
        certificates.caCert,
        '/v1/messages',
        gzipSync(Buffer.from(compressedRouteBody)),
        { 'Content-Encoding': 'gzip' },
      );
      expect(compressedRouteResponse).toContain('200 OK');
      expect(JSON.parse(adapterBody).model).toBe('LLAMA');

      const rejectedCases = [
        { model: 'clodex:groq:typo', path: '/v1/messages' },
        { model: 'CLODEX:groq:typo', path: '/v1/messages' },
        { model: 'CLODEX:GROQ:LLAMA-3.3-70b', path: '/v1/messages' },
        { model: 'orbit', path: '/v1/messages' },
        { model: 'missing-route', path: '/v1/messages' },
        { model: 'missing-route[1m]', path: '/v1/messages' },
        { model: 'missing-route[1M]', path: '/v1/messages' },
        { model: 'models/missing-route[1m]', path: '/v1/messages' },
        { model: 'models/clodex:test:unavailable-model[1M]', path: '/v1/messages' },
        { model: 'missing-route', path: '/v1/messages/count_tokens' },
        { model: 'models/clodex:test:unavailable-model[1M]', path: '/v1/messages/count_tokens' },
      ];
      for (const testCase of rejectedCases) {
        const response = await requestMitm(
          proxy.port,
          certificates.caCert,
          testCase.path,
          JSON.stringify({ model: testCase.model, messages: [] }),
        );
        expect(response, `${testCase.path} ${testCase.model}`).toContain('400 Bad Request');
        expect(response).toContain('invalid_request_error');
        expect(response).toContain('clodex models --list');
        expect(response).not.toContain('clodex patch');
      }

      const compressedUnavailableBody = JSON.stringify({ model: 'missing-route', messages: [] });
      const compressedUnavailableResponse = await requestMitm(
        proxy.port,
        certificates.caCert,
        '/v1/messages',
        gzipSync(Buffer.from(compressedUnavailableBody)),
        { 'Content-Encoding': 'gzip' },
      );
      expect(compressedUnavailableResponse).toContain('400 Bad Request');
      expect(compressedUnavailableResponse).toContain('invalid_request_error');
      expect(compressedUnavailableResponse).toContain('clodex models --list');
      expect(compressedUnavailableResponse).not.toContain('clodex patch');

      const unreadableCompressedResponse = await requestMitm(
        proxy.port,
        certificates.caCert,
        '/v1/messages',
        Buffer.from('not-a-gzip-stream'),
        { 'Content-Encoding': 'gzip' },
      );
      expect(unreadableCompressedResponse).toContain('400 Bad Request');
      expect(unreadableCompressedResponse).toContain('Unable to inspect compressed request body');
      expect(anthropicRequests).toBe(0);
      expect(fallbackAuth).toBeUndefined();

      const unavailableAliasEntries = (await readFlushedLog(inferenceLogPath))
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));
      expect(unavailableAliasEntries).toContainEqual(expect.objectContaining({
        event: 'route_unavailable',
        modelId: 'missing-route',
        statusCode: 400,
      }));
      expect(unavailableAliasEntries).not.toContainEqual(expect.objectContaining({
        event: 'upstream_error',
        modelId: 'missing-route',
      }));
      for (const testCase of rejectedCases.filter(item => item.path === '/v1/messages')) {
        expect(unavailableAliasEntries).not.toContainEqual(expect.objectContaining({
          modelId: testCase.model,
          provider: expect.any(String),
          route: expect.any(String),
        }));
      }
    } finally {
      await proxy.close();
      await new Promise<void>(resolve => origin.close(() => resolve()));
    }
  }, 20_000);

  it('routes count_tokens to the adapter without recording it as inference', async () => {
    const certificates = ensureHttpProxyCertificates();
    const inferenceLogPath = join(testHome, 'count-tokens-inference.jsonl');
    let adapterPath: string | undefined;
    let anthropicRequests = 0;

    const origin = https.createServer({
      key: certificates.serverKey,
      cert: certificates.serverCert,
    }, (req, res) => {
      anthropicRequests += 1;
      req.resume();
      res.end('{"unexpected":true}');
    });
    const originPort = await listen(origin);
    const adapterServer = http.createServer(async (req, res) => {
      adapterPath = req.url;
      const ended = once(req, 'end');
      req.resume();
      await ended;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Connection': 'close' });
      res.end('{"input_tokens":42}');
    });
    const adapterPort = await listen(adapterServer);
    const route = {
      aliasId: 'clodex:test:translated-model',
      realModelId: 'translated-model',
      displayName: 'Translated Model',
      upstreamUrl: '',
      apiKey: 'provider-key',
      modelFormat: 'openai' as const,
      npm: '@ai-sdk/openai-compatible',
      providerId: 'test-provider',
    };
    const proxy = await startHttpProxy({
      routes: [route],
      adapterHandle: {
        port: adapterPort,
        token: 'adapter-local-token',
        close: () => {
          adapterServer.closeAllConnections();
          adapterServer.close();
        },
      },
      anthropicOrigin: `https://127.0.0.1:${originPort}`,
      anthropicRejectUnauthorized: false,
      inferenceLogPath,
    });

    try {
      const body = JSON.stringify({
        model: route.aliasId,
        messages: [{ role: 'user', content: 'count this' }],
      });
      const secure = await connectMitm(proxy.port, certificates.caCert);
      let response = '';
      secure.on('data', chunk => { response += chunk.toString(); });
      secure.write([
        'POST /v1/messages/count_tokens?beta=true HTTP/1.1',
        'Host: api.anthropic.com',
        'Content-Type: application/json',
        `Content-Length: ${Buffer.byteLength(body)}`,
        'Connection: close',
        '',
        '',
      ].join('\r\n') + body);
      await waitForSocketResponseEnd(secure);

      expect(response).toContain('200 OK');
      expect(response).toContain('{"input_tokens":42}');
      expect(adapterPath).toBe('/v1/messages/count_tokens?beta=true');
      expect(anthropicRequests).toBe(0);
      expect(existsSync(inferenceLogPath)).toBe(false);
    } finally {
      await proxy.close();
      await new Promise<void>(resolve => origin.close(() => resolve()));
    }
  }, 20_000);

  it('closes the adapter request and logs a terminal client disconnect', async () => {
    const certificates = ensureHttpProxyCertificates();
    const inferenceLogPath = join(testHome, 'client-disconnect-inference.jsonl');
    const claudeSessionId = '00000000-0000-4000-8000-000000000002';
    let adapterReceivedResolve!: () => void;
    const adapterReceived = new Promise<void>(resolve => { adapterReceivedResolve = resolve; });
    let adapterClosedResolve!: () => void;
    const adapterClosed = new Promise<void>(resolve => { adapterClosedResolve = resolve; });
    let disconnectClient!: () => void;
    const adapterServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        await req.arrayBuffer();
        adapterReceivedResolve();
        if (!req.signal.aborted) {
          await new Promise<void>(resolve => {
            req.signal.addEventListener('abort', () => resolve(), { once: true });
          });
        }
        adapterClosedResolve();
        return new Response(null, { status: 499 });
      },
    });
    const adapterPort = adapterServer.port!;
    const route = {
      aliasId: 'clodex:test:translated-model',
      realModelId: 'translated-model',
      displayName: 'Translated Model',
      upstreamUrl: '',
      apiKey: 'provider-key',
      modelFormat: 'openai' as const,
      npm: '@ai-sdk/openai-compatible',
      providerId: 'test-provider',
    };
    const proxy = await startHttpProxy({
      routes: [route],
      adapterHandle: {
        port: adapterPort,
        token: 'adapter-local-token',
        close: () => {
          void adapterServer.stop(true);
        },
      },
      inferenceLogPath,
      onMitmResponse: response => {
        disconnectClient = () => response.destroy();
      },
    });

    try {
      const body = JSON.stringify({
        model: route.aliasId,
        messages: [{ role: 'user', content: 'wait forever' }],
        stream: false,
      });
      const secure = await connectMitm(proxy.port, certificates.caCert);
      secure.on('error', () => {});
      secure.write([
        'POST /v1/messages HTTP/1.1',
        'Host: api.anthropic.com',
        'Content-Type: application/json',
        `x-claude-code-session-id: ${claudeSessionId}`,
        `Content-Length: ${Buffer.byteLength(body)}`,
        '',
        '',
      ].join('\r\n') + body);
      await Promise.race([
        adapterReceived,
        Bun.sleep(2_000).then(() => {
          throw new Error('native adapter did not receive the translated request');
        }),
      ]);
      disconnectClient();
      await Promise.race([
        adapterClosed,
        Bun.sleep(2_000).then(() => {
          throw new Error('native adapter did not observe downstream cancellation');
        }),
      ]);

      const entries = (await readFlushedLog(inferenceLogPath)).trim().split('\n').map(line => JSON.parse(line));
      const requestEntry = entries.find(entry => !entry.event);
      expect(requestEntry.claudeSessionId).toBe(claudeSessionId);
      expect(entries).toContainEqual(expect.objectContaining({
        event: 'response_client_disconnected',
        requestId: requestEntry.requestId,
        claudeSessionId,
        phase: 'waiting_for_headers',
        terminationSource: 'downstream_client',
      }));
      expect(entries.some(entry => entry.event === 'response_completed')).toBe(false);
      expect(entries.some(entry => entry.event === 'response_failed')).toBe(false);
    } finally {
      await proxy.close();
    }
  }, 20_000);

  it('attributes an in-flight response termination to local proxy shutdown', async () => {
    const certificates = ensureHttpProxyCertificates();
    const inferenceLogPath = join(testHome, 'local-shutdown-inference.jsonl');
    let adapterReceivedResolve!: () => void;
    const adapterReceived = new Promise<void>(resolve => {
      adapterReceivedResolve = resolve;
    });
    let adapterClosedResolve!: () => void;
    const adapterClosed = new Promise<void>(resolve => {
      adapterClosedResolve = resolve;
    });
    const adapterServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        await req.arrayBuffer();
        adapterReceivedResolve();
        if (!req.signal.aborted) {
          await new Promise<void>(resolve => {
            req.signal.addEventListener('abort', () => resolve(), { once: true });
          });
        }
        adapterClosedResolve();
        return new Response(null, { status: 499 });
      },
    });
    const adapterPort = adapterServer.port!;
    const route = {
      aliasId: 'clodex:test:translated-model',
      realModelId: 'translated-model',
      displayName: 'Translated Model',
      upstreamUrl: '',
      apiKey: 'provider-key',
      modelFormat: 'openai' as const,
      npm: '@ai-sdk/openai-compatible',
      providerId: 'test-provider',
    };
    const proxy = await startHttpProxy({
      routes: [route],
      adapterHandle: {
        port: adapterPort,
        token: 'adapter-local-token',
        close: () => {
          void adapterServer.stop(true);
        },
      },
      inferenceLogPath,
    });
    let proxyClosed = false;

    try {
      const body = JSON.stringify({
        model: route.aliasId,
        messages: [{ role: 'user', content: 'wait for local shutdown' }],
        stream: false,
      });
      const secure = await connectMitm(proxy.port, certificates.caCert);
      secure.on('error', () => {});
      secure.resume();
      secure.write([
        'POST /v1/messages HTTP/1.1',
        'Host: api.anthropic.com',
        'Content-Type: application/json',
        `Content-Length: ${Buffer.byteLength(body)}`,
        '',
        '',
      ].join('\r\n') + body);
      await Promise.race([
        adapterReceived,
        Bun.sleep(2_000).then(() => {
          throw new Error('native adapter did not receive the translated request');
        }),
      ]);
      await proxy.close();
      proxyClosed = true;
      await Promise.race([
        adapterClosed,
        Bun.sleep(2_000).then(() => {
          throw new Error('native adapter did not observe local shutdown cancellation');
        }),
      ]);
      await new Promise(resolve => setImmediate(resolve));

      const entries = (await readFlushedLog(inferenceLogPath)).trim().split('\n').map(line => JSON.parse(line));
      const requestEntry = entries.find(entry => !entry.event);
      expect(entries).toContainEqual(expect.objectContaining({
        event: 'response_client_disconnected',
        requestId: requestEntry.requestId,
        phase: 'waiting_for_headers',
        terminationSource: 'local_shutdown',
      }));
      expect(entries.some(entry => entry.terminationSource === 'downstream_client')).toBe(false);
    } finally {
      if (!proxyClosed) await proxy.close();
    }
  }, 20_000);

  it('logs adapter request errno and source when the adapter is unavailable before headers', async () => {
    const certificates = ensureHttpProxyCertificates();
    const inferenceLogPath = join(testHome, 'adapter-request-error-inference.jsonl');
    const unavailableAdapter = http.createServer();
    const unavailableAdapterPort = await listen(unavailableAdapter);
    await new Promise<void>(resolve => unavailableAdapter.close(() => resolve()));
    const route = {
      aliasId: 'clodex:test:translated-model',
      realModelId: 'translated-model',
      displayName: 'Translated Model',
      upstreamUrl: '',
      apiKey: 'provider-key',
      modelFormat: 'openai' as const,
      npm: '@ai-sdk/openai-compatible',
      providerId: 'test-provider',
    };
    const proxy = await startHttpProxy({
      routes: [route],
      adapterHandle: {
        port: unavailableAdapterPort,
        token: 'adapter-local-token',
        close: () => {},
      },
      inferenceLogPath,
    });

    try {
      const response = await requestMitm(
        proxy.port,
        certificates.caCert,
        '/v1/messages',
        JSON.stringify({
          model: route.aliasId,
          messages: [{ role: 'user', content: 'test unavailable adapter' }],
          stream: true,
        }),
      );

      expect(response).toContain('502');
      const entries = (await readFlushedLog(inferenceLogPath)).trim().split('\n').map(line => JSON.parse(line));
      const requestEntry = entries.find(entry => !entry.event);
      expect(entries).toContainEqual(expect.objectContaining({
        event: 'response_failed',
        requestId: requestEntry.requestId,
        route: 'translated',
        statusCode: 502,
        phase: 'waiting_for_headers',
        errorType: expect.stringMatching(/^(?:Error|TypeError)$/),
        errorCode: expect.stringMatching(/^(?:ECONN(?:REFUSED|RESET)|ConnectionRefused)$/),
        failureSource: 'adapter_request_error',
        terminationSource: 'upstream_failure',
      }));
    } finally {
      await proxy.close();
    }
  }, 20_000);

  it('keeps translated adapter connections out of the process-global pool', async () => {
    const certificates = ensureHttpProxyCertificates();
    let connectionCount = 0;
    const adapterServer = http.createServer((req, res) => {
      req.resume();
      req.once('end', () => {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Length': '2',
        });
        res.end('{}');
      });
    });
    adapterServer.keepAliveTimeout = 60_000;
    adapterServer.on('connection', () => {
      connectionCount += 1;
    });
    const adapterPort = await listen(adapterServer);
    const route = {
      aliasId: 'clodex:test:translated-model',
      realModelId: 'translated-model',
      displayName: 'Translated Model',
      upstreamUrl: '',
      apiKey: 'provider-key',
      modelFormat: 'openai' as const,
      npm: '@ai-sdk/openai-compatible',
      providerId: 'test-provider',
    };
    const proxy = await startHttpProxy({
      routes: [route],
      adapterHandle: {
        port: adapterPort,
        token: 'adapter-local-token',
        close: () => {
          adapterServer.closeAllConnections();
          adapterServer.close();
        },
      },
      // SAFETY: The test fixture defines the asserted runtime shape.
      adapterRequest: ((options: http.RequestOptions, onResponse: (response: http.IncomingMessage) => void) =>
        http.request(
          { ...options, agent: options.agent ?? false },
          onResponse,
        )) as typeof http.request,
    });

    try {
      const body = JSON.stringify({
        model: route.aliasId,
        messages: [{ role: 'user', content: 'test adapter connection reuse' }],
        stream: false,
      });
      const requestTranslatedModel = async () => {
        const secure = await connectMitm(proxy.port, certificates.caCert);
        const payload = Buffer.from(body);
        secure.write([
          'POST /v1/messages HTTP/1.1',
          'Host: api.anthropic.com',
          'Content-Type: application/json',
          `Content-Length: ${payload.length}`,
          'Connection: close',
          '',
          '',
        ].join('\r\n'));
        secure.write(payload);

        let response = '';
        for await (const chunk of secure) {
          response += chunk.toString();
          if (response.includes('\r\n\r\n{}')) break;
        }
        destroyMitmConnection(secure);
        return response;
      };
      const firstResponse = await requestTranslatedModel();
      const secondResponse = await requestTranslatedModel();

      expect(firstResponse).toContain('200');
      expect(secondResponse).toContain('200');
      expect(connectionCount).toBe(1);
    } finally {
      await proxy.close();
    }
  }, 20_000);

  it('logs a distinct source when the adapter request closes before headers', async () => {
    const certificates = ensureHttpProxyCertificates();
    const inferenceLogPath = join(testHome, 'adapter-request-close-inference.jsonl');
    const route = {
      aliasId: 'clodex:test:translated-model',
      realModelId: 'translated-model',
      displayName: 'Translated Model',
      upstreamUrl: '',
      apiKey: 'provider-key',
      modelFormat: 'openai' as const,
      npm: '@ai-sdk/openai-compatible',
      providerId: 'test-provider',
    };
    // SAFETY: The test fixture defines the asserted runtime shape.
    const proxy = await startHttpProxy({
      routes: [route],
      adapterHandle: {
        port: 1,
        token: 'adapter-local-token',
        close: () => {},
      },
      inferenceLogPath,
      adapterRequest: closedAdapterRequest,
    } as Parameters<typeof startHttpProxy>[0]);

    try {
      const response = await requestMitm(
        proxy.port,
        certificates.caCert,
        '/v1/messages',
        JSON.stringify({
          model: route.aliasId,
          messages: [{ role: 'user', content: 'test closed adapter request' }],
          stream: true,
        }),
      );

      expect(response).toContain('502');
      const entries = (await readFlushedLog(inferenceLogPath)).trim().split('\n').map(line => JSON.parse(line));
      const requestEntry = entries.find(entry => !entry.event);
      expect(entries).toContainEqual(expect.objectContaining({
        event: 'response_failed',
        requestId: requestEntry.requestId,
        route: 'translated',
        statusCode: 502,
        phase: 'waiting_for_headers',
        errorType: 'Error',
        failureSource: 'adapter_request_close',
        terminationSource: 'upstream_failure',
      }));
    } finally {
      await proxy.close();
    }
  }, 20_000);

  it('terminates and logs a translated response when the adapter closes before end', async () => {
    const certificates = ensureHttpProxyCertificates();
    const inferenceLogPath = join(testHome, 'adapter-abort-inference.jsonl');
    const adapterServer = http.createServer(async (req, res) => {
      const ended = once(req, 'end');
      req.resume();
      await ended;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: message_start\ndata: {"type":"message_start"}\n\n');
      // Let the proxy observe the 200 headers before simulating a mid-stream
      // reset. setImmediate can win the socket race under isolated/CI runs and
      // turn this into a different waiting-for-headers failure.
      setTimeout(() => res.destroy(new Error('adapter reset')), 25);
    });
    const adapterPort = await listen(adapterServer);
    const route = {
      aliasId: 'clodex:test:translated-model',
      realModelId: 'translated-model',
      displayName: 'Translated Model',
      upstreamUrl: '',
      apiKey: 'provider-key',
      modelFormat: 'openai' as const,
      npm: '@ai-sdk/openai-compatible',
      providerId: 'test-provider',
    };
    const proxy = await startHttpProxy({
      routes: [route],
      adapterHandle: {
        port: adapterPort,
        token: 'adapter-local-token',
        close: () => {
          adapterServer.closeAllConnections();
          adapterServer.close();
        },
      },
      inferenceLogPath,
    });

    try {
      const body = JSON.stringify({
        model: route.aliasId,
        messages: [{ role: 'user', content: 'test adapter reset' }],
        stream: true,
      });
      const secure = await connectMitm(proxy.port, certificates.caCert);
      secure.resume();
      secure.write([
        'POST /v1/messages HTTP/1.1',
        'Host: api.anthropic.com',
        'Content-Type: application/json',
        `Content-Length: ${Buffer.byteLength(body)}`,
        'Connection: close',
        '',
        '',
      ].join('\r\n') + body);
      await waitForSocketResponseEnd(secure).catch(() => {});

      const entries = (await readFlushedLog(inferenceLogPath)).trim().split('\n').map(line => JSON.parse(line));
      const requestEntry = entries.find(entry => !entry.event);
      expect(entries).toContainEqual(expect.objectContaining({
        event: 'response_started',
        requestId: requestEntry.requestId,
        statusCode: 200,
      }));
      expect(entries).toContainEqual(expect.objectContaining({
        event: 'response_failed',
        requestId: requestEntry.requestId,
        statusCode: 200,
        phase: 'streaming',
        errorCode: 'ECONNRESET',
        failureSource: 'adapter_response_error',
        terminationSource: 'upstream_failure',
      }));
      expect(entries.some(entry => entry.event === 'response_completed')).toBe(false);
    } finally {
      await proxy.close();
    }
  }, 20_000);

  it('logs adapter response errno and source when the response emits an error', async () => {
    const entries = await adapterResponseFailureEntries(
      'adapter-response-error-inference.jsonl',
      response => {
        const error = Object.assign(new Error('adapter response reset'), {
          code: 'ECONNRESET',
        });
        response.emit('error', error);
      },
    );
    const failures = entries.filter(entry => entry['event'] === 'response_failed');

    expect(failures).toEqual([
      expect.objectContaining({
        event: 'response_failed',
        statusCode: 200,
        phase: 'waiting_for_first_byte',
        errorType: 'Error',
        errorCode: 'ECONNRESET',
        failureSource: 'adapter_response_error',
        terminationSource: 'upstream_failure',
      }),
    ]);
  }, 20_000);

  it('logs adapter response abort before a following close', async () => {
    const entries = await adapterResponseFailureEntries(
      'adapter-response-aborted-inference.jsonl',
      response => {
        response.emit('aborted');
        response.emit('close');
      },
    );
    const failures = entries.filter(entry => entry['event'] === 'response_failed');

    expect(failures).toEqual([
      expect.objectContaining({
        event: 'response_failed',
        statusCode: 200,
        phase: 'waiting_for_first_byte',
        failureSource: 'adapter_response_aborted',
        terminationSource: 'upstream_failure',
      }),
    ]);
  }, 20_000);

  it('logs adapter response close when no more specific failure fires first', async () => {
    const entries = await adapterResponseFailureEntries(
      'adapter-response-close-inference.jsonl',
      response => response.emit('close'),
    );
    const failures = entries.filter(entry => entry['event'] === 'response_failed');

    expect(failures).toEqual([
      expect.objectContaining({
        event: 'response_failed',
        statusCode: 200,
        phase: 'waiting_for_first_byte',
        failureSource: 'adapter_response_close',
        terminationSource: 'upstream_failure',
      }),
    ]);
  }, 20_000);
