import { isBoolean, isObject, isString } from '../../runtime/type-guards.js';
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { VERSION } from '../../constants.js';
import { DAEMON_CONTROL_IDLE_TIMEOUT_SECONDS } from '../../config/timeouts.js';
import { createDaemonAccountController } from '../account-service.js';
import type {
  ControlWorkerCommand,
  ControlWorkerEvent,
  SerializedControlRequest,
  SerializedControlResponse,
} from './protocol.js';
import { diagnosticRecord } from '../../observability/trace-log.js';
import { isCompactionMode, type CompactionMode } from '../../compaction-mode.js';
import { savePreferences } from '../../config/config.js';

interface ControlPayload {
  value: unknown;
}

declare const self: Worker;

const MAX_CONTROL_BODY_BYTES = 64 * 1024;
const pending = new Map<number, {
  resolve: (response: SerializedControlResponse) => void;
  reject: (error: Error) => void;
}>();
let nextRequestId = 1;
let server: Bun.Server<undefined> | undefined;
let activeSocketPath: string | undefined;
let compactionMode: CompactionMode = 'hybrid';

function sendJson(status: number, value: ControlPayload['value']): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    },
  });
}

async function readJsonBody(request: Request): Promise<ControlPayload['value']> {
  const raw = await request.text();
  if (Buffer.byteLength(raw) > MAX_CONTROL_BODY_BYTES) {
    throw new Error('Control request body is too large');
  }
  return raw ? JSON.parse(raw) : undefined;
}

async function forwardToMain(request: Request): Promise<Response> {
  const id = nextRequestId++;
  const body = request.method === 'GET' || request.method === 'HEAD'
    ? undefined
    : await request.text();
  const forwarded: SerializedControlRequest = {
    id,
    method: request.method,
    url: request.url,
    headers: [...request.headers.entries()],
  };
  if (body) forwarded.body = body;
  const response = await new Promise<SerializedControlResponse>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    postMessage({ type: 'request', request: forwarded } satisfies ControlWorkerEvent);
  });
  return new Response(response.body, {
    status: response.status,
    headers: response.headers,
  });
}

function start(command: Extract<ControlWorkerCommand, { type: 'start' }>): void {
  const { runtime, socketPath } = command;
  compactionMode = command.compactionMode;
  activeSocketPath = socketPath;
  const accounts = createDaemonAccountController();
  rmSync(socketPath, { force: true });
  mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
  server = Bun.serve({
    unix: socketPath,
    maxRequestBodySize: MAX_CONTROL_BODY_BYTES,
    async fetch(request, bunServer) {
      bunServer.timeout(request, DAEMON_CONTROL_IDLE_TIMEOUT_SECONDS);
      try {
        const url = new URL(request.url);
        if (request.method === 'GET' && url.pathname === '/v1/health') {
          return sendJson(200, {
            ok: true,
            protocolVersion: runtime.protocolVersion,
            instanceId: runtime.instanceId,
            version: VERSION,
          });
        }
        if (request.method === 'GET' && url.pathname === '/v1/compaction') {
          return sendJson(200, { mode: compactionMode });
        }
        if (request.method === 'POST' && url.pathname === '/v1/compaction') {
          const body = await readJsonBody(request);
          const mode = body && isObject(body) ? diagnosticRecord(body).mode : undefined;
          if (!isString(mode) || !isCompactionMode(mode)) {
            return sendJson(400, {
              error: 'Compaction mode must be hybrid, portable, or openai-locked',
            });
          }
          if (process.env['CLODEX_OPENAI_COMPACTION']?.trim() === '0' && mode !== 'portable') {
            return sendJson(409, {
              error: 'CLODEX_OPENAI_COMPACTION=0 forces portable compaction',
            });
          }
          savePreferences({ compactionMode: mode });
          compactionMode = mode;
          return sendJson(200, { mode });
        }
        if (request.method === 'POST' && url.pathname === '/v1/launches/attach') {
          const body = await readJsonBody(request);
          const accountIdValue = body && isObject(body)
            ? diagnosticRecord(body).accountId
            : undefined;
          const accountId = isString(accountIdValue)
            ? accountIdValue
            : undefined;
          const bodyRecord = body && isObject(body) ? diagnosticRecord(body) : undefined;
          const fast = bodyRecord?.fast;
          if (fast !== undefined && !isBoolean(fast)) {
            return sendJson(400, { error: 'Launch fast mode must be a boolean' });
          }
          if (bodyRecord?.nativeCompaction !== undefined) {
            return sendJson(400, {
              error: 'Launch nativeCompaction is no longer supported; use compactionMode',
            });
          }
          const requestedCompactionMode = bodyRecord?.compactionMode;
          if (requestedCompactionMode !== undefined
            && (!isString(requestedCompactionMode) || !isCompactionMode(requestedCompactionMode))) {
            return sendJson(400, {
              error: 'Launch compactionMode must be hybrid, portable, or openai-locked',
            });
          }
          return sendJson(201, accounts.createLaunchTicket(
            accountId,
            fast === true ? 'fast' : 'standard',
            requestedCompactionMode ?? compactionMode,
          ));
        }
        return await forwardToMain(request);
      } catch (error) {
        return sendJson(400, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  });
  chmodSync(socketPath, 0o600);
  postMessage({ type: 'ready' } satisfies ControlWorkerEvent);
}

self.addEventListener('message', (event: MessageEvent<ControlWorkerCommand>) => {
  const command = event.data;
  if (command.type === 'response') {
    const waiter = pending.get(command.response.id);
    if (!waiter) return;
    pending.delete(command.response.id);
    waiter.resolve(command.response);
    return;
  }
  if (command.type === 'native-compaction-capability') {
    return;
  }
  if (command.type === 'close') {
    for (const waiter of pending.values()) waiter.reject(new Error('Daemon control worker closed'));
    pending.clear();
    void server?.stop(true).finally(() => {
      if (activeSocketPath) rmSync(activeSocketPath, { force: true });
      postMessage({ type: 'closed' } satisfies ControlWorkerEvent);
      process.exit(0);
    });
    return;
  }
  try {
    start(command);
  } catch (error) {
    postMessage({
      type: 'failed',
      message: error instanceof Error ? error.message : String(error),
    } satisfies ControlWorkerEvent);
  }
});
