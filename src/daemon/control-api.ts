import { isBoolean, isObject, isString } from '../runtime/type-guards.js';
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { VERSION } from '../constants.js';
import { responsesWebSocketPoolSnapshot } from '../oauth/responses-websocket.js';
import { DAEMON_CONTROL_IDLE_TIMEOUT_SECONDS } from '../config/timeouts.js';
import type { DaemonRuntimeState } from './runtime.js';
import type { DaemonInferenceCollector } from './collector.js';
import type { SecondwindSnapshot } from './secondwind.js';
import type { DiagnosticLogMode, SecondwindMode } from '../types.js';
import type { ApiProcessingMode } from './api-pricing.js';
import {
  isUnsupportedEffortPolicy,
  type UnsupportedEffortPolicy,
} from '../models/effort-policy.js';
import type {
  DaemonClaudeModelSnapshot,
} from './model-service.js';
import { ControlRequestDiagnostics } from './control-diagnostics.js';
import { diagnosticRecord } from '../observability/trace-log.js';
import type { DiagnosticValue } from '../observability/trace-log.js';
import {
  DEFAULT_COMPACTION_MODE,
  isCompactionMode,
  type CompactionMode,
} from '../compaction-mode.js';
import type {
  ModelSwitchCheckDecision,
  ModelSwitchCheckRequest,
} from '../runtime/model-switch-hook.js';
import type { HybridRollingCheckpointStatus } from '../http-proxy/server.js';

const MAX_CONTROL_BODY_BYTES = 64 * 1024;
const MAX_LAUNCH_TICKET_BYTES = 16 * 1024;
const MAX_METRICS_RANGE_MS = 32 * 24 * 60 * 60_000;
const MAX_METRICS_BUCKETS = 1_000;
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const AGENT_ID_PATTERN = /^[a-zA-Z0-9_-]{1,256}$/;

interface JsonResponsePayload {
  value: unknown;
}

export interface DaemonAccountView {
  id: string;
  providerId: 'openai-oauth' | 'xai-oauth';
  name?: string;
  email?: string;
  selected: boolean;
  plan?: string;
  usage?: object;
}

export interface DaemonAccountController {
  list(): Promise<DaemonAccountView[]> | DaemonAccountView[];
  select(id: string): Promise<void> | void;
  refreshUsage?(): Promise<void>;
  createLaunchTicket(accountId?: string, processingMode?: ApiProcessingMode, compactionMode?: CompactionMode): {
    ticket: string;
    accountIds: Partial<Record<'openai-oauth' | 'xai-oauth', string>>;
    accountLabel: string;
    processingMode: ApiProcessingMode;
    compactionMode: CompactionMode;
  } | null;
}

interface DaemonSecondwindController {
  snapshot(): SecondwindSnapshot;
  setMode(mode: SecondwindMode): void;
}

interface DaemonDiagnosticLogController {
  snapshot(): { mode: DiagnosticLogMode };
  setMode(mode: DiagnosticLogMode): void;
}

interface DaemonClaudeModelController {
  snapshot(): DaemonClaudeModelSnapshot;
  setEnabled(modelId: string, enabled: boolean): Promise<DaemonClaudeModelSnapshot>;
  setEffortPolicy?(effortPolicy: UnsupportedEffortPolicy): DaemonClaudeModelSnapshot;
}

export interface DaemonControlApiOptions {
  socketPath: string;
  runtime: DaemonRuntimeState;
  collector: DaemonInferenceCollector;
  accounts: DaemonAccountController;
  secondwind: DaemonSecondwindController;
  diagnosticLogs: DaemonDiagnosticLogController;
  models: DaemonClaudeModelController;
  nativeCompactionCapable?: boolean;
  compactionMode?: CompactionMode;
  setCompactionMode?: (mode: CompactionMode) => void;
  checkModelSwitch?: (
    request: ModelSwitchCheckRequest & { launchTicket: string },
  ) => Promise<ModelSwitchCheckDecision> | ModelSwitchCheckDecision;
  hybridRollingCheckpoints?: () => HybridRollingCheckpointStatus[];
  requestRestart: () => void;
  requestStop: () => void;
}

export interface DaemonControlApiHandle {
  close: () => Promise<void>;
  setNativeCompactionCapable: (capable: boolean) => void;
}

async function readJsonBody(request: Request): Promise<DiagnosticValue> {
  const contentLength = Number(request.headers.get('content-length') ?? 0);
  if (contentLength > MAX_CONTROL_BODY_BYTES) {
    throw new Error('Control request body is too large');
  }
  const raw = await request.text();
  if (Buffer.byteLength(raw) > MAX_CONTROL_BODY_BYTES) {
    throw new Error('Control request body is too large');
  }
  return raw ? JSON.parse(raw) : undefined;
}

function sendJson(status: number, value: JsonResponsePayload['value']): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    },
  });
}

export async function dispatchDaemonControlRequest(
  options: DaemonControlApiOptions,
  request: Request,
): Promise<Response> {
  const url = new URL(request.url);
      if (request.method === 'GET' && url.pathname === '/v1/health') {
        return sendJson(200, {
          ok: true,
          protocolVersion: options.runtime.protocolVersion,
          instanceId: options.runtime.instanceId,
          version: VERSION,
        });
      }
      if (request.method === 'GET' && url.pathname === '/v1/status') {
        const sessions = options.collector.sessions.snapshot();
        return sendJson(200, {
          running: true,
          ready: options.runtime.ready,
          version: VERSION,
          pid: process.pid,
          instanceId: options.runtime.instanceId,
          startedAt: options.runtime.startedAt,
          uptimeSeconds: Math.floor(process.uptime()),
          port: options.runtime.port,
          controlSocketPath: options.socketPath,
          websocket: responsesWebSocketPoolSnapshot(),
          activeSessions: sessions.filter(session => session.activeRequests > 0).length,
          sessions,
          hybridRollingCheckpoints: options.hybridRollingCheckpoints?.() ?? [],
        });
      }
      if (request.method === 'POST' && url.pathname === '/v1/model-switch/check') {
        const launchTicket = request.headers.get('x-clodex-launch-ticket')?.trim();
        if (!launchTicket || Buffer.byteLength(launchTicket) > MAX_LAUNCH_TICKET_BYTES) {
          return sendJson(401, { error: 'A valid Clodex launch ticket is required' });
        }
        const body = await readJsonBody(request);
        const record = body && isObject(body) && !Array.isArray(body)
          ? diagnosticRecord(body)
          : undefined;
        const sessionId = record?.sessionId;
        const agentId = record?.agentId;
        const transcriptPath = record?.transcriptPath;
        const fromModel = record?.fromModel;
        const toModel = record?.toModel;
        if (!isString(sessionId) || !SESSION_ID_PATTERN.test(sessionId)
          || (agentId !== undefined
            && (!isString(agentId) || !AGENT_ID_PATTERN.test(agentId)))
          || !isString(transcriptPath) || !isAbsolute(transcriptPath)
          || transcriptPath.length > 4_096
          || !isString(fromModel) || fromModel.length === 0 || fromModel.length > 512
          || !isString(toModel) || toModel.length === 0 || toModel.length > 512) {
          return sendJson(400, { error: 'Invalid model-switch check request' });
        }
        if (!options.checkModelSwitch) {
          return sendJson(503, { error: 'Model-switch context checks are unavailable' });
        }
        const decision = await options.checkModelSwitch({
          launchTicket,
          sessionId,
          ...(isString(agentId) && { agentId }),
          transcriptPath,
          fromModel,
          toModel,
        });
        return sendJson(200, decision);
      }
      if (request.method === 'GET' && url.pathname === '/v1/metrics') {
        const now = Date.now();
        const requestedStart = Date.parse(url.searchParams.get('start') ?? '');
        const requestedEnd = Date.parse(url.searchParams.get('end') ?? '');
        const hasRange = Number.isFinite(requestedStart) && Number.isFinite(requestedEnd);
        const windowHours = Math.max(1, Math.min(24 * 30, Number(url.searchParams.get('hours') ?? 24)));
        const startMs = hasRange ? requestedStart : now - windowHours * 60 * 60_000;
        const endMs = hasRange ? requestedEnd : now;
        if (endMs <= startMs || endMs - startMs > MAX_METRICS_RANGE_MS) {
          return sendJson(400, { error: 'Metrics range must be positive and no longer than 32 days' });
        }
        const requestedBucketMinutes = Number(url.searchParams.get('bucketMinutes') ?? 5);
        if (!Number.isFinite(requestedBucketMinutes)) {
          return sendJson(400, { error: 'bucketMinutes must be a finite number' });
        }
        const bucketMinutes = Math.max(1, Math.min(24 * 60, requestedBucketMinutes));
        const bucketMs = bucketMinutes * 60_000;
        if (Math.ceil((endMs - startMs) / bucketMs) > MAX_METRICS_BUCKETS) {
          return sendJson(400, { error: `Metrics range exceeds ${MAX_METRICS_BUCKETS} buckets` });
        }
        const accountId = url.searchParams.get('accountId')?.trim() || undefined;
        return sendJson(200, {
          start: new Date(startMs).toISOString(),
          end: new Date(endMs).toISOString(),
          bucketMinutes,
          accountId,
          buckets: options.collector.metrics.bucketsRange(
            startMs,
            endMs,
            bucketMs,
            accountId,
          ),
        });
      }
      if (request.method === 'GET' && url.pathname === '/v1/diagnostics') {
        const limit = Number(url.searchParams.get('limit') ?? 50);
        return sendJson(200, {
          diagnostics: options.collector.recentDiagnostics(limit),
          ...options.diagnosticLogs.snapshot(),
        });
      }
      if (request.method === 'POST' && url.pathname === '/v1/diagnostics/mode') {
        const body = await readJsonBody(request);
        const mode = body && isObject(body)
          ? diagnosticRecord(body).mode
          : undefined;
        if (mode !== 'all' && mode !== 'error') {
          return sendJson(400, { error: 'Diagnostic log mode must be all or error' });
        }
        options.diagnosticLogs.setMode(mode);
        return sendJson(200, options.diagnosticLogs.snapshot());
      }
      if (request.method === 'GET' && url.pathname === '/v1/secondwind') {
        return sendJson(200, options.secondwind.snapshot());
      }
      if (request.method === 'GET' && url.pathname === '/v1/compaction') {
        return sendJson(200, { mode: options.compactionMode ?? DEFAULT_COMPACTION_MODE });
      }
      if (request.method === 'POST' && url.pathname === '/v1/compaction') {
        const body = await readJsonBody(request);
        const mode = body && isObject(body)
          ? diagnosticRecord(body).mode
          : undefined;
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
        options.compactionMode = mode;
        options.setCompactionMode?.(mode);
        return sendJson(200, { mode });
      }
      if (request.method === 'POST' && url.pathname === '/v1/secondwind/mode') {
        const body = await readJsonBody(request);
        const mode = body && isObject(body)
          ? diagnosticRecord(body).mode
          : undefined;
        if (mode !== 'off' && mode !== 'shadow' && mode !== 'on') {
          return sendJson(400, { error: 'Secondwind mode must be off, shadow, or on' });
        }
        options.secondwind.setMode(mode);
        return sendJson(200, options.secondwind.snapshot());
      }
      if (request.method === 'GET' && url.pathname === '/v1/claude/models') {
        return sendJson(200, options.models.snapshot());
      }
      if (request.method === 'POST' && url.pathname === '/v1/claude/models') {
        const body = await readJsonBody(request);
        const modelId = body && isObject(body)
          ? diagnosticRecord(body).modelId
          : undefined;
        const enabled = body && isObject(body)
          ? diagnosticRecord(body).enabled
          : undefined;
        if (!isString(modelId) || !modelId.trim()) {
          return sendJson(400, { error: 'Claude modelId must be a non-empty string' });
        }
        if (!isBoolean(enabled)) {
          return sendJson(400, { error: 'Claude model enabled must be a boolean' });
        }
        return sendJson(200, await options.models.setEnabled(modelId, enabled));
      }
      if (request.method === 'POST' && url.pathname === '/v1/claude/effort-policy') {
        const body = await readJsonBody(request);
        const effortPolicy = body && isObject(body)
          ? diagnosticRecord(body).effortPolicy
          : undefined;
        if (!isString(effortPolicy) || !isUnsupportedEffortPolicy(effortPolicy)) {
          return sendJson(400, {
            error: 'Effort policy must be provider-default, up, down, or exact',
          });
        }
        if (!options.models.setEffortPolicy) {
          return sendJson(503, { error: 'Effort policy control is unavailable' });
        }
        const snapshot = options.models.setEffortPolicy(effortPolicy);
        setTimeout(options.requestRestart, 25).unref();
        return sendJson(202, snapshot);
      }
      if (request.method === 'GET' && url.pathname === '/v1/accounts') {
        if (url.searchParams.get('refresh') === '1') await options.accounts.refreshUsage?.();
        return sendJson(200, { accounts: await options.accounts.list() });
      }
      if (request.method === 'POST' && url.pathname === '/v1/launches/attach') {
        const body = await readJsonBody(request);
        const bodyRecord = body && isObject(body) ? diagnosticRecord(body) : undefined;
        const accountId = bodyRecord && isString(bodyRecord.accountId)
          ? bodyRecord.accountId
          : undefined;
        const fast = bodyRecord?.fast;
        if (fast !== undefined && !isBoolean(fast)) {
          return sendJson(400, { error: 'Launch fast mode must be a boolean' });
        }
        if (bodyRecord?.nativeCompaction !== undefined) {
          return sendJson(400, {
            error: 'Launch nativeCompaction is no longer supported; use compactionMode',
          });
        }
        const compactionMode = bodyRecord?.compactionMode;
        if (compactionMode !== undefined
          && (!isString(compactionMode) || !isCompactionMode(compactionMode))) {
          return sendJson(400, {
            error: 'Launch compactionMode must be hybrid, portable, or openai-locked',
          });
        }
        return sendJson(201, options.accounts.createLaunchTicket(
          accountId,
          fast === true ? 'fast' : 'standard',
          compactionMode ?? options.compactionMode ?? DEFAULT_COMPACTION_MODE,
        ));
      }
      const accountSelect = url.pathname.match(/^\/v1\/accounts\/([^/]+)\/select$/);
      if (request.method === 'POST' && accountSelect) {
        await readJsonBody(request);
        const selectedAccountId = accountSelect[1];
        if (selectedAccountId === undefined) {
          return sendJson(400, { error: 'Managed account id is missing' });
        }
        await options.accounts.select(decodeURIComponent(selectedAccountId));
        return sendJson(200, { ok: true });
      }
      if (request.method === 'POST' && url.pathname === '/v1/service/restart') {
        setTimeout(options.requestRestart, 25).unref();
        return sendJson(202, { ok: true, action: 'restart' });
      }
      if (request.method === 'POST' && url.pathname === '/v1/service/stop') {
        const body = await readJsonBody(request);
        const instanceId = body && isObject(body)
          ? diagnosticRecord(body).instanceId
          : undefined;
        if (instanceId !== options.runtime.instanceId) {
          return sendJson(409, { error: 'Daemon instance changed; refusing stale stop request' });
        }
        setTimeout(options.requestStop, 25).unref();
        return sendJson(202, { ok: true, action: 'stop' });
      }
  return sendJson(404, { error: 'Unknown daemon control endpoint' });
}

export function startDaemonControlApi(
  options: DaemonControlApiOptions,
): DaemonControlApiHandle {
  const liveOptions = { ...options };
  rmSync(options.socketPath, { force: true });
  mkdirSync(dirname(options.socketPath), { recursive: true, mode: 0o700 });

  const diagnostics = new ControlRequestDiagnostics({
    emit: diagnostic => options.collector.recordDiagnostic(diagnostic),
  });
  const server = Bun.serve({
    unix: options.socketPath,
    maxRequestBodySize: MAX_CONTROL_BODY_BYTES,
    async fetch(request, bunServer) {
      bunServer.timeout(request, DAEMON_CONTROL_IDLE_TIMEOUT_SECONDS);
      return diagnostics.track(
        request,
        () => dispatchDaemonControlRequest(liveOptions, request),
      ).catch(error => sendJson(400, {
        error: error instanceof Error ? error.message : String(error),
      }));
    },
  });

  chmodSync(options.socketPath, 0o600);
  return {
    setNativeCompactionCapable: capable => {
      liveOptions.nativeCompactionCapable = capable;
    },
    close: async () => {
      diagnostics.close();
      await server.stop(true);
      rmSync(options.socketPath, { force: true });
    },
  };
}
