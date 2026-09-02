import { isNumber, isObject, isString } from '../runtime/type-guards.js';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { Transform } from 'node:stream';
import { createHash, randomUUID } from 'node:crypto';
import { URL } from 'node:url';
import {
  brotliDecompressSync,
  createBrotliDecompress,
  createGunzip,
  createInflate,
  gunzipSync,
  inflateSync,
} from 'node:zlib';
import type {
  HybridNativeCompactionRequest,
  ProxyHandle,
  ProxyModelAlias,
  ProxyRoute,
  ProxyRequestOptimizer,
  ProxyRouteRequestResolver,
} from '../proxy/index.js';
import {
  proxyModelAliasLookupId,
  proxyModelAliasLookupNames,
  startProxyCatalog,
} from '../proxy/index.js';
import { getClientReasoningCapabilities } from '../provider-factory.js';
import {
  DEFAULT_UNSUPPORTED_EFFORT_POLICY,
  EFFORT_RESOLUTION_HEADER,
  EffortResolutionError,
  createEffortDiagnosticReporter,
  effortResolutionDiagnostic,
  resolveRequestEffort,
  type UnsupportedEffortPolicy,
} from '../models/effort-policy.js';
import { applyAnthropicRequestEffort } from '../models/anthropic-effort.js';
import { decodeRequestBody } from '../transport/http-utils.js';
import { ensureHttpProxyCertificates } from './ca.js';
import {
  passthroughUpstreamRetries,
  UPSTREAM_MAX_RETRIES_HEADER,
} from '../transport/upstream-retry.js';
import {
  hasOneMContextSuffix,
  normalizeRouteLookupId,
  stripOneMContextSuffix,
} from '../models/context-model-id.js';
import { listenTcpServer } from '../transport/listener-ready.js';
import { routeUnavailableMessage } from '../proxy/route-unavailable.js';
import {
  outboundHttpProxyAgent,
  outboundProxyUrlForTarget,
  proxyUrlTargetsListener,
} from '../transport/outbound-proxy.js';
import { HTTP_PROXY_MODEL_PREFIX, type ResolvedHttpProxyAlias } from './routes.js';
import {
  anthropicEffortFromRequest,
  extractClaudeAccountUuid,
  extractClaudeSessionId,
  isClaudeCodeCompactRequest,
  stripOpenAiPrivateStateForAnthropic,
  validatedAnthropicEffortFromRequest,
  isAnthropicRequest,
  isTranslatableAnthropicRequest,
  type AnthropicRequest,
} from '../sdk-adapter.js';
import {
  anthropicMessagesEndpoint,
  estimateAnthropicInputTokens,
  normalizeAnthropicGatewayPath,
  type AnthropicMessagesEndpoint,
} from '../providers/anthropic-endpoints.js';
import {
  getLatestMessagePreview,
  diagnosticRecord,
  INFERENCE_PROGRESS_INTERVAL_MS,
  writeInferenceRequestLog,
  writeInferenceRouteUnavailableLog,
  writeInferenceResponseLifecycleLog,
  writeInferenceResponseErrorLog,
  writeWebSocketDiagnosticRequestLog,
  type InferenceFailureSource,
  type InferenceResponsePhase,
} from '../observability/trace-log.js';
import type { JsonObject, JsonValue } from '../oauth/responses-websocket/types.js';
import { hasClodexNativeCompactionMarkerInAnthropicBody } from '../oauth/responses-websocket/continuation.js';
import { supportsOpenAiNativeCompactionRoute } from '../oauth/responses-compaction.js';
import {
  ANTHROPIC_BETA_HEADER,
  CONTEXT_1M_BETA,
  isAnthropicBetaHeaderName,
  normalizeBetaTokens,
  resolveCapabilityBetaTokens,
} from '../anthropic-beta-policy.js';
import type { CompactionMode } from '../compaction-mode.js';
import { resolveContextWindow } from '../models/context-window.js';
import {
  getAnthropicCompactionCheckpointsPath,
  getResponsesCheckpointsPath,
} from '../config/paths.js';
import {
  beginDualCompaction,
  cancelDualCompaction,
  dualCompactionCursorFromAnthropicRequest,
  parseAnthropicTerminalResponse,
  runDualCompaction,
} from '../oauth/dual-compaction.js';
import {
  loadAnthropicCompactionCheckpoint,
  saveAnthropicCompactionCheckpoint,
  type AnthropicCompactionIdentity,
} from '../oauth/anthropic-compaction-store.js';
import type { OpenAiCompactionIdentity } from '../oauth/responses-compaction-compatibility.js';
import {
  formatAnthropicModelEntry,
  formatAnthropicModelList,
  type ModelDisplayEntry,
} from '../server/models.js';
import {
  isAllowedGatewayHost,
  isDisallowedGatewayOrigin,
} from '../server/auth.js';
import { anthropicSseModelRewrite } from '../transport/upstream-forward.js';
import {
  COMPACTION_MODEL_IDS,
  isCompactionFallbackError,
  resolveCompactionModel,
  resolveCompactionPolicy,
  type NativeCompactionModel,
} from '../models/compaction-policy.js';
import {
  ANTHROPIC_SERVER_COMPACTION_BETA,
  AnthropicServerCompactionError,
  anthropicCompactionUsage,
  anthropicCompactionEnvelopeInRequest,
  claudeCodeCompactionResponseBody,
  hydrateAnthropicCompactionRequest,
  parseAnthropicServerCompactionResponse,
  prepareAnthropicServerCompactionRequest,
  stripThinkingAfterPortableCompaction,
  type AnthropicServerCompactionResult,
} from '../server/anthropic-compaction.js';

const ANTHROPIC_HOST = 'api.anthropic.com';
const MAX_BODY_BYTES = 50 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 64 * 1024;
const MAX_USAGE_SSE_BLOCK_BYTES = 64 * 1024;
const MAX_LAUNCH_TICKET_BYTES = 4 * 1024;
const CLAUDE_PRECOMPACT_RATIO = 0.9;
const RETRYABLE_PASSTHROUGH_CODE = 'ECONNRESET';

function upstreamUnreachableDetail(err: Error): string {
  return err.message || nodeErrorCode(err) || err.name || 'connection failed';
}

function createPassthroughAgent(): https.Agent {
  return new https.Agent({
    keepAlive: true,
    timeout: https.globalAgent.options.timeout ?? 5_000,
  });
}

const HYBRID_NATIVE_STATUS_HEADER = 'x-clodex-hybrid-native-status';
const ANTHROPIC_COMPACTION_STATUS_HEADER = 'x-clodex-anthropic-compaction-status';
const HYBRID_ROLLING_FAILURE_COOLDOWN_MS = 30_000;

type ResponseUsage = {
  usageStage: 'message_start' | 'message_delta';
  inputTokens?: number;
  outputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
};

interface SseUsageInput {
  input_tokens?: JsonValue;
  output_tokens?: JsonValue;
  cache_creation_input_tokens?: JsonValue;
  cache_read_input_tokens?: JsonValue;
}

interface SseMessageInput {
  usage?: SseUsageInput;
}

interface SseEventInput {
  type?: JsonValue;
  message?: SseMessageInput;
  usage?: SseUsageInput;
}

function numericUsage(value: JsonValue): number | undefined {
  return isNumber(value) && Number.isFinite(value) ? value : undefined;
}

function responseUsageFromSseBlock(block: string): ResponseUsage | undefined {
  const lines = block.split('\n');
  const event = lines.find(line => line.startsWith('event:'))?.slice('event:'.length).trim();
  const data = lines
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice('data:'.length).trimStart())
    .join('\n');
  if (!data) return undefined;

  try {
    const parsed: SseEventInput = JSON.parse(data);
    const type = parsed.type;
    if (type !== 'message_start' && type !== 'message_delta') return undefined;
    if (event && event !== type) return undefined;
    const message = type === 'message_start'
      ? parsed.message
      : undefined;
    const usage = type === 'message_start' ? message?.usage : parsed.usage;
    if (!usage) return undefined;
    return {
      usageStage: type,
      inputTokens: numericUsage(usage.input_tokens),
      outputTokens: numericUsage(usage.output_tokens),
      cacheCreationInputTokens: numericUsage(usage.cache_creation_input_tokens),
      cacheReadInputTokens: numericUsage(usage.cache_read_input_tokens),
    };
  } catch {
    return undefined;
  }
}

function createResponseUsageCapture(
  onUsage: (usage: ResponseUsage) => void,
): (chunk: Buffer) => void {
  let buffered = '';

  return chunk => {
    buffered = (buffered + chunk.toString('utf8')).replace(/\r\n/g, '\n');

    let boundary: number;
    while ((boundary = buffered.indexOf('\n\n')) >= 0) {
      const block = buffered.slice(0, boundary);
      buffered = buffered.slice(boundary + 2);
      if (Buffer.byteLength(block) > MAX_USAGE_SSE_BLOCK_BYTES) continue;
      const usage = responseUsageFromSseBlock(block);
      if (usage) onUsage(usage);
    }

    // Usage events are tiny. Drop an oversized unterminated event rather than
    // retaining arbitrary streamed response content in this observer.
    if (Buffer.byteLength(buffered) > MAX_USAGE_SSE_BLOCK_BYTES) buffered = '';
  };
}

function observeResponseUsage(
  upstream: http.IncomingMessage,
  contentEncoding: string | string[] | undefined,
  onUsage: (usage: ResponseUsage) => void,
): void {
  const encoding = (Array.isArray(contentEncoding) ? contentEncoding[0] : contentEncoding)
    ?.trim()
    .toLowerCase();
  if (!encoding || encoding === 'identity') {
    const capture = createResponseUsageCapture(onUsage);
    upstream.on('data', capture);
    upstream.once('end', () => upstream.off('data', capture));
    return;
  }

  const decoder = encoding === 'gzip'
    ? createGunzip()
    : encoding === 'br'
      ? createBrotliDecompress()
      : encoding === 'deflate'
        ? createInflate()
        : undefined;
  if (!decoder) return;

  const onCompressedData = (chunk: Buffer) => {
    if (!decoder.destroyed) decoder.write(chunk);
  };
  const onCompressedEnd = () => {
    if (!decoder.destroyed) decoder.end();
  };
  const cleanup = () => {
    upstream.off('data', onCompressedData);
    upstream.off('end', onCompressedEnd);
    decoder.destroy();
  };
  const capture = createResponseUsageCapture(onUsage);
  decoder.on('data', capture);
  decoder.once('error', cleanup);
  decoder.once('end', cleanup);
  upstream.on('data', onCompressedData);
  upstream.once('end', onCompressedEnd);
}

export interface HttpProxyOptions {
  host?: string;
  port?: number;
  routes: ProxyRoute[];
  /** Short incoming model names mapped to canonical adapter route ids. */
  modelAliases?: Array<ProxyModelAlias & Partial<Pick<ResolvedHttpProxyAlias, 'displayName'>>>;
  /** Configured local model ids that must never fall through to Anthropic. */
  reservedModelIds?: string[];
  debug?: boolean;
  /** Per-process translated-adapter debug log used when debug is enabled. */
  debugLogPath?: string;
  /** Append privacy-minimal inference routing records as JSONL. */
  inferenceLogPath?: string;
  /** Opt-in request-envelope and WebSocket head-decision diagnostics. */
  webSocketDiagnosticsLogPath?: string;
  /** Test hook; production always uses https://api.anthropic.com. */
  anthropicOrigin?: string;
  /** Test hook for a local self-signed Anthropic origin. */
  anthropicRejectUnauthorized?: boolean;
  /** Test hook for observing relay-route isolation without calling an AI provider. */
  adapterHandle?: ProxyHandle;
  /** Test hook for exercising adapter request transport failures. */
  adapterRequest?: typeof http.request;
  /** Test hook for simulating a server-observed downstream disconnect. */
  onMitmResponse?: (response: http.ServerResponse) => void;
  /** Test hook; production emits a progress record every 30 seconds. */
  responseProgressIntervalMs?: number;
  /** Resolve a managed-account credential from the launch ticket for this request. */
  resolveRouteForRequest?: ProxyRouteRequestResolver;
  /** Resolve only the signed launch mode for native Anthropic passthrough. */
  compactionModeForLaunchTicket?: (ticket: string | undefined) => CompactionMode | undefined;
  /** Serve only the authenticated Anthropic endpoint; do not create a MITM proxy or CA. */
  endpointMode?: boolean;
  /** Snapshotted global unsupported-effort behavior for this proxy process. */
  effortPolicy?: UnsupportedEffortPolicy;
  /** Optionally rewrite a translated request before it reaches the local adapter. */
  optimizeTranslatedRequest?: (context: {
    body: Buffer;
    request: AnthropicRequest;
    route: ProxyRoute;
    claudeSessionId?: string;
    claudeAgentId?: string;
    endpoint: AnthropicMessagesEndpoint;
  }) => Promise<Buffer>;
  /** Optionally rewrite translated requests inside the adapter. */
  optimizeAdapterRequest?: ProxyRequestOptimizer;
  /** Apply the daemon's privacy setting to translated WebSocket diagnostics. */
  shouldLogWebSocketDiagnostic?: Parameters<typeof startProxyCatalog>[10];
}

function nodeErrorCode(error: Error): string | undefined {
  return 'code' in error && isString(error.code) ? error.code : undefined;
}

interface SocketEndpoint {
  remoteAddress?: string;
  remotePort?: number;
}

function socketIdentity(socket: SocketEndpoint): string {
  return `${socket.remoteAddress ?? ''}:${socket.remotePort ?? 0}`;
}

function adapterNodeHeaders(
  req: http.IncomingMessage,
  adapterToken: string,
  contentLength: number,
  requestId: string | undefined,
  launchTicket: string | undefined,
  routeHandoffToken: string | undefined,
): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {
    'Content-Type': 'application/json',
    'Content-Length': String(contentLength),
    'x-api-key': adapterToken,
  };
  const sessionId = req.headers['x-claude-code-session-id'];
  if (isString(sessionId)) headers['x-claude-code-session-id'] = sessionId;
  const agentId = req.headers['x-claude-code-agent-id'];
  if (isString(agentId)) headers['x-claude-code-agent-id'] = agentId;
  const clientBeta = normalizeBetaTokens(req.headers['anthropic-beta']);
  if (clientBeta.length > 0) headers[ANTHROPIC_BETA_HEADER] = clientBeta.join(',');
  if (requestId) headers['x-relay-request-id'] = requestId;
  if (launchTicket) headers['x-clodex-launch-ticket'] = launchTicket;
  if (routeHandoffToken) headers['x-clodex-route-handoff'] = routeHandoffToken;
  return headers;
}

function adapterFetchHeaders(
  req: http.IncomingMessage,
  adapterToken: string,
  requestId: string | undefined,
  launchTicket: string | undefined,
  routeHandoffToken: string | undefined,
): Headers {
  const headers = new Headers({
    'Content-Type': 'application/json',
    'x-api-key': adapterToken,
  });
  const sessionId = req.headers['x-claude-code-session-id'];
  if (isString(sessionId)) headers.set('x-claude-code-session-id', sessionId);
  const agentId = req.headers['x-claude-code-agent-id'];
  if (isString(agentId)) headers.set('x-claude-code-agent-id', agentId);
  const clientBeta = normalizeBetaTokens(req.headers['anthropic-beta']);
  if (clientBeta.length > 0) headers.set(ANTHROPIC_BETA_HEADER, clientBeta.join(','));
  if (requestId) headers.set('x-relay-request-id', requestId);
  if (launchTicket) headers.set('x-clodex-launch-ticket', launchTicket);
  if (routeHandoffToken) headers.set('x-clodex-route-handoff', routeHandoffToken);
  return headers;
}

export interface HttpProxyHandle {
  host: string;
  port: number;
  caCertPath: string;
  modelIds: string[];
  supportsNativeCompactionModel: (modelId: string) => boolean;
  resolveNativeCompactionIdentity: (
    modelId: string,
    launchTicket: string,
    requestedEffort?: string,
  ) => Promise<OpenAiCompactionIdentity | undefined>;
  inferenceLogPath?: string;
  webSocketDiagnosticsLogPath?: string;
  waitForHybridCheckpoint: (
    request: { sessionId: string; agentId?: string },
    timeoutMs: number,
  ) => Promise<boolean>;
  hybridRollingCheckpoints: () => HybridRollingCheckpointStatus[];
  /** Atomically replace both translated-adapter and outer selective routes. */
  replaceCatalog: (
    routes: ProxyRoute[],
    defaultAliasId: string,
    modelAliases?: ProxyModelAlias[],
    reservedModelIds?: string[],
  ) => void;
  close: () => Promise<void>;
}

type HybridRollingCheckpointState = 'healthy' | 'rolling' | 'stale' | 'missing';

export interface HybridRollingCheckpointStatus {
  sessionHash: string;
  agentHash?: string;
  ownerModel: NativeCompactionModel;
  state: HybridRollingCheckpointState;
}

interface HybridRollingJob {
  done: Promise<void>;
  latest?: HybridNativeCompactionRequest;
}

interface HybridRollingOwner extends HybridRollingCheckpointStatus {
  hasCheckpoint: boolean;
  updatedAt: number;
}

const HYBRID_ROLLING_STATUS_TTL_MS = 24 * 60 * 60_000;

function hybridRollingHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function hybridRollingKey(request: Pick<HybridNativeCompactionRequest,
  'claudeSessionId' | 'claudeAgentId'>): string | undefined {
  return request.claudeSessionId
    ? `${request.claudeSessionId}\0${request.claudeAgentId ?? ''}`
    : undefined;
}

function createHybridRollingCoordinator(adapter: ProxyHandle | null) {
  const jobs = new Map<string, HybridRollingJob>();
  const failedAt = new Map<string, number>();
  const owners = new Map<string, HybridRollingOwner>();
  const ensure = adapter?.ensureHybridCheckpoint;

  const schedule = (request: HybridNativeCompactionRequest): void => {
    const sessionId = request.claudeSessionId;
    const key = hybridRollingKey(request);
    if (!sessionId || !key || !ensure) return;
    if (Date.now() - (failedAt.get(key) ?? 0) < HYBRID_ROLLING_FAILURE_COOLDOWN_MS) return;
    const policy = resolveCompactionPolicy(request.activeModelId);
    const previous = owners.get(key);
    const previousOwner = previous && resolveCompactionModel(previous.ownerModel);
    const previousNativeOwner = previousOwner === 'sol'
      || previousOwner === 'terra'
      || previousOwner === 'luna';
    const ownerModel = previousNativeOwner && policy?.native.some(model => model === previousOwner)
      ? previousOwner
      : policy?.native[0];
    if (!ownerModel) return;
    const owner: HybridRollingOwner = previous ?? {
      sessionHash: hybridRollingHash(sessionId),
      ...(request.claudeAgentId && { agentHash: hybridRollingHash(request.claudeAgentId) }),
      ownerModel,
      state: 'missing',
      hasCheckpoint: false,
      updatedAt: Date.now(),
    };
    owner.ownerModel = ownerModel;
    owner.state = 'rolling';
    owner.updatedAt = Date.now();
    owners.set(key, owner);
    const running = jobs.get(key);
    if (running) {
      running.latest = request;
      return;
    }

    const job: HybridRollingJob = { done: Promise.resolve() };
    jobs.set(key, job);
    job.done = (async () => {
      let next: HybridNativeCompactionRequest | undefined = request;
      while (next) {
        owner.state = 'rolling';
        owner.updatedAt = Date.now();
        try {
          const result = await ensure(next);
          if (result.status === 'updated') {
            const actualOwner = resolveCompactionModel(result.native.modelId);
            if (actualOwner === 'sol' || actualOwner === 'terra' || actualOwner === 'luna') {
              owner.ownerModel = actualOwner;
            }
            owner.hasCheckpoint = true;
          }
          owner.state = owner.hasCheckpoint ? 'healthy' : 'missing';
          failedAt.delete(key);
        } catch {
          failedAt.set(key, Date.now());
          owner.state = owner.hasCheckpoint ? 'stale' : 'missing';
          console.warn('[clodex] rolling Hybrid checkpoint failed; previous checkpoint retained');
          return;
        } finally {
          owner.updatedAt = Date.now();
        }
        next = job.latest;
        job.latest = undefined;
      }
    })().finally(() => {
      if (jobs.get(key) === job) jobs.delete(key);
    });
  };

  const wait = async (
    request: { sessionId: string; agentId?: string },
    timeoutMs: number,
  ): Promise<boolean> => {
    const job = jobs.get(`${request.sessionId}\0${request.agentId ?? ''}`);
    if (!job) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        job.done.then(() => true),
        new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const snapshot = (): HybridRollingCheckpointStatus[] => {
    const staleBefore = Date.now() - HYBRID_ROLLING_STATUS_TTL_MS;
    for (const [key, owner] of owners) {
      if (owner.updatedAt < staleBefore && !jobs.has(key)) owners.delete(key);
    }
    return [...owners.values()]
      .toSorted((left, right) => right.updatedAt - left.updatedAt)
      .map(({ hasCheckpoint: _hasCheckpoint, updatedAt: _updatedAt, ...owner }) => owner);
  };

  return { schedule, wait, snapshot };
}

function authorityParts(authority: string): { host: string; port: number } | null {
  try {
    const parsed = new URL(`http://${authority}`);
    return { host: parsed.hostname, port: Number(parsed.port || 443) };
  } catch {
    return null;
  }
}

export function parseProxyLaunchTicket(
  authorization: string | undefined,
): string | undefined {
  if (!authorization?.startsWith('Basic ')) return undefined;
  try {
    const decoded = Buffer.from(authorization.slice(6).trim(), 'base64').toString('utf8');
    const separator = decoded.indexOf(':');
    if (separator < 0 || decoded.slice(0, separator) !== 'clodex') return undefined;
    const ticket = decoded.slice(separator + 1);
    return ticket && Buffer.byteLength(ticket) <= MAX_LAUNCH_TICKET_BYTES ? ticket : undefined;
  } catch {
    return undefined;
  }
}

export function shouldInterceptConnect(authority: string): boolean {
  const target = authorityParts(authority);
  return Boolean(target && target.port === 443 && target.host.replace(/\.$/, '').toLowerCase() === ANTHROPIC_HOST);
}

function readRawBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function copyResponse(
  upstream: http.IncomingMessage,
  res: http.ServerResponse,
  onErrorResponse?: (statusCode: number, body: string) => void,
  onResponseUsage?: (usage: ResponseUsage) => void,
  responseModelOverride?: string,
): void {
  const statusCode = upstream.statusCode ?? 502;
  const contentType = upstream.headers['content-type'];
  if (statusCode < 400 && onResponseUsage && isString(contentType) && contentType.includes('text/event-stream')) {
    observeResponseUsage(upstream, upstream.headers['content-encoding'], onResponseUsage);
  }
  const errorChunks: Buffer[] = [];
  let capturedBytes = 0;
  let truncated = false;
  let errorLogged = false;
  const logErrorResponse = (suffix = '') => {
    if (errorLogged || statusCode < 400 || !onErrorResponse) return;
    errorLogged = true;
    const body = Buffer.concat(errorChunks).toString('utf8');
    onErrorResponse(statusCode, `${body}${truncated ? ' [truncated]' : ''}${suffix}`);
  };
  if (statusCode >= 400 && onErrorResponse) {
    upstream.on('data', (chunk: Buffer) => {
      if (capturedBytes >= MAX_ERROR_BODY_BYTES) {
        truncated = true;
        return;
      }
      const available = MAX_ERROR_BODY_BYTES - capturedBytes;
      const captured = chunk.length > available ? chunk.subarray(0, available) : chunk;
      errorChunks.push(Buffer.from(captured));
      capturedBytes += captured.length;
      if (captured.length < chunk.length) truncated = true;
    });
    upstream.once('end', () => logErrorResponse());
  }
  upstream.once('error', err => {
    logErrorResponse(` [stream error: ${err.message}]`);
    // Let the forwarding lifecycle's error listener classify the upstream
    // failure before closing the downstream response. EventEmitter listeners
    // run synchronously, and an immediate destroy can otherwise be observed as
    // a downstream disconnect first under Bun.
    queueMicrotask(() => {
      if (!res.destroyed) res.destroy();
    });
  });
  const encoding = upstream.headers['content-encoding'];
  const identityEncoded = encoding === undefined
    || (isString(encoding) && encoding.trim().toLowerCase() === 'identity');
  if (statusCode < 400 && responseModelOverride && identityEncoded
    && isString(contentType) && contentType.includes('text/event-stream')) {
    res.writeHead(
      statusCode,
      upstream.statusMessage,
      rewrittenResponseHeaders(upstream.rawHeaders),
    );
    const rewritten = upstream.pipe(anthropicSseModelNodeRewrite(responseModelOverride));
    rewritten.once('error', error => {
      if (!res.destroyed) res.destroy(error);
    });
    rewritten.pipe(res);
    return;
  }
  if (statusCode < 400 && responseModelOverride && identityEncoded
    && isString(contentType) && contentType.includes('application/json')) {
    const chunks: Buffer[] = [];
    upstream.on('data', chunk => chunks.push(Buffer.from(chunk)));
    upstream.once('end', () => {
      const body = rewriteAnthropicJsonResponseModel(
        Buffer.concat(chunks),
        responseModelOverride,
      );
      res.writeHead(
        statusCode,
        upstream.statusMessage,
        rewrittenResponseHeaders(upstream.rawHeaders, body.length),
      );
      res.end(body);
    });
    return;
  }
  res.writeHead(statusCode, upstream.statusMessage, upstream.rawHeaders);
  upstream.pipe(res);
}

function anthropicSseModelNodeRewrite(override: string): Transform {
  const decoder = new TextDecoder();
  let tail = '';
  const rewriteLine = (line: string): string => {
    if (!line.startsWith('data:') || !line.includes('"message_start"')) return line;
    try {
      const parsed: JsonValue = JSON.parse(line.slice(5));
      if (isObject(parsed) && !Array.isArray(parsed)
        && parsed.type === 'message_start'
        && isObject(parsed.message) && !Array.isArray(parsed.message)
        && isString(parsed.message.model)) {
        return `data: ${JSON.stringify({
          ...parsed,
          message: { ...parsed.message, model: override },
        })}`;
      }
    } catch { /* relay malformed or multi-line data unchanged */ }
    return line;
  };
  const drainLines = (value: string, final: boolean): string => {
    let output = '';
    let offset = 0;
    for (const match of value.matchAll(/\r\n|\r|\n/g)) {
      const separator = match[0];
      const index = match.index;
      if (!final && separator === '\r' && index === value.length - 1) break;
      output += rewriteLine(value.slice(offset, index)) + separator;
      offset = index + separator.length;
    }
    tail = value.slice(offset);
    return output;
  };
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      callback(null, drainLines(tail + decoder.decode(chunk, { stream: true }), false));
    },
    flush(callback) {
      const output = drainLines(tail + decoder.decode(), true) + rewriteLine(tail);
      tail = '';
      callback(null, output);
    },
  });
}

function rewrittenResponseHeaders(rawHeaders: string[], contentLength?: number): string[] {
  const headers: string[] = [];
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index]!;
    if (/^(content-encoding|content-length)$/i.test(name)
      || (contentLength !== undefined && /^transfer-encoding$/i.test(name))) continue;
    headers.push(name, rawHeaders[index + 1] ?? '');
  }
  if (contentLength !== undefined) headers.push('Content-Length', String(contentLength));
  return headers;
}

function withoutRawResponseHeader(rawHeaders: string[], excluded: string): string[] {
  const headers: string[] = [];
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index]!;
    if (name.toLowerCase() === excluded) continue;
    headers.push(name, rawHeaders[index + 1] ?? '');
  }
  return headers;
}

function rewriteAnthropicJsonResponseModel(body: Buffer, override: string): Buffer {
  try {
    const parsed: JsonValue = JSON.parse(body.toString('utf8'));
    if (isObject(parsed) && !Array.isArray(parsed)
      && parsed.type === 'message' && isString(parsed.model)) {
      return Buffer.from(JSON.stringify({ ...parsed, model: override }));
    }
  } catch { /* relay malformed upstream data unchanged */ }
  return body;
}

function requestHeadersWithoutProxyHeaders(
  req: http.IncomingMessage,
  rewrittenBody?: Buffer,
  stripLocalHeaders = false,
  forceIdentityEncoding = false,
  anthropicBetaOverride?: string,
): string[] {
  const headers: string[] = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i]!;
    if (/^proxy-(authorization|connection)$/i.test(name)) continue;
    if (stripLocalHeaders && (/^x-clodex-/i.test(name) || /^host$/i.test(name))) continue;
    if (anthropicBetaOverride !== undefined && isAnthropicBetaHeaderName(name)) continue;
    if (forceIdentityEncoding && /^accept-encoding$/i.test(name)) continue;
    if (rewrittenBody && /^(content-encoding|content-length|transfer-encoding)$/i.test(name)) continue;
    headers.push(name, req.rawHeaders[i + 1] ?? '');
  }
  if (rewrittenBody) headers.push('Content-Length', String(rewrittenBody.length));
  if (forceIdentityEncoding) headers.push('Accept-Encoding', 'identity');
  if (anthropicBetaOverride) headers.push(ANTHROPIC_BETA_HEADER, anthropicBetaOverride);
  return headers;
}

function forwardRawAnthropicRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  rawBody: Buffer,
  origin: URL,
  rejectUnauthorized: boolean,
  agent?: https.Agent,
  onErrorResponse?: (statusCode: number, body: string) => void,
  onResponseUsage?: (usage: ResponseUsage) => void,
  lifecycle?: {
    logPath: string;
    requestId: string;
    claudeSessionId?: string;
    modelId: string;
    provider: string;
    progressIntervalMs: number;
  },
  isLocalShutdown: () => boolean = () => false,
  rewrittenBody = false,
  responseModelOverride?: string,
  onSuccessfulResponse?: () => void,
  anthropicBetaOverride?: string,
): Promise<void> {
  return new Promise(resolve => {
    const startedAt = Date.now();
    let lastActivityAt = startedAt;
    let headersReceived = false;
    let firstByteAt: number | undefined;
    let statusCode: number | undefined;
    let bytes = 0;
    let chunks = 0;
    let settled = false;
    let responseEnded = false;
    let failed = false;
    let clientDisconnected = false;
    const writeLifecycle = (
      event: Parameters<typeof writeInferenceResponseLifecycleLog>[1]['event'],
      extra: Partial<Parameters<typeof writeInferenceResponseLifecycleLog>[1]> = {},
    ) => {
      if (!lifecycle) return;
      writeInferenceResponseLifecycleLog(lifecycle.logPath, {
        event,
        requestId: lifecycle.requestId,
        claudeSessionId: lifecycle.claudeSessionId,
        modelId: lifecycle.modelId,
        provider: lifecycle.provider,
        route: 'passthrough',
        ...extra,
      });
    };
    const responsePhase = (): InferenceResponsePhase => {
      if (!headersReceived) return 'waiting_for_headers';
      if (firstByteAt === undefined) return 'waiting_for_first_byte';
      return responseEnded ? 'delivering' : 'streaming';
    };
    const progressTimer = lifecycle
      ? setInterval(() => {
          const now = Date.now();
          writeLifecycle('response_progress', {
            statusCode,
            phase: responsePhase(),
            durationMs: now - startedAt,
            timeToFirstByteMs: firstByteAt === undefined ? undefined : firstByteAt - startedAt,
            idleMs: now - lastActivityAt,
            bytes,
            chunks,
          });
        }, lifecycle.progressIntervalMs)
      : undefined;
    progressTimer?.unref();
    const stopProgress = () => {
      if (progressTimer) clearInterval(progressTimer);
    };
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const retryBudget = req.headers[UPSTREAM_MAX_RETRIES_HEADER] === '0'
      ? 0
      : passthroughUpstreamRetries();
    const errorType = (err: Error): string => nodeErrorCode(err) ?? err.name;
    let upstream: http.ClientRequest | undefined;
    let attempt = 0;
    // Only a reset before headers on a reused socket is replayable here. A
    // fresh socket or a partial response may have reached Anthropic already.
    const isRetryableUpstreamFailure = (err: Error, request: http.ClientRequest): boolean =>
      attempt <= retryBudget
      && !headersReceived
      && !failed
      && !clientDisconnected
      && !isLocalShutdown()
      && request.reusedSocket
      && nodeErrorCode(err) === RETRYABLE_PASSTHROUGH_CODE;
    const sendAttempt = (): void => {
      attempt += 1;
      const request = https.request({
        protocol: 'https:',
        hostname: origin.hostname,
        port: origin.port || 443,
        method: req.method,
        path: req.url,
        headers: [
        ...requestHeadersWithoutProxyHeaders(
          req,
          rewrittenBody ? rawBody : undefined,
          true,
          responseModelOverride !== undefined || onSuccessfulResponse !== undefined,
          anthropicBetaOverride,
        ),
          'Host',
          origin.host,
        ],
        servername: net.isIP(origin.hostname) ? undefined : origin.hostname,
        rejectUnauthorized,
        agent,
      }, upstreamRes => {
      headersReceived = true;
      statusCode = upstreamRes.statusCode ?? 502;
      lastActivityAt = Date.now();
      const contentTypeHeader = upstreamRes.headers['content-type'];
      const contentType = Array.isArray(contentTypeHeader)
        ? contentTypeHeader[0]
        : contentTypeHeader;
      const normalizedContentType = contentType?.toLowerCase();
      const contentEncodingHeader = upstreamRes.headers['content-encoding'];
      const contentEncoding = (Array.isArray(contentEncodingHeader)
        ? contentEncodingHeader[0]
        : contentEncodingHeader)?.trim().toLowerCase();
      const captureTerminalResponse = onSuccessfulResponse !== undefined
        && statusCode >= 200 && statusCode < 300
        && (!contentEncoding || contentEncoding === 'identity')
        && normalizedContentType !== undefined
        && (normalizedContentType.includes('application/json')
          || normalizedContentType.includes('text/event-stream'));
      const terminalChunks: Buffer[] = [];
      let terminalBytes = 0;
      let terminalOverflow = false;
      upstreamRes.on('data', (chunk: Buffer) => {
        const now = Date.now();
        if (firstByteAt === undefined) {
          firstByteAt = now;
          writeLifecycle('response_started', {
            statusCode,
            durationMs: now - startedAt,
            timeToFirstByteMs: now - startedAt,
            attempt: attempt > 1 ? attempt : undefined,
          });
        }
        lastActivityAt = now;
        bytes += chunk.length;
        chunks += 1;
        if (captureTerminalResponse && !terminalOverflow) {
          terminalBytes += chunk.length;
          if (terminalBytes > MAX_BODY_BYTES) terminalOverflow = true;
          else terminalChunks.push(Buffer.from(chunk));
        }
      });
      copyResponse(upstreamRes, res, onErrorResponse, onResponseUsage, responseModelOverride);
      upstreamRes.once('end', () => {
        responseEnded = true;
        lastActivityAt = Date.now();
        if (!failed && !clientDisconnected && captureTerminalResponse && !terminalOverflow) {
          try {
            parseAnthropicTerminalResponse(
              Buffer.concat(terminalChunks).toString('utf8'),
              contentType,
            );
            onSuccessfulResponse();
          } catch { /* an incomplete/error response must not advance rolling state */ }
        }
        done();
      });
        upstreamRes.once('error', err => {
        if (clientDisconnected || failed) {
          done();
          return;
        }
        failed = true;
        stopProgress();
        const now = Date.now();
        writeLifecycle('response_failed', {
          statusCode,
          phase: responsePhase(),
          durationMs: now - startedAt,
            timeToFirstByteMs: firstByteAt === undefined ? undefined : firstByteAt - startedAt,
          idleMs: now - lastActivityAt,
          bytes,
          chunks,
          errorType: errorType(err),
          terminationSource: 'upstream_failure',
          attempt,
          reusedSocket: request.reusedSocket,
        });
        done();
      });
      });
      upstream = request;
      request.once('error', err => {
        if (clientDisconnected) {
          done();
          return;
        }
        if (isRetryableUpstreamFailure(err, request)) {
          const retriedAt = Date.now();
          writeLifecycle('response_retried', {
            phase: responsePhase(),
            durationMs: retriedAt - startedAt,
            idleMs: retriedAt - lastActivityAt,
            errorType: errorType(err),
            terminationSource: 'upstream_failure',
            attempt,
            reusedSocket: true,
          });
          lastActivityAt = retriedAt;
          sendAttempt();
          return;
        }
        if (failed) {
          done();
          return;
        }
        failed = true;
        stopProgress();
        const now = Date.now();
        writeLifecycle('response_failed', {
          statusCode: 502,
          phase: responsePhase(),
          durationMs: now - startedAt,
          timeToFirstByteMs: firstByteAt === undefined ? undefined : firstByteAt - startedAt,
          idleMs: now - lastActivityAt,
          bytes,
          chunks,
          errorType: errorType(err),
          terminationSource: isLocalShutdown() ? 'local_shutdown' : 'upstream_failure',
          attempt,
          reusedSocket: request.reusedSocket,
        });
        const detail = upstreamUnreachableDetail(err);
        onErrorResponse?.(502, `Anthropic upstream unreachable: ${detail}`);
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
        res.end(`Anthropic upstream unreachable: ${detail}`);
        done();
      });
      request.end(rawBody);
    };
    res.once('finish', () => {
      stopProgress();
      if (failed || clientDisconnected) return;
      const now = Date.now();
      writeLifecycle('response_completed', {
        statusCode,
        durationMs: now - startedAt,
        timeToFirstByteMs: firstByteAt === undefined ? undefined : firstByteAt - startedAt,
        bytes,
        chunks,
        attempt: attempt > 1 ? attempt : undefined,
      });
    });
    res.once('close', () => {
      stopProgress();
      if (res.writableFinished || failed) return;
      clientDisconnected = true;
      const now = Date.now();
      writeLifecycle('response_client_disconnected', {
        statusCode,
        phase: responsePhase(),
        durationMs: now - startedAt,
            timeToFirstByteMs: firstByteAt === undefined ? undefined : firstByteAt - startedAt,
        idleMs: now - lastActivityAt,
        bytes,
        chunks,
        terminationSource: isLocalShutdown() ? 'local_shutdown' : 'downstream_client',
      });
      upstream?.destroy();
      upstream?.socket?.destroy();
      done();
    });
    sendAttempt();
  });
}

interface BufferedAnthropicResponse {
  statusCode: number;
  statusMessage?: string;
  rawHeaders: string[];
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

/** A compact request can only move to another model before Anthropic starts responding. */
class BufferedAnthropicRequestError extends Error {
  readonly responseStarted: boolean;

  constructor(error: Error, responseStarted: boolean) {
    super(error.message, { cause: error });
    this.name = 'BufferedAnthropicRequestError';
    this.responseStarted = responseStarted;
  }
}

function bufferRawAnthropicRequest(
  req: http.IncomingMessage,
  rawBody: Buffer,
  origin: URL,
  rejectUnauthorized: boolean,
  agent?: https.Agent,
  rewrittenBody = false,
  responseModelOverride?: string,
  anthropicBetaOverride?: string,
): Promise<BufferedAnthropicResponse> {
  return new Promise((resolve, reject) => {
    let responseStarted = false;
    const rejectRequest = (error: Error) => {
      reject(new BufferedAnthropicRequestError(error, responseStarted));
    };
    const upstream = https.request({
      protocol: 'https:',
      hostname: origin.hostname,
      port: origin.port || 443,
      method: req.method,
      path: req.url,
      headers: [
        ...requestHeadersWithoutProxyHeaders(
          req,
          rewrittenBody ? rawBody : undefined,
          true,
          responseModelOverride !== undefined,
          anthropicBetaOverride,
        ),
        'Host',
        origin.host,
      ],
      servername: net.isIP(origin.hostname) ? undefined : origin.hostname,
      rejectUnauthorized,
      agent,
    }, response => {
      responseStarted = true;
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          response.destroy(new Error('Anthropic compact response body too large'));
          return;
        }
        chunks.push(Buffer.from(chunk));
      });
      response.once('end', () => resolve({
        statusCode: response.statusCode ?? 502,
        statusMessage: response.statusMessage,
        rawHeaders: response.rawHeaders,
        headers: response.headers,
        body: Buffer.concat(chunks),
      }));
      response.once('error', rejectRequest);
    });
    upstream.once('error', rejectRequest);
    upstream.end(rawBody);
  });
}

function decodedBufferedAnthropicBody(response: BufferedAnthropicResponse): string {
  const rawEncoding = response.headers['content-encoding'];
  const encoding = (Array.isArray(rawEncoding) ? rawEncoding[0] : rawEncoding)
    ?.trim()
    .toLowerCase();
  const options = { maxOutputLength: MAX_BODY_BYTES };
  const body = !encoding || encoding === 'identity'
    ? response.body
    : encoding === 'gzip'
      ? gunzipSync(response.body, options)
      : encoding === 'br'
        ? brotliDecompressSync(response.body, options)
        : encoding === 'deflate'
          ? inflateSync(response.body, options)
          : undefined;
  if (!body) throw new Error(`Unsupported Anthropic compact response encoding: ${encoding}`);
  return body.toString('utf8');
}

async function writeBufferedAnthropicResponse(
  res: http.ServerResponse,
  response: BufferedAnthropicResponse,
  responseModelOverride?: string,
): Promise<void> {
  let body = response.body;
  let rawHeaders = withoutRawResponseHeader(
    response.rawHeaders,
    HYBRID_NATIVE_STATUS_HEADER,
  );
  const contentType = response.headers['content-type'];
  if (response.statusCode < 400 && responseModelOverride && isString(contentType)) {
    if (contentType.includes('text/event-stream')) {
      const source = new Response(new Uint8Array(body)).body;
      if (source) {
        body = Buffer.from(await new Response(
          source.pipeThrough(anthropicSseModelRewrite(responseModelOverride)),
        ).arrayBuffer());
      }
    } else if (contentType.includes('application/json')) {
      body = rewriteAnthropicJsonResponseModel(body, responseModelOverride);
    }
    rawHeaders = rewrittenResponseHeaders(rawHeaders, body.length);
  }
  res.writeHead(response.statusCode, response.statusMessage, rawHeaders);
  res.end(body);
}

function sendCompactionError(
  res: http.ServerResponse,
  statusCode: number,
  message: string,
  type = 'api_error',
): void {
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    type: 'error',
    error: { type, message },
  }));
}

function handleAnthropicRequestError(res: http.ServerResponse, error: Error): void {
  if (res.headersSent) {
    res.destroy(error);
    return;
  }
  res.writeHead(500, { 'Content-Type': 'text/plain' });
  res.end(error.message);
}

function applyNativeAnthropicEffort(
  request: AnthropicRequest,
  policy: UnsupportedEffortPolicy,
) {
  const npm = '@ai-sdk/anthropic';
  const reasoningMetadata = { upstreamModelId: request.model };
  const capabilities = getClientReasoningCapabilities(
    npm,
    request.model,
    reasoningMetadata,
  );
  const resolution = resolveRequestEffort(
    validatedAnthropicEffortFromRequest(request),
    capabilities,
    policy,
  );
  return {
    request: applyAnthropicRequestEffort(
      request,
      resolution,
      npm,
      request.model,
      reasoningMetadata,
    ),
    diagnostic: effortResolutionDiagnostic(resolution, capabilities),
  };
}

function incomingHeaderValue(
  req: http.IncomingMessage,
  name: string,
): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function anthropicCredentialFingerprint(req: http.IncomingMessage): string | undefined {
  const credential = incomingHeaderValue(req, 'authorization')
    ?? incomingHeaderValue(req, 'x-api-key');
  return credential
    ? createHash('sha256').update(credential).digest('hex')
    : undefined;
}

function jsonIdentityValue(
  value: AnthropicRequest['system'] | AnthropicRequest['tools'],
): JsonValue | undefined {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function anthropicCompactionIdentity(
  req: http.IncomingMessage,
  request: AnthropicRequest,
  modelId: string,
  endpoint: string,
  sessionId: string,
  agentId?: string,
): AnthropicCompactionIdentity {
  return {
    sessionId,
    agentId,
    modelId,
    effort: anthropicEffortFromRequest(request),
    endpoint,
    accountId: extractClaudeAccountUuid(request) ?? anthropicCredentialFingerprint(req),
    system: jsonIdentityValue(request.system),
    tools: jsonIdentityValue(request.tools),
  };
}

type AnthropicCheckpointRestore = {
  request: AnthropicRequest;
  status?: 'portable' | 'restored' | 'corrupt-fallback';
};

function restoreAnthropicCompactionCheckpoint(context: {
  req: http.IncomingMessage;
  request: AnthropicRequest;
  endpoint: string;
  sessionId?: string;
  agentId?: string;
}): AnthropicCheckpointRestore {
  const envelope = anthropicCompactionEnvelopeInRequest(context.request);
  if (!envelope) return { request: context.request };
  if (!context.sessionId) {
    return { request: stripThinkingAfterPortableCompaction(context.request), status: 'portable' };
  }
  const loaded = loadAnthropicCompactionCheckpoint({
    directory: getAnthropicCompactionCheckpointsPath(),
    identity: anthropicCompactionIdentity(
      context.req,
      context.request,
      context.request.model,
      context.endpoint,
      context.sessionId,
      context.agentId,
    ),
    summary: envelope.summary,
  });
  if (loaded.status === 'found') {
    const hydrated = hydrateAnthropicCompactionRequest(
      context.request,
      loaded.checkpoint.rawBlock,
      loaded.checkpoint.summaryHash,
    );
    if (hydrated) return { request: hydrated, status: 'restored' };
  }
  return {
    request: stripThinkingAfterPortableCompaction(context.request),
    status: loaded.status === 'corrupt' ? 'corrupt-fallback' : 'portable',
  };
}

function clientReadableCompactionResponse(
  response: BufferedAnthropicResponse,
  parsed: AnthropicServerCompactionResult,
  responseModel: string,
): BufferedAnthropicResponse {
  if (!parsed.block) return response;
  const contentTypeHeader = response.headers['content-type'];
  const contentType = Array.isArray(contentTypeHeader) ? contentTypeHeader[0] : contentTypeHeader;
  const body = Buffer.from(claudeCodeCompactionResponseBody(
    decodedBufferedAnthropicBody(response),
    contentType,
    parsed.summary,
    responseModel,
  ));
  return {
    ...response,
    body,
    rawHeaders: rewrittenResponseHeaders(response.rawHeaders, body.length),
  };
}

function cancelDualCompactionQuietly(
  reservation: ReturnType<typeof beginDualCompaction> | undefined,
): void {
  if (!reservation) return;
  try { cancelDualCompaction(reservation); } catch { /* stale journals are cleaned on reload */ }
}

class BufferedCompactionError extends Error {
  readonly response: BufferedAnthropicResponse;
  readonly errorCode?: string;
  readonly errorType?: string;

  constructor(response: BufferedAnthropicResponse) {
    super(`Readable compaction failed (HTTP ${response.statusCode})`);
    this.name = 'BufferedCompactionError';
    this.response = response;
    try {
      const parsed: JsonValue = JSON.parse(decodedBufferedAnthropicBody(response));
      const root = isObject(parsed) && !Array.isArray(parsed) ? parsed : {};
      const nested = isObject(root.error) && !Array.isArray(root.error) ? root.error : root;
      this.errorCode = isString(nested.code) ? nested.code : undefined;
      this.errorType = isString(nested.type) ? nested.type : undefined;
    } catch { /* an untyped failure must not trigger a different paid model */ }
  }
}

function readableCompactionFallbackEligible(
  error: BufferedCompactionError | AnthropicServerCompactionError,
): boolean {
  return isCompactionFallbackError(
    error instanceof BufferedCompactionError ? error.response.statusCode : undefined,
    [error.errorCode, error.errorType],
  );
}

interface ReadableCompactionResult {
  response: BufferedAnthropicResponse;
  summary: string;
  block?: JsonObject;
  request: AnthropicRequest;
  modelId: string;
  effortDiagnostic?: string;
}

async function handleHybridClaudeCompaction(context: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  request: AnthropicRequest;
  activeModelId: string;
  adapter: ProxyHandle | null;
  launchTicket?: string;
  claudeSessionId?: string;
  claudeAgentId?: string;
  anthropicOrigin: URL;
  anthropicRejectUnauthorized: boolean;
  anthropicAgent?: https.Agent;
  effortPolicy: UnsupportedEffortPolicy;
  nativeAnthropicRoute: boolean;
  inferenceLogPath?: string;
  requestId?: string;
  reportEffortDiagnostic: (diagnostic: string | undefined) => string | undefined;
  compactionModeForLaunchTicket?: HttpProxyOptions['compactionModeForLaunchTicket'];
}): Promise<boolean> {
  const mode = context.compactionModeForLaunchTicket?.(context.launchTicket);
  if (!mode || !isClaudeCodeCompactRequest(context.request)
    || mode === 'openai-locked' && !context.nativeAnthropicRoute) return false;
  if (mode === 'openai-locked') {
    sendCompactionError(
      context.res,
      400,
      'This session uses OpenAI native compaction. Please switch to Sol, Terra, or Luna before running /compact.',
      'invalid_request_error',
    );
    return true;
  }

  const policy = resolveCompactionPolicy(context.activeModelId);
  if (!policy) {
    sendCompactionError(
      context.res,
      400,
      `Hybrid compaction has no policy for active model ${context.activeModelId}`,
      'invalid_request_error',
    );
    return true;
  }

  const responseModel = context.request.model;
  const frozenRequest = stripOpenAiPrivateStateForAnthropic(context.request);
  const cursorInput = dualCompactionCursorFromAnthropicRequest(frozenRequest);
  const sessionId = context.claudeSessionId;
  const anthropicEndpoint = new URL(context.req.url ?? '/', context.anthropicOrigin).toString();
  const createReadable = async (): Promise<ReadableCompactionResult> => {
    let lastFailure: Error | undefined;
    for (const [index, candidate] of policy.readable.entries()) {
      const modelId = COMPACTION_MODEL_IDS[candidate];
      const prepared = applyNativeAnthropicEffort(
        { ...frozenRequest, model: modelId },
        context.effortPolicy,
      );
      let readableRequest = prepareAnthropicServerCompactionRequest(prepared.request);
      if (sessionId) {
        readableRequest = restoreAnthropicCompactionCheckpoint({
          req: context.req,
          request: readableRequest,
          endpoint: anthropicEndpoint,
          sessionId,
          agentId: context.claudeAgentId,
        }).request;
      }
      const readableBeta = resolveCapabilityBetaTokens({
        url: new URL(context.req.url ?? '/', context.anthropicOrigin).toString(),
        body: readableRequest,
        clientBeta: [
          ...normalizeBetaTokens(context.req.headers[ANTHROPIC_BETA_HEADER]),
          CONTEXT_1M_BETA,
          ANTHROPIC_SERVER_COMPACTION_BETA,
        ],
        requestedModelId: `${modelId}[1m]`,
        advertisedModelId: `${modelId}[1m]`,
        advertisedContextWindow: resolveContextWindow(modelId),
      }).join(',');
      const traceId = context.requestId ? `${context.requestId}:compact:${index}` : undefined;
      const startedAt = Date.now();
      if (traceId && context.inferenceLogPath) {
        writeInferenceRequestLog(context.inferenceLogPath, {
          requestId: traceId,
          claudeSessionId: sessionId,
          modelId,
          effort: anthropicEffortFromRequest(readableRequest),
          provider: 'anthropic',
          route: 'passthrough',
          stream: Boolean(readableRequest.stream),
        });
      }
      let response: BufferedAnthropicResponse;
      try {
        response = await bufferRawAnthropicRequest(
          context.req,
          Buffer.from(JSON.stringify(readableRequest)),
          context.anthropicOrigin,
          context.anthropicRejectUnauthorized,
          context.anthropicAgent,
          true,
          responseModel,
          readableBeta,
        );
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        if (traceId && context.inferenceLogPath) {
          writeInferenceResponseLifecycleLog(context.inferenceLogPath, {
            event: 'response_failed',
            requestId: traceId,
            claudeSessionId: sessionId,
            modelId,
            provider: 'anthropic',
            route: 'passthrough',
            durationMs: Date.now() - startedAt,
            errorType: nodeErrorCode(failure),
          });
        }
        lastFailure = failure;
        if (failure instanceof BufferedAnthropicRequestError
          && !failure.responseStarted
          && index + 1 < policy.readable.length) continue;
        throw failure;
      }
      if (traceId && context.inferenceLogPath) {
        const contentTypeHeader = response.headers['content-type'];
        const contentType = Array.isArray(contentTypeHeader)
          ? contentTypeHeader[0]
          : contentTypeHeader;
        const usage = anthropicCompactionUsage(
          decodedBufferedAnthropicBody(response),
          contentType,
        );
        if (usage) {
          writeInferenceResponseLifecycleLog(context.inferenceLogPath, {
            event: 'response_usage',
            requestId: traceId,
            claudeSessionId: sessionId,
            modelId,
            provider: 'anthropic',
            route: 'passthrough',
            usageStage: 'message_delta',
            ...usage,
          });
        }
        writeInferenceResponseLifecycleLog(context.inferenceLogPath, {
          event: response.statusCode >= 400 ? 'response_failed' : 'response_completed',
          requestId: traceId,
          claudeSessionId: sessionId,
          modelId,
          provider: 'anthropic',
          route: 'passthrough',
          statusCode: response.statusCode,
          durationMs: Date.now() - startedAt,
        });
      }
      if (response.statusCode >= 400) {
        const failure = new BufferedCompactionError(response);
        lastFailure = failure;
        if (index + 1 < policy.readable.length
          && readableCompactionFallbackEligible(failure)) continue;
        throw failure;
      }
      try {
        const contentTypeHeader = response.headers['content-type'];
        const contentType = Array.isArray(contentTypeHeader)
          ? contentTypeHeader[0]
          : contentTypeHeader;
        const parsed = parseAnthropicServerCompactionResponse(
          decodedBufferedAnthropicBody(response),
          contentType,
        );
        return {
          response: clientReadableCompactionResponse(response, parsed, responseModel),
          summary: parsed.summary,
          block: parsed.block,
          request: readableRequest,
          modelId,
          effortDiagnostic: prepared.diagnostic,
        };
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        lastFailure = error;
        if (index + 1 < policy.readable.length
          && error instanceof AnthropicServerCompactionError
          && readableCompactionFallbackEligible(error)) continue;
        throw error;
      }
    }
    throw lastFailure ?? new Error('Readable compaction has no configured model');
  };

  let nativeStatus = mode === 'hybrid'
    ? sessionId ? 'unavailable' : 'session-unavailable'
    : 'not-requested';
  let reservation: ReturnType<typeof beginDualCompaction> | undefined;
  const createNative = () => context.adapter!.compactForHybrid!({
    body: frozenRequest,
    activeModelId: context.activeModelId,
    launchTicket: context.launchTicket,
    claudeSessionId: sessionId,
    claudeAgentId: context.claudeAgentId,
  });

  try {
    let readable: ReadableCompactionResult;
    try {
      readable = await createReadable();
    } catch (error) {
      if (error instanceof EffortResolutionError) {
        sendCompactionError(context.res, error.statusCode, error.message, 'invalid_request_error');
      } else if (error instanceof BufferedCompactionError) {
        await writeBufferedAnthropicResponse(context.res, error.response, responseModel);
      } else {
        sendCompactionError(
          context.res,
          502,
          `Anthropic readable compaction failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      return true;
    }

    const reported = context.reportEffortDiagnostic(readable.effortDiagnostic);
    if (reported) context.res.setHeader(EFFORT_RESOLUTION_HEADER, reported);

    let anthropicStatus = readable.block
      ? sessionId ? 'checkpoint-unavailable' : 'session-unavailable'
      : 'readable-fallback';
    if (readable.block && sessionId) {
      try {
        saveAnthropicCompactionCheckpoint({
          directory: getAnthropicCompactionCheckpointsPath(),
          identity: anthropicCompactionIdentity(
            context.req,
            readable.request,
            readable.modelId,
            anthropicEndpoint,
            sessionId,
            context.claudeAgentId,
          ),
          summary: readable.summary,
          cursor: cursorInput,
          rawBlock: readable.block,
        });
        anthropicStatus = 'stored';
      } catch {
        anthropicStatus = 'checkpoint-failed';
      }
    }
    context.res.setHeader(ANTHROPIC_COMPACTION_STATUS_HEADER, anthropicStatus);

    if (mode === 'hybrid' && sessionId && context.adapter?.compactForHybrid) {
      try {
        reservation = beginDualCompaction({
          directory: getResponsesCheckpointsPath(),
          sessionId,
          agentId: context.claudeAgentId,
          cursorInput,
        });
      } catch {
        nativeStatus = 'checkpoint-unavailable';
      }
    }

    if (mode === 'hybrid' && reservation && sessionId) {
      try {
        const native = await createNative();
        await runDualCompaction({
          directory: getResponsesCheckpointsPath(),
          checkpointKey: native.checkpoint.key,
          sessionId,
          agentId: context.claudeAgentId,
          cursorInput,
          reservation,
          createReadable: () => Promise.resolve({ summary: readable.summary, value: undefined }),
          createNative: () => Promise.resolve(native),
        });
        reservation = undefined;
        nativeStatus = 'paired';
      } catch {
        cancelDualCompactionQuietly(reservation);
        reservation = undefined;
        nativeStatus = 'compaction-failed';
      }
    }

    if (mode === 'hybrid') context.res.setHeader(HYBRID_NATIVE_STATUS_HEADER, nativeStatus);
    await writeBufferedAnthropicResponse(context.res, readable.response, responseModel);
  } catch (error) {
    cancelDualCompactionQuietly(reservation);
    reservation = undefined;
    if (error instanceof BufferedCompactionError) {
      await writeBufferedAnthropicResponse(context.res, error.response, responseModel);
    } else {
      sendCompactionError(
        context.res,
        503,
        `Hybrid compaction did not commit: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } finally {
    cancelDualCompactionQuietly(reservation);
  }
  return true;
}

function forwardToAdapter(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  rawBody: Buffer,
  adapter: ProxyHandle,
  adapterRequest: typeof http.request = http.request,
  adapterAgent?: http.Agent,
  lifecycle?: {
    logPath: string;
    requestId: string;
    claudeSessionId?: string;
    modelId: string;
    provider: string;
    progressIntervalMs: number;
  },
  isLocalShutdown: () => boolean = () => false,
  launchTicket?: string,
  shutdownSignal?: AbortSignal,
  routeHandoffToken?: string,
): Promise<void> {
  if (adapterRequest === http.request) {
    return forwardToAdapterWithFetch(
      req,
      res,
      rawBody,
      adapter,
      lifecycle,
      isLocalShutdown,
      launchTicket,
      shutdownSignal,
      routeHandoffToken,
    );
  }
  return new Promise(resolve => {
    const startedAt = Date.now();
    let lastActivityAt = startedAt;
    let headersReceived = false;
    let firstByteAt: number | undefined;
    let statusCode: number | undefined;
    let bytes = 0;
    let chunks = 0;
    let adapterEnded = false;
    let failed = false;
    let clientDisconnected = false;
    let adapterResponse: http.IncomingMessage | undefined;
    let upstream: http.ClientRequest | undefined;

    const writeLifecycle = (
      event: Parameters<typeof writeInferenceResponseLifecycleLog>[1]['event'],
      extra: Partial<Parameters<typeof writeInferenceResponseLifecycleLog>[1]> = {},
    ) => {
      if (!lifecycle) return;
      writeInferenceResponseLifecycleLog(lifecycle.logPath, {
        event,
        requestId: lifecycle.requestId,
        claudeSessionId: lifecycle.claudeSessionId,
        modelId: lifecycle.modelId,
        provider: lifecycle.provider,
        route: 'translated',
        ...extra,
      });
    };
    const responsePhase = (): InferenceResponsePhase => {
      if (!headersReceived) return 'waiting_for_headers';
      if (firstByteAt === undefined) return 'waiting_for_first_byte';
      return adapterEnded ? 'delivering' : 'streaming';
    };
    const progressTimer = lifecycle
      ? setInterval(() => {
          const now = Date.now();
          writeLifecycle('response_progress', {
            statusCode,
            phase: responsePhase(),
            durationMs: now - startedAt,
            timeToFirstByteMs: firstByteAt === undefined ? undefined : firstByteAt - startedAt,
            idleMs: now - lastActivityAt,
            bytes,
            chunks,
          });
        }, lifecycle.progressIntervalMs)
      : undefined;
    progressTimer?.unref();
    const stopProgress = () => {
      if (progressTimer) clearInterval(progressTimer);
    };

    res.once('finish', () => {
      stopProgress();
      if (failed || clientDisconnected) return;
      const now = Date.now();
      writeLifecycle('response_completed', {
        statusCode,
        durationMs: now - startedAt,
            timeToFirstByteMs: firstByteAt === undefined ? undefined : firstByteAt - startedAt,
        bytes,
        chunks,
      });
    });
    res.once('close', () => {
      stopProgress();
      if (res.writableFinished || failed) return;
      clientDisconnected = true;
      const now = Date.now();
      writeLifecycle('response_client_disconnected', {
        statusCode,
        phase: responsePhase(),
        durationMs: now - startedAt,
            timeToFirstByteMs: firstByteAt === undefined ? undefined : firstByteAt - startedAt,
        idleMs: now - lastActivityAt,
        bytes,
        chunks,
        terminationSource: isLocalShutdown() ? 'local_shutdown' : 'downstream_client',
      });
      adapterResponse?.destroy();
      upstream?.destroy();
      upstream?.socket?.destroy();
      resolve();
    });

    const failAdapterRequest = (
      err: Error,
      failureSource: InferenceFailureSource,
    ) => {
      if (clientDisconnected) {
        resolve();
        return;
      }
      if (headersReceived || failed) return;
      failed = true;
      stopProgress();
      const now = Date.now();
      writeLifecycle('response_failed', {
        statusCode: 502,
        phase: responsePhase(),
        durationMs: now - startedAt,
        idleMs: now - lastActivityAt,
        bytes,
        chunks,
        errorType: err.name,
        errorCode: nodeErrorCode(err),
        failureSource,
        terminationSource: 'upstream_failure',
      });
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end(`Relay adapter unreachable: ${err.message}`);
      resolve();
    };

    upstream = adapterRequest({
      hostname: '127.0.0.1',
      port: adapter.port,
      method: 'POST',
      path: req.url,
      agent: adapterAgent,
      headers: adapterNodeHeaders(
        req,
        adapter.token,
        rawBody.length,
        lifecycle?.requestId,
        launchTicket,
        routeHandoffToken,
      ),
    }, upstreamRes => {
      adapterResponse = upstreamRes;
      headersReceived = true;
      statusCode = upstreamRes.statusCode ?? 502;
      lastActivityAt = Date.now();
      upstreamRes.on('data', (chunk: Buffer) => {
        const now = Date.now();
        if (firstByteAt === undefined) {
          firstByteAt = now;
          writeLifecycle('response_started', {
            statusCode,
            durationMs: now - startedAt,
            timeToFirstByteMs: now - startedAt,
          });
        }
        lastActivityAt = now;
        bytes += chunk.length;
        chunks += 1;
      });
      copyResponse(upstreamRes, res, undefined, lifecycle
        ? usage => writeLifecycle('response_usage', usage)
        : undefined);
      const failAdapterResponse = (
        err: Error,
        failureSource: InferenceFailureSource,
      ) => {
        if (clientDisconnected) {
          resolve();
          return;
        }
        if (adapterEnded || failed) return;
        failed = true;
        stopProgress();
        const now = Date.now();
        writeLifecycle('response_failed', {
          statusCode,
          phase: responsePhase(),
          durationMs: now - startedAt,
            timeToFirstByteMs: firstByteAt === undefined ? undefined : firstByteAt - startedAt,
          idleMs: now - lastActivityAt,
          bytes,
          chunks,
          errorType: err.name,
          errorCode: nodeErrorCode(err),
          failureSource,
          terminationSource: 'upstream_failure',
        });
        if (!res.writableEnded) res.destroy(err);
        resolve();
      };
      upstreamRes.once('end', () => {
        adapterEnded = true;
        lastActivityAt = Date.now();
        resolve();
      });
      upstreamRes.once('error', err => failAdapterResponse(err, 'adapter_response_error'));
      upstreamRes.once('aborted', () => failAdapterResponse(
        new Error('Relay adapter response aborted'),
        'adapter_response_aborted',
      ));
      upstreamRes.once('close', () => {
        if (!upstreamRes.complete) {
          failAdapterResponse(
            new Error('Relay adapter response closed before completion'),
            'adapter_response_close',
          );
        }
      });
    });
    upstream.once('error', err => failAdapterRequest(err, 'adapter_request_error'));
    upstream.once('close', () => {
      if (!headersReceived && !failed) {
        failAdapterRequest(
          new Error('Relay adapter connection closed before a response'),
          'adapter_request_close',
        );
      }
    });
    upstream.end(rawBody);
  });
}

async function forwardToAdapterWithFetch(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  rawBody: Buffer,
  adapter: ProxyHandle,
  lifecycle: {
    logPath: string;
    requestId: string;
    claudeSessionId?: string;
    modelId: string;
    provider: string;
    progressIntervalMs: number;
  } | undefined,
  isLocalShutdown: () => boolean,
  launchTicket?: string,
  shutdownSignal?: AbortSignal,
  routeHandoffToken?: string,
): Promise<void> {
  const startedAt = Date.now();
  let lastActivityAt = startedAt;
  let firstByteAt: number | undefined;
  let statusCode: number | undefined;
  let bytes = 0;
  let chunks = 0;
  let failed = false;
  let clientDisconnected = false;
  const isClientDisconnected = () => clientDisconnected;
  const abort = new AbortController();
  const writeLifecycle = (
    event: Parameters<typeof writeInferenceResponseLifecycleLog>[1]['event'],
    extra: Partial<Parameters<typeof writeInferenceResponseLifecycleLog>[1]> = {},
  ) => {
    if (!lifecycle) return;
    writeInferenceResponseLifecycleLog(lifecycle.logPath, {
      event,
      requestId: lifecycle.requestId,
      claudeSessionId: lifecycle.claudeSessionId,
      modelId: lifecycle.modelId,
      provider: lifecycle.provider,
      route: 'translated',
      ...extra,
    });
  };
  const responsePhase = (): InferenceResponsePhase => {
    if (statusCode === undefined) return 'waiting_for_headers';
    if (firstByteAt === undefined) return 'waiting_for_first_byte';
    return 'streaming';
  };
  const progressTimer = lifecycle
    ? setInterval(() => {
        const now = Date.now();
        writeLifecycle('response_progress', {
          statusCode,
          phase: responsePhase(),
          durationMs: now - startedAt,
            timeToFirstByteMs: firstByteAt === undefined ? undefined : firstByteAt - startedAt,
          idleMs: now - lastActivityAt,
          bytes,
          chunks,
        });
      }, lifecycle.progressIntervalMs)
    : undefined;
  progressTimer?.unref();
  const stopProgress = () => {
    if (progressTimer) clearInterval(progressTimer);
  };

  res.once('finish', () => {
    stopProgress();
    if (failed || clientDisconnected) return;
    const now = Date.now();
    writeLifecycle('response_completed', {
      statusCode,
      durationMs: now - startedAt,
            timeToFirstByteMs: firstByteAt === undefined ? undefined : firstByteAt - startedAt,
      bytes,
      chunks,
    });
  });
  const disconnect = (terminationSource: 'local_shutdown' | 'downstream_client') => {
    stopProgress();
    if (res.writableFinished || failed || clientDisconnected) return;
    clientDisconnected = true;
    const now = Date.now();
    writeLifecycle('response_client_disconnected', {
      statusCode,
      phase: responsePhase(),
      durationMs: now - startedAt,
            timeToFirstByteMs: firstByteAt === undefined ? undefined : firstByteAt - startedAt,
      idleMs: now - lastActivityAt,
      bytes,
      chunks,
      terminationSource,
    });
    abort.abort(new Error('Client disconnected'));
  };
  const onShutdown = () => disconnect('local_shutdown');
  shutdownSignal?.addEventListener('abort', onShutdown, { once: true });
  res.once('close', () => disconnect(
    isLocalShutdown() ? 'local_shutdown' : 'downstream_client',
  ));

  try {
    const response = await fetch(`http://127.0.0.1:${adapter.port}${req.url ?? '/'}`, {
      method: 'POST',
      headers: adapterFetchHeaders(
        req,
        adapter.token,
        lifecycle?.requestId,
        launchTicket,
        routeHandoffToken,
      ),
      body: new Uint8Array(rawBody),
      signal: abort.signal,
    });
    if (isClientDisconnected()) return;
    statusCode = response.status;
    lastActivityAt = Date.now();
    const responseHeaders = Object.fromEntries(response.headers);
    res.writeHead(response.status, response.statusText, responseHeaders);
    const captureUsage = lifecycle
      && response.headers.get('content-type')?.includes('text/event-stream')
      ? createResponseUsageCapture(usage => writeLifecycle('response_usage', usage))
      : undefined;
    if (response.body) {
      for await (const value of response.body) {
        const chunk = Buffer.from(value);
        const now = Date.now();
        if (firstByteAt === undefined) {
          firstByteAt = now;
          writeLifecycle('response_started', {
            statusCode,
            durationMs: now - startedAt,
            timeToFirstByteMs: now - startedAt,
          });
        }
        lastActivityAt = now;
        bytes += chunk.length;
        chunks += 1;
        captureUsage?.(chunk);
        if (!res.write(chunk)) {
          await new Promise<void>(resolve => res.once('drain', resolve));
        }
      }
    }
    if (!res.writableEnded) res.end();
  } catch (error) {
    if (isClientDisconnected() || abort.signal.aborted) return;
    failed = true;
    stopProgress();
    const err = error instanceof Error ? error : new Error(String(error));
    const now = Date.now();
    writeLifecycle('response_failed', {
      statusCode: statusCode ?? 502,
      phase: responsePhase(),
      durationMs: now - startedAt,
            timeToFirstByteMs: firstByteAt === undefined ? undefined : firstByteAt - startedAt,
      idleMs: now - lastActivityAt,
      bytes,
      chunks,
      errorType: err.name,
      errorCode: nodeErrorCode(err),
      failureSource: statusCode === undefined ? 'adapter_request_error' : 'adapter_response_error',
      terminationSource: 'upstream_failure',
    });
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end(`Relay adapter unreachable: ${err.message}`);
    } else if (!res.writableEnded) {
      res.destroy();
    }
  } finally {
    shutdownSignal?.removeEventListener('abort', onShutdown);
    stopProgress();
  }
}

function forwardPlainHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
  let target: URL;
  try {
    target = new URL(req.url ?? '');
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('HTTP proxy requests must use an absolute URL');
    return;
  }
  const transport = target.protocol === 'https:' ? https : http;
  const upstream = transport.request({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || undefined,
    method: req.method,
    path: `${target.pathname}${target.search}`,
    headers: requestHeadersWithoutProxyHeaders(req),
  }, upstreamRes => copyResponse(upstreamRes, res));
  upstream.on('error', err => {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end(`Proxy upstream unreachable: ${err.message}`);
  });
  req.pipe(upstream);
}

interface HttpProxyCatalogState {
  routesById: ReadonlyMap<string, ProxyRoute>;
  reservedModelIds: ReadonlySet<string>;
  unavailableAliasReasons: ReadonlyMap<string, string>;
  modelIds: string[];
  models: Array<{ id: string; name: string; contextWindow?: number }>;
}

function lookupHttpProxyRoute(
  catalog: HttpProxyCatalogState,
  id: string,
): ProxyRoute | undefined {
  const route = catalog.routesById.get(normalizeRouteLookupId(id));
  if (route) return route;
  const aliasId = proxyModelAliasLookupId(id);
  return catalog.reservedModelIds.has(aliasId)
    ? catalog.routesById.get(aliasId)
    : undefined;
}

function handleEndpointModelRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  catalog: HttpProxyCatalogState,
): boolean {
  if (req.method !== 'GET') return false;
  if (pathname === '/v1/models') {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(formatAnthropicModelList(catalog.models)));
    return true;
  }
  if (!pathname.startsWith('/v1/models/')) return false;

  req.resume();
  let modelId: string | undefined;
  try {
    modelId = decodeURIComponent(pathname.slice('/v1/models/'.length));
  } catch {
    // Invalid path encoding cannot identify a catalog model.
  }
  const model = modelId === undefined
    ? undefined
    : catalog.models.find(entry =>
        normalizeRouteLookupId(entry.id) === normalizeRouteLookupId(modelId),
      );
  if (!model) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      type: 'error',
      error: { type: 'not_found_error', message: `Model '${modelId ?? ''}' not found` },
    }));
    return true;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(formatAnthropicModelEntry(
    model.id,
    model.name,
    model.contextWindow,
  )));
  return true;
}

function createHttpProxyCatalogState(
  routes: ProxyRoute[],
  modelAliases: ProxyModelAlias[] = [],
  additionalReservedModelIds: string[] = [],
): HttpProxyCatalogState {
  const routesById = new Map(
    routes.map(route => [normalizeRouteLookupId(route.aliasId), route] as const),
  );
  const reservedModelIds = new Set(
    additionalReservedModelIds.map(proxyModelAliasLookupId),
  );
  const unavailableAliasReasons = new Map<string, string>();
  const activeAliasNames: string[] = [];

  for (const alias of modelAliases) {
    const lookupNames = proxyModelAliasLookupNames(alias);
    for (const lookupName of lookupNames) reservedModelIds.add(lookupName);
    if (alias.unavailableReason !== undefined) {
      for (const lookupName of lookupNames) {
        unavailableAliasReasons.set(lookupName, alias.unavailableReason);
      }
      continue;
    }
    if (alias.routeId === undefined) continue;
    const route = routesById.get(normalizeRouteLookupId(alias.routeId));
    if (!route) continue;
    routesById.set(proxyModelAliasLookupId(alias.name), route);
    activeAliasNames.push(alias.name);
  }

  const modelIds = [...activeAliasNames, ...routes.map(route => route.aliasId)];
  return {
    routesById,
    reservedModelIds,
    unavailableAliasReasons,
    modelIds,
    models: modelIds.map(id => {
      const route = routesById.get(normalizeRouteLookupId(id));
      const model: ModelDisplayEntry = {
        id,
        name: route?.displayName ?? id,
      };
      if (route?.contextWindow !== undefined) model.contextWindow = route.contextWindow;
      return model;
    }),
  };
}

async function createHttpProxyAdapter(options: HttpProxyOptions): Promise<{
  adapter: ProxyHandle | null;
  ownsAdapter: boolean;
}> {
  const ownsAdapter = options.adapterHandle === undefined;
  let adapter: ProxyHandle | null = options.adapterHandle ?? null;
  if (options.routes.length > 0) {
    adapter ??= await startProxyCatalog(
      options.routes,
      options.routes[0]!.aliasId,
      options.debug,
      options.inferenceLogPath,
      options.debugLogPath,
      options.webSocketDiagnosticsLogPath,
      options.modelAliases,
      options.resolveRouteForRequest,
      0,
      options.optimizeAdapterRequest,
      options.shouldLogWebSocketDiagnostic,
      {
        effortPolicy: options.effortPolicy,
        allowDefaultRouteFallback: false,
      },
    );
  }
  return { adapter, ownsAdapter };
}

interface FinalizedHttpProxyContext {
  options: HttpProxyOptions;
  address: AddressInfo;
  certificates?: ReturnType<typeof ensureHttpProxyCertificates>;
  getCatalog: () => HttpProxyCatalogState;
  setCatalog: (catalog: HttpProxyCatalogState) => void;
  adapter: ProxyHandle | null;
  ownsAdapter: boolean;
  rolling: ReturnType<typeof createHybridRollingCoordinator>;
  shutdownController: AbortController;
  markShuttingDown: () => void;
  sockets: Set<Socket>;
  proxyServer: http.Server;
  mitmServer?: https.Server;
  anthropicAgent?: https.Agent;
}

function finalizedHttpProxyHandle(context: FinalizedHttpProxyContext): HttpProxyHandle {
  return {
    host: context.options.host ?? '127.0.0.1',
    port: context.address.port,
    caCertPath: context.certificates?.caCertPath ?? '',
    get modelIds() {
      return context.getCatalog().modelIds;
    },
    supportsNativeCompactionModel: modelId => {
      const route = lookupHttpProxyRoute(context.getCatalog(), modelId);
      return route !== undefined && supportsOpenAiNativeCompactionRoute(route);
    },
    resolveNativeCompactionIdentity: (modelId, launchTicket, requestedEffort) => (
      context.adapter?.resolveNativeCompactionIdentity?.(modelId, launchTicket, requestedEffort)
        ?? Promise.resolve(undefined)
    ),
    inferenceLogPath: context.options.inferenceLogPath,
    webSocketDiagnosticsLogPath: context.options.webSocketDiagnosticsLogPath,
    waitForHybridCheckpoint: context.rolling.wait,
    hybridRollingCheckpoints: context.rolling.snapshot,
    replaceCatalog: (nextRoutes, nextDefaultAliasId, nextModelAliases, nextReservedModelIds) => {
      const nextCatalog = createHttpProxyCatalogState(
        nextRoutes,
        nextModelAliases,
        nextReservedModelIds,
      );
      if ((context.adapter === null) !== (nextRoutes.length === 0)) {
        throw new Error('Changing between passthrough-only and translated proxy mode requires a restart');
      }
      // Update the adapter before publishing the matching outer routing snapshot.
      context.adapter?.replaceCatalog(nextRoutes, nextDefaultAliasId, nextModelAliases);
      context.setCatalog(nextCatalog);
    },
    close: async () => {
      context.markShuttingDown();
      context.shutdownController.abort(new Error('Local proxy shutdown'));
      for (const socket of context.sockets) socket.destroy();
      await new Promise<void>(resolve => context.proxyServer.close(() => resolve()));
      const mitmServer = context.mitmServer;
      if (mitmServer) {
        await new Promise<void>(resolve => mitmServer.close(() => resolve()));
      }
      context.anthropicAgent?.destroy();
      if (context.ownsAdapter) await context.adapter?.close();
    },
  };
}

export async function startHttpProxy(options: HttpProxyOptions): Promise<HttpProxyHandle> {
  const reportEffortDiagnostic = createEffortDiagnosticReporter();
  const certificates = options.endpointMode ? undefined : ensureHttpProxyCertificates();
  let catalog = createHttpProxyCatalogState(options.routes, options.modelAliases, options.reservedModelIds);
  const anthropicOrigin = new URL(options.anthropicOrigin ?? 'https://api.anthropic.com');
  const anthropicProxyUrl = outboundProxyUrlForTarget(anthropicOrigin.href);
  let anthropicAgent: https.Agent | undefined;
  const { adapter, ownsAdapter } = await createHttpProxyAdapter(options);
  const adapterAgent = adapter ? new http.Agent({ keepAlive: true }) : undefined;
  const rolling = createHybridRollingCoordinator(adapter);
  let shuttingDown = false;
  const shutdownController = new AbortController();
  const launchTicketsByClient = new Map<string, string>();

  const handleAnthropicRequest = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    endpointLaunchTicket?: string,
  ): Promise<void> => {
    options.onMitmResponse?.(res);
    const requestCatalog = catalog;
    // Bun's node:https compatibility layer does not always turn an inbound
    // `Connection: close` into a full TLS close after ServerResponse finishes.
    // Honor the HTTP/1.1 contract explicitly so completed Claude requests do
    // not retain half-open MITM sockets.
    if (req.headers.connection?.toLowerCase().includes('close')) {
      res.shouldKeepAlive = false;
      res.once('finish', () => {
        if (!req.socket.destroyed) req.socket.end();
      });
    }
    let rawBody: Buffer;
    try {
      rawBody = await readRawBody(req);
    } catch (err) {
      res.writeHead(413, { 'Content-Type': 'text/plain' });
      res.end(err instanceof Error ? err.message : String(err));
      return;
    }

    const messagesEndpoint = anthropicMessagesEndpoint(req.url);
    if (req.method === 'POST' && messagesEndpoint) {
      const requestId = randomUUID();
      const launchTicket = endpointLaunchTicket
        ?? launchTicketsByClient.get(socketIdentity(req.socket));
      let parsed: (AnthropicRequest & JsonObject) | null = null;
      let route: ProxyRoute | undefined;
      let adapterBody = rawBody;
      const contentEncoding = (Array.isArray(req.headers['content-encoding'])
        ? req.headers['content-encoding'].join(',')
        : req.headers['content-encoding'] ?? '').trim().toLowerCase();
      const encodedRequestBody = contentEncoding !== '' && contentEncoding !== 'identity';
      try {
        const decodedBody = decodeRequestBody(rawBody, req.headers['content-encoding']);
        const request: JsonValue = JSON.parse(decodedBody);
        if (!isAnthropicRequest(request)) throw new Error('Invalid Anthropic request body');
        parsed = request;
        if (encodedRequestBody) adapterBody = Buffer.from(decodedBody);
        route = lookupHttpProxyRoute(requestCatalog, request.model);
      } catch {
        if (options.endpointMode || encodedRequestBody) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: encodedRequestBody
                ? 'Unable to inspect compressed request body'
                : 'Invalid Anthropic request body',
            },
          }));
          return;
        }
      }
      const claudeSessionIdHeader = Array.isArray(req.headers['x-claude-code-session-id'])
        ? req.headers['x-claude-code-session-id'][0]
        : req.headers['x-claude-code-session-id'];
      const claudeAgentIdHeader = Array.isArray(req.headers['x-claude-code-agent-id'])
        ? req.headers['x-claude-code-agent-id'][0]
        : req.headers['x-claude-code-agent-id'];
      const claudeSessionId = parsed
        ? extractClaudeSessionId(parsed, claudeSessionIdHeader)
        : undefined;
      const requestedModel = isString(parsed?.model) ? parsed.model : undefined;
      const unresolvedRoutedModel = !route && requestedModel !== undefined && (
        normalizeRouteLookupId(requestedModel).startsWith(HTTP_PROXY_MODEL_PREFIX)
        || requestCatalog.reservedModelIds.has(proxyModelAliasLookupId(requestedModel))
      );

      if (unresolvedRoutedModel) {
        const message = routeUnavailableMessage(
          requestedModel,
          requestCatalog.unavailableAliasReasons.get(proxyModelAliasLookupId(requestedModel)),
        );
        if (messagesEndpoint === 'messages' && options.inferenceLogPath) {
          writeInferenceRouteUnavailableLog(options.inferenceLogPath, {
            requestId,
            modelId: requestedModel,
            statusCode: 400,
          });
        }
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          type: 'error',
          error: { type: 'invalid_request_error', message },
        }));
        return;
      }

      if (route
        && route.modelFormat !== 'anthropic'
        && parsed
        && !isTranslatableAnthropicRequest(parsed)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          type: 'error',
          error: { type: 'invalid_request_error', message: 'Invalid Anthropic request body' },
        }));
        return;
      }

      if (
        messagesEndpoint === 'messages'
        && !route
        && parsed
        && requestedModel
        && options.compactionModeForLaunchTicket?.(launchTicket) === 'openai-locked'
        && !isClaudeCodeCompactRequest(parsed)
      ) {
        const contextWindow = resolveContextWindow(requestedModel);
        const estimatedInputTokens = estimateAnthropicInputTokens(parsed);
        const safetyLimit = Math.floor(contextWindow * CLAUDE_PRECOMPACT_RATIO);
        if (estimatedInputTokens >= safetyLimit) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: `This OpenAI-locked session is near ${requestedModel}'s ${contextWindow}-token context limit. Run /compact with this Claude model before continuing.`,
            },
          }));
          return;
        }
      }

      const markerCompatibleRoute = route && supportsOpenAiNativeCompactionRoute(route);
      if (parsed
        && hasClodexNativeCompactionMarkerInAnthropicBody(parsed)
        && !markerCompatibleRoute) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: 'This agent used OpenAI native compaction and can only continue on a compatible OpenAI route',
          },
        }));
        return;
      }

      if (messagesEndpoint === 'messages' && parsed
        && await handleHybridClaudeCompaction({
          req,
          res,
          request: parsed,
          activeModelId: route?.realModelId ?? parsed.model,
          adapter,
          launchTicket,
          claudeSessionId,
          claudeAgentId: claudeAgentIdHeader,
          anthropicOrigin,
          anthropicRejectUnauthorized: options.anthropicRejectUnauthorized ?? true,
          anthropicAgent,
          effortPolicy: options.effortPolicy ?? DEFAULT_UNSUPPORTED_EFFORT_POLICY,
          nativeAnthropicRoute: !route,
          inferenceLogPath: options.inferenceLogPath,
          requestId,
          reportEffortDiagnostic,
          compactionModeForLaunchTicket: options.compactionModeForLaunchTicket,
        })) return;

      if (messagesEndpoint === 'messages' && options.inferenceLogPath) {
        const provider = route
          ? (route.providerId ?? route.aliasId.split(':')[1] ?? 'unknown')
          : 'anthropic';
        writeInferenceRequestLog(options.inferenceLogPath, {
          requestId,
          claudeSessionId,
          modelId: isString(parsed?.model) ? parsed.model : 'unknown',
          effort: parsed ? anthropicEffortFromRequest(parsed) : undefined,
          provider,
          route: route ? 'translated' : 'passthrough',
          stream: Boolean(parsed?.stream),
          requestPreview: getLatestMessagePreview(parsed?.messages, parsed?.system),
        });
      }

      if (
        messagesEndpoint === 'messages'
        && options.webSocketDiagnosticsLogPath
        && options.shouldLogWebSocketDiagnostic?.({ event: 'request_diagnostic' }) !== false
      ) {
        const provider = route
          ? (route.providerId ?? route.aliasId.split(':')[1] ?? 'unknown')
          : 'anthropic';
        const diagnosticBody = parsed ? diagnosticRecord(parsed) : {};
        writeWebSocketDiagnosticRequestLog(options.webSocketDiagnosticsLogPath, {
          requestId,
          claudeSessionId,
          provider,
          route: route ? 'translated' : 'passthrough',
          headers: req.headers,
          body: diagnosticBody,
        });
      }

      if (route && adapter) {
        if (parsed && options.optimizeTranslatedRequest) {
          adapterBody = await options.optimizeTranslatedRequest({
            body: adapterBody,
            request: parsed,
            route,
            claudeSessionId,
            claudeAgentId: claudeAgentIdHeader,
            endpoint: messagesEndpoint,
          });
        }
        // The adapter resolves alias names itself and must echo the client's
        // requested model id in response messages. Encoded bodies are decoded
        // for this local hop, but their JSON model value is not rewritten.
        // Claude Code resolves context windows from the response model field, so
        // substituting the canonical route id here breaks its window lookup for
        // custom alias model ids (wrong auto-compact threshold → agent death).
        const routeHandoff = adapter.createRouteHandoff?.(route);
        try {
          await forwardToAdapter(
            req,
            res,
            adapterBody,
            adapter,
            options.adapterRequest,
            adapterAgent,
            messagesEndpoint === 'messages' && options.inferenceLogPath
              ? {
                  logPath: options.inferenceLogPath,
                  requestId,
                  claudeSessionId,
                  modelId: isString(parsed?.model) ? parsed.model : 'unknown',
                  provider: route.providerId ?? route.aliasId.split(':')[1] ?? 'unknown',
                  progressIntervalMs: options.responseProgressIntervalMs ?? INFERENCE_PROGRESS_INTERVAL_MS,
                }
              : undefined,
            () => shuttingDown,
            launchTicket,
            shutdownController.signal,
            routeHandoff?.token,
          );
        } finally {
          routeHandoff?.release();
        }
        return;
      }

      let anthropicBody = rawBody;
      let rewrittenAnthropicBody = false;
      let anthropicBetaOverride: string | undefined;
      const responseModelOverride = requestedModel && hasOneMContextSuffix(requestedModel)
        ? requestedModel
        : undefined;
      let forwardedAnthropicRequest = parsed && Array.isArray(parsed.messages)
        ? stripOpenAiPrivateStateForAnthropic(parsed)
        : parsed;
      if (forwardedAnthropicRequest !== parsed) {
        anthropicBody = Buffer.from(JSON.stringify(forwardedAnthropicRequest));
        rewrittenAnthropicBody = true;
      }
      if (forwardedAnthropicRequest && responseModelOverride) {
        forwardedAnthropicRequest = {
          ...forwardedAnthropicRequest,
          model: stripOneMContextSuffix(forwardedAnthropicRequest.model),
        };
        anthropicBody = Buffer.from(JSON.stringify(forwardedAnthropicRequest));
        rewrittenAnthropicBody = true;
      }
      if (forwardedAnthropicRequest) {
        try {
          const prepared = applyNativeAnthropicEffort(
            forwardedAnthropicRequest,
            options.effortPolicy ?? DEFAULT_UNSUPPORTED_EFFORT_POLICY,
          );
          const reported = reportEffortDiagnostic(prepared.diagnostic);
          if (reported) res.setHeader(EFFORT_RESOLUTION_HEADER, reported);
          if (prepared.request !== forwardedAnthropicRequest) {
            forwardedAnthropicRequest = prepared.request;
            anthropicBody = Buffer.from(JSON.stringify(prepared.request));
            rewrittenAnthropicBody = true;
          }
        } catch (error) {
          if (!(error instanceof EffortResolutionError)) throw error;
          res.writeHead(error.statusCode, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            type: 'error',
            error: { type: 'invalid_request_error', message: error.message },
          }));
          return;
        }
      }
      if (forwardedAnthropicRequest) {
        const endpoint = new URL(req.url ?? '/', anthropicOrigin).toString();
        const restored = restoreAnthropicCompactionCheckpoint({
          req,
          request: forwardedAnthropicRequest,
          endpoint,
          sessionId: claudeSessionId,
          agentId: claudeAgentIdHeader,
        });
        if (restored.status) {
          res.setHeader(ANTHROPIC_COMPACTION_STATUS_HEADER, restored.status);
        }
        if (restored.request !== forwardedAnthropicRequest) {
          forwardedAnthropicRequest = restored.request;
          anthropicBody = Buffer.from(JSON.stringify(restored.request));
          rewrittenAnthropicBody = true;
        }
        if (restored.status === 'restored') {
          anthropicBetaOverride = normalizeBetaTokens([
            ...normalizeBetaTokens(req.headers[ANTHROPIC_BETA_HEADER]),
            ANTHROPIC_SERVER_COMPACTION_BETA,
          ]).join(',');
        }
      }
      const rollingRequest = messagesEndpoint === 'messages'
        && parsed
        && forwardedAnthropicRequest
        && requestedModel
        && claudeSessionId
        && !isClaudeCodeCompactRequest(parsed)
        && resolveCompactionPolicy(requestedModel)
        && options.compactionModeForLaunchTicket?.(launchTicket) === 'hybrid'
        ? {
            body: forwardedAnthropicRequest,
            activeModelId: requestedModel,
            claudeSessionId,
            ...(launchTicket && { launchTicket }),
            ...(claudeAgentIdHeader && { claudeAgentId: claudeAgentIdHeader }),
          }
        : undefined;
      await forwardRawAnthropicRequest(
        req,
        res,
        anthropicBody,
        anthropicOrigin,
        options.anthropicRejectUnauthorized ?? true,
        anthropicAgent,
        messagesEndpoint === 'messages' && options.inferenceLogPath
          ? (statusCode, errorContent) => writeInferenceResponseErrorLog(options.inferenceLogPath!, {
              requestId,
              modelId: isString(parsed?.model) ? parsed.model : 'unknown',
              provider: 'anthropic',
              route: 'passthrough',
              statusCode,
              errorContent,
            })
          : undefined,
        messagesEndpoint === 'messages' && options.inferenceLogPath
          ? usage => writeInferenceResponseLifecycleLog(options.inferenceLogPath!, {
              event: 'response_usage',
              requestId,
              claudeSessionId,
              modelId: isString(parsed?.model) ? parsed.model : 'unknown',
              provider: 'anthropic',
              route: 'passthrough',
              ...usage,
            })
          : undefined,
        messagesEndpoint === 'messages' && options.inferenceLogPath
          ? {
              logPath: options.inferenceLogPath,
              requestId,
              claudeSessionId,
              modelId: isString(parsed?.model) ? parsed.model : 'unknown',
              provider: 'anthropic',
              progressIntervalMs: options.responseProgressIntervalMs ?? INFERENCE_PROGRESS_INTERVAL_MS,
            }
          : undefined,
        () => shuttingDown,
        rewrittenAnthropicBody,
        responseModelOverride,
        rollingRequest ? () => rolling.schedule(rollingRequest) : undefined,
        anthropicBetaOverride,
      );
      return;
    }

    await forwardRawAnthropicRequest(
      req,
      res,
      rawBody,
      anthropicOrigin,
      options.anthropicRejectUnauthorized ?? true,
      anthropicAgent,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
    );
  };
  const mitmServer = certificates ? https.createServer({
    key: certificates.serverKey,
    cert: certificates.serverCert,
    minVersion: 'TLSv1.2',
  }, (req, res) => {
    void handleAnthropicRequest(req, res).catch(error => {
      handleAnthropicRequestError(res, error instanceof Error ? error : new Error(String(error)));
    });
  }) : undefined;

  const sockets = new Set<Socket>();
  const mitmSocketsByClientPort = new Map<number, Socket>();
  mitmServer?.on('connection', socket => {
    sockets.add(socket);
    if (socket.remotePort !== undefined) {
      mitmSocketsByClientPort.set(socket.remotePort, socket);
    }
    socket.once('close', () => {
      sockets.delete(socket);
      if (socket.remotePort !== undefined) {
        mitmSocketsByClientPort.delete(socket.remotePort);
      }
    });
  });
  const mitmAddress = mitmServer
    ? await listenTcpServer(mitmServer, 0, '127.0.0.1')
    : undefined;
  const proxyServer = http.createServer((req, res) => {
    if (!options.endpointMode) {
      forwardPlainHttp(req, res);
      return;
    }
    const pathname = new URL(req.url ?? '/', 'http://clodex.local').pathname;
    if (!isAllowedGatewayHost(req.headers.host)
      || isDisallowedGatewayOrigin(
        isString(req.headers.origin) ? req.headers.origin : undefined,
      )) {
      req.resume();
      res.shouldKeepAlive = false;
      res.writeHead(403, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'permission_error', message: 'Forbidden local endpoint request' },
      }));
      return;
    }
    if (req.method === 'HEAD' && (pathname === '/' || pathname === '/api/hello')) {
      req.resume();
      res.writeHead(200);
      res.end();
      return;
    }
    const rawTicket = req.headers['x-clodex-launch-ticket'];
    const launchTicket = isString(rawTicket)
      && rawTicket.length > 0
      && Buffer.byteLength(rawTicket) <= MAX_LAUNCH_TICKET_BYTES
      ? rawTicket
      : undefined;
    if (!launchTicket || !options.compactionModeForLaunchTicket?.(launchTicket)) {
      req.resume();
      res.shouldKeepAlive = false;
      res.writeHead(401, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'authentication_error', message: 'A valid signed Clodex launch ticket is required' },
      }));
      return;
    }
    if (handleEndpointModelRequest(req, res, pathname, catalog)) return;
    const endpoint = anthropicMessagesEndpoint(req.url);
    if (req.method !== 'POST' || !endpoint) {
      req.resume();
      res.shouldKeepAlive = false;
      res.writeHead(req.method === 'POST' ? 404 : 405, {
        'Content-Type': 'application/json',
        Connection: 'close',
      });
      res.end(JSON.stringify({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: req.method === 'POST' ? 'Unknown Clodex endpoint' : 'Method not allowed',
        },
      }));
      return;
    }
    req.url = normalizeAnthropicGatewayPath(req.url ?? '/');
    void handleAnthropicRequest(req, res, launchTicket).catch(error => {
      handleAnthropicRequestError(res, error instanceof Error ? error : new Error(String(error)));
    });
  });
  proxyServer.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  proxyServer.on('connect', (req, clientSocket, head) => {
    if (!mitmAddress) {
      clientSocket.end('HTTP/1.1 405 Method Not Allowed\r\n\r\n');
      return;
    }
    if (shouldInterceptConnect(req.url ?? '')) {
      const authorization = Array.isArray(req.headers['proxy-authorization'])
        ? req.headers['proxy-authorization'][0]
        : req.headers['proxy-authorization'];
      const launchTicket = parseProxyLaunchTicket(authorization);
      // Bun does not support Node's undocumented pattern of transferring an
      // accepted socket into an unbound https.Server via emit('connection').
      // Tunnel the CONNECT stream through a normal loopback TLS listener.
      const bridge = net.connect(mitmAddress.port, '127.0.0.1');
      sockets.add(bridge);
      let bridgeIdentity: string | undefined;
      bridge.once('connect', () => {
        bridgeIdentity = socketIdentity({
          remoteAddress: bridge.localAddress,
          remotePort: bridge.localPort,
        });
        if (launchTicket) launchTicketsByClient.set(bridgeIdentity, launchTicket);
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) bridge.write(head);
        clientSocket.pipe(bridge);
        bridge.pipe(clientSocket);
      });
      bridge.once('close', () => {
        sockets.delete(bridge);
        if (bridgeIdentity) launchTicketsByClient.delete(bridgeIdentity);
        if (!clientSocket.destroyed) clientSocket.destroy();
      });
      const closeBridge = () => {
        if (!bridge.destroyed) bridge.destroy();
        const mitmSocket = bridge.localPort === undefined
          ? undefined
          : mitmSocketsByClientPort.get(bridge.localPort);
        if (mitmSocket && !mitmSocket.destroyed) mitmSocket.destroy();
      };
      clientSocket.once('end', closeBridge);
      clientSocket.once('close', closeBridge);
      clientSocket.once('error', closeBridge);
      bridge.once('error', () => {
        if (!clientSocket.destroyed) {
          clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n', () => clientSocket.destroy());
        }
      });
      return;
    }

    const target = authorityParts(req.url ?? '');
    if (!target) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    const upstream = net.connect(target.port, target.host);
    let tunnelEstablished = false;
    sockets.add(upstream);
    clientSocket.once('close', () => {
      if (!upstream.destroyed) upstream.destroy();
    });
    upstream.once('close', () => {
      sockets.delete(upstream);
      // stream.pipe() ends only the writable half of its destination. Some
      // CONNECT clients allow half-open sockets, so an upstream close would
      // otherwise leave the client socket (and its TLS buffers) retained.
      if (tunnelEstablished && !clientSocket.destroyed) clientSocket.destroy();
    });
    upstream.once('connect', () => {
      tunnelEstablished = true;
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });
    upstream.once('error', () => {
      if (clientSocket.destroyed) return;
      if (tunnelEstablished) {
        clientSocket.destroy();
        return;
      }
      clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n', () => clientSocket.destroy());
    });
  });

  let address: AddressInfo;
  try {
    address = await listenTcpServer(
      proxyServer,
      options.port ?? 0,
      options.host ?? '127.0.0.1',
    );
  } catch (err) {
    adapterAgent?.destroy();
    mitmServer?.close();
    if (ownsAdapter) await adapter?.close();
    throw err;
  }

  if (anthropicProxyUrl && proxyUrlTargetsListener(
    anthropicProxyUrl,
    address.address,
    address.port,
  )) {
    console.error('clodex: HTTP(S)_PROXY points at this proxy; sending Anthropic passthrough direct');
  } else {
    anthropicAgent = outboundHttpProxyAgent(anthropicOrigin.href);
  }
  anthropicAgent ??= createPassthroughAgent();

  return finalizedHttpProxyHandle({
    options,
    address,
    certificates,
    getCatalog: () => catalog,
    setCatalog: nextCatalog => { catalog = nextCatalog; },
    adapter,
    ownsAdapter,
    rolling,
    shutdownController,
    markShuttingDown: () => { shuttingDown = true; },
    sockets,
    proxyServer,
    mitmServer,
    anthropicAgent,
  });
}
