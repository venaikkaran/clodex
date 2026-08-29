// src/proxy/index.ts — Local Anthropic-to-OpenAI translation proxy
// Adapted from cucoleadan/opencode-cowork-proxy (MIT)
import { isFunction, isString } from '../runtime/type-guards.js';
import { appendFileSync, openSync, writeSync, closeSync } from 'node:fs';
import { request as httpRequest, type OutgoingHttpHeaders } from 'node:http';
import { decodeRequestBody, sendJson, type HttpResponseWriter } from '../transport/http-utils.js';
import { formatAnthropicModelEntry, formatAnthropicModelList } from '../server/models.js';
import {
  claudeCodeClientModelId,
  hasOneMContextSuffix,
  normalizeRouteLookupId,
  ONE_M_CONTEXT_WINDOW,
  stripOneMContextSuffix,
} from '../models/context-model-id.js';
import { routeUnavailableMessage } from './route-unavailable.js';
import { reportPricingBoundaryCrossing } from '../models/pricing-boundary.js';
import {
  getProxyDebugLogPath,
  INFERENCE_PROGRESS_INTERVAL_MS,
  redactTraceLine,
  resetTraceLog,
  writeInferenceRequestLog,
  writeInferenceResponseLifecycleLog,
  writeInferenceResponseErrorLog,
  writeWebSocketDiagnosticLog,
} from '../observability/trace-log.js';
import {
  relayAnthropicMessages,
  resolveOAuthRetryReplacement,
  UpstreamUnreachableError,
} from '../transport/upstream-forward.js';
import {
  normalizeBetaTokens,
  resolveCapabilityBetaTokens,
  resolveNativeIdentitySuppression,
  type AnthropicCapabilityRouteFacts,
} from '../anthropic-beta-policy.js';
import {
  createLanguageModel,
  getClientReasoningCapabilities,
  isSdkMigratedNpm,
  maxToolsForNpm,
  type ReasoningMetadata,
} from '../provider-factory.js';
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
import type {
  HydratedCompactionCheckpoint,
  JsonObject,
  JsonValue,
  ResponsesWebSocketDiagnosticEvent,
} from '../oauth/responses-websocket/types.js';
import type { ProviderDataValue } from '../types.js';
import type { AnthropicAuthMode } from '../anthropic-auth-mode.js';
import type { ModelRuntimeCompatibility } from '../model-runtime-compatibility.js';
import { DEFAULT_COMPACTION_MODE, type CompactionMode } from '../compaction-mode.js';
import { createHash, randomUUID } from 'node:crypto';
import {
  translateRequest as sdkTranslateRequest,
  streamAnthropicResponse,
  generateAnthropicResponse,
  extractClaudeSessionId,
  anthropicEffortFromRequest,
  isAnthropicRequest,
  isTranslatableAnthropicRequest,
  validatedAnthropicEffortFromRequest,
  isClaudeCodeCompactRequest,
  sdkTranslationErrorSignature,
  silenceSdkWarnings,
  stripOpenAiPrivateStateForAnthropic,
  type AnthropicRequest,
} from '../sdk-adapter.js';
import {
  anthropicErrorType,
  isTransientUpstreamStatus,
  formatUpstreamError,
  isContextLengthExceededError,
  sdkUpstreamErrorDetails,
  upstreamHttpStatus,
} from '../transport/upstream-error.js';
import {
  anthropicMessagesEndpoint,
  anthropicPromptTooLongMessage,
  estimateAnthropicInputTokens,
  normalizeAnthropicGatewayPath,
} from '../providers/anthropic-endpoints.js';
import { withResponsesWebSocketDiagnosticContext } from '../oauth/responses-websocket.js';
import { extractOpenAiAccountId } from '../oauth/openai.js';
import type { OpenAiPrivateStateTarget } from './shared.js';
import {
  resolveHybridOpenAiCompactionThreshold,
  resolveOpenAiCompactionThreshold,
  supportsOpenAiNativeCompactionRoute,
} from '../oauth/responses-compaction.js';
import { resolveContextWindow } from '../models/context-window.js';
import { getOrCreateProxyToken } from './token.js';
import { BunHttpResponse } from '../transport/bun-http-response.js';
import { waitForHttpListener } from '../transport/listener-ready.js';
import { canonicalAnthropicBaseUrl } from '../registry/url-security.js';
import type { ApiProcessingMode } from '../daemon/api-pricing.js';
import {
  RESPONSE_STREAM_MAX_RETRIES,
  commitProviderStreamLive,
  responseStreamRetryDelayMs,
  createAgentStreamTransaction,
  isResponseStreamRetryEligible,
  shouldRetryResponseStream,
  waitForResponseStreamRetry,
} from '../agents/stream-transaction.js';
import { NATIVE_COMPACTION_TIMEOUT_MS } from '../config/timeouts.js';
import type { DualCompactionNativeHalf } from '../oauth/dual-compaction.js';
import { CODEX_RESPONSES_LITE_WS_URL } from '../constants.js';
import type { OpenAiCompactionIdentity } from '../oauth/responses-compaction-compatibility.js';

type ProxyLog = (message: string | (() => string)) => void;

interface ProcessingUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  service_tier?: string;
  speed?: string;
}

function servicedProcessingMode(
  requested: ApiProcessingMode,
  usage: ProcessingUsage | undefined,
): ApiProcessingMode {
  if (usage?.service_tier === 'priority' || usage?.speed === 'fast') return 'fast';
  if (usage?.service_tier || usage?.speed) return 'standard';
  return requested;
}

function logFastServiceTier(
  log: ProxyLog,
  requested: ApiProcessingMode,
  usage: ProcessingUsage | undefined,
): void {
  if (requested !== 'fast' || !usage?.service_tier) return;
  const actual = servicedProcessingMode(requested, usage);
  log(() => `sdk: Fast requested; upstream serviced ${actual} (service_tier=${usage.service_tier})`);
}

function requestedProcessingMode(
  route: ProxyRoute,
  request: AnthropicRequest,
): ApiProcessingMode {
  if (route.providerId === 'openai-oauth' && route.authType === 'oauth') {
    if (request.speed === 'fast') return 'fast';
    if (request.speed === 'standard') return 'standard';
  }
  return route.processingMode ?? 'standard';
}

function routeCompactionMode(route: ProxyRoute): CompactionMode {
  if (route.compactionMode) return route.compactionMode;
  return route.nativeCompaction === false ? 'portable' : DEFAULT_COMPACTION_MODE;
}

function openAiPrivateStateTarget(
  route: ProxyRoute,
  apiKey: string,
  resolvedEffort: string | undefined,
): OpenAiPrivateStateTarget | undefined {
  if (route.npm !== '@ai-sdk/openai') return undefined;
  const stableAccount = route.authType === 'oauth'
    ? extractOpenAiAccountId({ access_token: apiKey })?.trim()
      || route.oauthAccountId
      || route.metricsAccountId
    : undefined;
  const credentialIdentity = stableAccount
    ?? `credential:${createHash('sha256').update(apiKey).digest('base64url')}`;
  return {
    accountId: [
      route.providerId ?? route.npm,
      route.baseURL ?? route.upstreamUrl,
      credentialIdentity,
    ].join('\x1f'),
    modelId: route.realModelId,
    effort: resolvedEffort ?? 'provider-default',
  };
}

function resolvedRouteEffort(
  route: ProxyRoute,
  requestedEffort: string | undefined,
  effortPolicy: UnsupportedEffortPolicy,
): string | undefined {
  if (!route.npm || requestedEffort === undefined) return undefined;
  const reasoningMetadata: ReasoningMetadata = {
    providerId: route.providerId,
    apiBaseUrl: route.baseURL,
    supportedParameters: route.supportedParameters,
    reasoning: route.reasoning,
    interleavedReasoningField: route.interleavedReasoningField,
    upstreamModelId: route.realModelId,
    compatibility: route.compatibility,
  };
  return resolveRequestEffort(
    requestedEffort,
    getClientReasoningCapabilities(route.npm, route.realModelId, reasoningMetadata),
    effortPolicy,
  )?.resolved;
}

function sdkRouteReasoningContext(
  route: ProxyRoute,
  body: AnthropicRequest,
  apiKey: string,
  effortPolicy: UnsupportedEffortPolicy,
) {
  const reasoningMetadata: ReasoningMetadata = {
    providerId: route.providerId,
    apiBaseUrl: route.baseURL,
    supportedParameters: route.supportedParameters,
    reasoning: route.reasoning,
    interleavedReasoningField: route.interleavedReasoningField,
    upstreamModelId: route.realModelId,
    compatibility: route.compatibility,
  };
  const effort = resolvedRouteEffort(
    route,
    validatedAnthropicEffortFromRequest(body),
    effortPolicy,
  );
  return {
    reasoningMetadata,
    privateStateTarget: openAiPrivateStateTarget(route, apiKey, effort),
  };
}

function routeNativeCompactionThreshold(
  route: ProxyRoute,
  mode: CompactionMode,
): number | undefined {
  if (mode === 'portable'
    || !supportsOpenAiNativeCompactionRoute(route)) return undefined;
  const workingWindow = route.rawContextWindow ?? route.contextWindow;
  return mode === 'hybrid'
    ? resolveHybridOpenAiCompactionThreshold(workingWindow, process.env)
    : resolveOpenAiCompactionThreshold(workingWindow, process.env);
}

// Claude Code aborts after several minutes without an SSE byte. Native
// compaction and buffered tool arguments can both produce a long pre-output gap.
const STREAM_KEEPALIVE_INTERVAL_MS = 20_000;
const STREAM_KEEPALIVE_PING = 'event: ping\ndata: {"type":"ping"}\n\n';
const INTERNAL_ADAPTER_KEEPALIVE_TIMEOUT_MS = 60_000;

function startStreamKeepAlive(options: {
  response: HttpResponseWriter;
  transactionEnabled: boolean;
  ensureHeaders: () => void;
  lastDownstreamWriteAt: { lastDownstreamWriteAt: number };
  lastUpstreamPartAt: () => number;
  intervalMs: number;
  log: ProxyLog;
}): ReturnType<typeof setInterval> {
  const keepAlive = setInterval(() => {
    if (options.response.writableEnded || options.response.destroyed) return;
    const now = Date.now();
    const outputIdleMs = now - options.lastDownstreamWriteAt.lastDownstreamWriteAt;
    if (outputIdleMs < options.intervalMs) return;
    if (!options.response.headersSent && !options.transactionEnabled) return;
    options.ensureHeaders();
    options.lastDownstreamWriteAt.lastDownstreamWriteAt = now;
    options.response.write(STREAM_KEEPALIVE_PING);
    const upstreamIdleMs = now - options.lastUpstreamPartAt();
    options.log(() => (
      `stream keepalive ping: output idle ${outputIdleMs}ms, `
      + `${upstreamIdleMs}ms since last upstream part`
    ));
  }, options.intervalMs);
  keepAlive.unref();
  return keepAlive;
}

function createTranslationLifecycle(
  logPath: string | undefined,
  requestId: string | undefined,
  claudeSessionId: string | undefined,
  modelId: string,
  provider: string,
  ownsResponseLifecycle = false,
  accountId?: string,
  processingMode: ApiProcessingMode = 'standard',
  resolvedModelId?: string,
) {
  if (!logPath || !requestId) return undefined;

  const startedAt = Date.now();
  let firstPartAt: number | undefined;
  let lastPartAt: number | undefined;
  let lastPartType: string | undefined;
  let lastOutputAt: number | undefined;
  let sdkParts = 0;
  let translatedBytes = 0;
  let translatedChunks = 0;
  let stopped = false;
  let dispatched = false;

  const write = (
    event: Parameters<typeof writeInferenceResponseLifecycleLog>[1]['event'],
    extra: Partial<Parameters<typeof writeInferenceResponseLifecycleLog>[1]> = {},
  ) => writeInferenceResponseLifecycleLog(logPath, {
    event,
    requestId,
    claudeSessionId,
    accountId,
    processingMode,
    modelId,
    resolvedModelId,
    provider,
    route: 'translated',
    ...extra,
  });
  const snapshot = (now: number) => ({
    phase: !dispatched
      ? 'preparing_translation' as const
      : sdkParts === 0
        ? 'waiting_for_sdk' as const
        : 'translating' as const,
    durationMs: now - startedAt,
    sdkParts,
    sdkIdleMs: lastPartAt === undefined ? undefined : now - lastPartAt,
    translatedBytes,
    translatedChunks,
    outputIdleMs: lastOutputAt === undefined ? undefined : now - lastOutputAt,
    lastPartType,
  });
  const timer = setInterval(() => {
    if (!stopped) write('translation_progress', snapshot(Date.now()));
  }, INFERENCE_PROGRESS_INTERVAL_MS);
  timer.unref();

  return {
    dispatched() {
      if (stopped || dispatched) return;
      dispatched = true;
      write('translation_dispatched', snapshot(Date.now()));
    },
    onPart(partType: string) {
      const now = Date.now();
      sdkParts += 1;
      lastPartAt = now;
      lastPartType = partType;
      if (firstPartAt === undefined) {
        firstPartAt = now;
        write('translation_started', {
          durationMs: now - startedAt,
          sdkParts,
          lastPartType,
        });
      }
    },
    onOutput(chunk: string) {
      translatedBytes += Buffer.byteLength(chunk);
      translatedChunks += 1;
      lastOutputAt = Date.now();
    },
    retry(retryAttempt: number, retryLimit: number, discardedBytes: number, errorCode?: string) {
      if (stopped) return;
      write('translation_retrying', {
        ...snapshot(Date.now()), retryAttempt, retryLimit, discardedBytes, errorCode,
      });
    },
    complete(usage?: ProcessingUsage) {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      const completed = {
        ...snapshot(Date.now()),
        processingMode: servicedProcessingMode(processingMode, usage),
        inputTokens: usage?.input_tokens,
        outputTokens: usage?.output_tokens,
        cacheCreationInputTokens: usage?.cache_creation_input_tokens,
        cacheReadInputTokens: usage?.cache_read_input_tokens,
      };
      write('translation_completed', completed);
      if (ownsResponseLifecycle) write('response_completed', completed);
    },
    cancel(cancellationReason: 'downstream_client_abort' = 'downstream_client_abort') {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      const cancelled = { ...snapshot(Date.now()), cancellationReason };
      write('translation_cancelled', cancelled);
      if (ownsResponseLifecycle) {
        write('response_client_disconnected', {
          ...cancelled,
          terminationSource: 'downstream_client',
        });
      }
    },
    fail(
      errorType: string,
      errorSignature?: string,
      errorCode?: string,
      recovery?: {
        partialResponse: boolean;
        replaySafe: boolean;
        recoveryAction: 'client_retry_request' | 'client_auto_retry_turn' | 'client_retry_turn' | 'none';
      },
    ) {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      const failed = {
        ...snapshot(Date.now()),
        errorType,
        errorSignature,
        errorCode,
        ...recovery,
      };
      write('translation_failed', failed);
      if (ownsResponseLifecycle) {
        write('response_failed', {
          ...failed,
          terminationSource: 'upstream_failure',
        });
      }
    },
  };
}

function appendSecureLog(logPath: string, line: string): void {
  const redacted = redactTraceLine(line);
  try {
    const fd = openSync(logPath, 'a', 0o600);
    try {
      writeSync(fd, `${new Date().toISOString()} ${redacted}\n`);
    } finally {
      closeSync(fd);
    }
  } catch {
    try {
      appendFileSync(logPath, `${new Date().toISOString()} ${redacted}\n`);
    } catch { /* ignore */ }
  }
}

function makeProxyLog(debug: boolean, logPath?: string): ProxyLog {
  if (!debug) return () => {};
  const path = logPath ?? getProxyDebugLogPath();
  resetTraceLog(path);
  return (message) => {
    const line = isFunction(message) ? message() : message;
    appendSecureLog(path, line);
  };
}

// ── HTTP server ─────────────────────────────────────────────────────

function anthropicError(res: HttpResponseWriter, status: number, message: string, requestId?: string) {
  const body = {
    type: 'error',
    error: { type: anthropicErrorType(status), message },
    request_id: requestId,
  };
  sendJson(res, status, body);
}

export interface ProxyHandle {
  port: number;
  token: string;
  /** Pin one already-resolved outer-proxy request to this exact route. */
  createRouteHandoff?: (route: ProxyRoute) => {
    token: string;
    release: () => void;
  };
  /** Produce one durable OpenAI half for a Hybrid compact request. */
  compactForHybrid?: (request: HybridNativeCompactionRequest) => Promise<DualCompactionNativeHalf>;
  /** Resolve one launch-pinned route without exposing its credential. */
  resolveNativeCompactionIdentity?: (
    modelId: string,
    launchTicket: string,
    requestedEffort?: string,
  ) => Promise<OpenAiCompactionIdentity | undefined>;
  /** Atomically replace the live model catalog without interrupting in-flight requests. */
  replaceCatalog: (
    routes: ProxyRoute[],
    defaultAliasId: string,
    modelAliases?: ProxyModelAlias[],
  ) => void;
  close: () => Promise<void>;
}

interface HybridNativeCompactionRequest {
  body: AnthropicRequest;
  launchTicket?: string;
  claudeSessionId?: string;
  claudeAgentId?: string;
}

/**
 * A single entry in a proxy catalog.
 * aliasId: the id advertised in /v1/models (must start with 'claude-' or 'anthropic-')
 * realModelId: the actual model id sent to the upstream provider
 * upstreamUrl: full chat-completions URL (openai) or base URL without /v1 (anthropic)
 * apiKey: per-route upstream key. SDK routes may intentionally be empty for
 * anonymous free providers; passthrough and Cloud Code routes still require it.
 */
export interface ProxyRoute {
  aliasId: string;
  realModelId: string;
  displayName: string;
  upstreamUrl: string;
  apiKey: string;
  modelFormat: 'anthropic' | 'openai';
  /** Raw provider working window used for native compaction threshold math. */
  rawContextWindow?: number;
  contextWindow?: number;
  pricingBoundary?: number;
  npm?: string;      // OpenCode api.npm — when SDK-migrated, routes via the adapter
  baseURL?: string;  // base URL for openai-compatible / openrouter SDK providers
  providerId?: string;
  authType?: 'api' | 'oauth' | 'none';
  oauthAccountId?: string;
  /** Local managed-account id used only for privacy-minimal daemon metrics. */
  metricsAccountId?: string;
  /** Per-launch OpenAI processing mode. It must never be stored on the shared catalog route. */
  processingMode?: ApiProcessingMode;
  /** Signed per-launch compaction policy. */
  compactionMode?: CompactionMode;
  /** Derived compatibility flag retained until request handling consumes compactionMode directly. */
  nativeCompaction?: boolean;
  providerData?: Record<string, ProviderDataValue>;
  /** Resolves the current OAuth token before dispatch and once more after an upstream HTTP 401. */
  refreshToken?: (rejectedAccessToken?: string) => Promise<string | null>;
  supportedParameters?: string[];
  reasoning?: boolean;
  interleavedReasoningField?: string;
  /** Backend capability: model requires the Responses-Lite request shape (x-openai-internal-codex-responses-lite). */
  useResponsesLite?: boolean;
  /** OpenAI OAuth metadata hash for native-compaction compatibility. */
  compHash?: string;
  compatibility?: ModelRuntimeCompatibility;
  /** Proven template authority for a non-default Anthropic auth envelope. */
  anthropicAuthMode?: AnthropicAuthMode;
  /** Static headers sent on every upstream request (e.g. a plan/auth-tracking header a custom endpoint requires). */
  headers?: Record<string, string>;
}

function applyProxyRouteEffort(
  res: HttpResponseWriter,
  body: AnthropicRequest,
  route: ProxyRoute,
  policy: UnsupportedEffortPolicy,
  reportDiagnostic: (diagnostic: string | undefined) => string | undefined,
): AnthropicRequest | undefined {
  try {
    const reasoningMetadata = {
      providerId: route.providerId,
      apiBaseUrl: route.baseURL,
      supportedParameters: route.supportedParameters,
      reasoning: route.reasoning,
      interleavedReasoningField: route.interleavedReasoningField,
      upstreamModelId: route.realModelId,
      compatibility: route.compatibility,
    };
    const npm = route.npm ?? '@ai-sdk/anthropic';
    const capabilities = getClientReasoningCapabilities(
      npm,
      route.realModelId,
      reasoningMetadata,
    );
    const resolution = resolveRequestEffort(
      validatedAnthropicEffortFromRequest(body),
      capabilities,
      policy,
    );
    const diagnostic = effortResolutionDiagnostic(resolution, capabilities);
    const reported = reportDiagnostic(diagnostic);
    if (reported) res.setHeader(EFFORT_RESOLUTION_HEADER, reported);
    return {
      ...applyAnthropicRequestEffort(body, resolution, npm, route.realModelId, reasoningMetadata),
      model: route.realModelId,
    };
  } catch (error) {
    if (!(error instanceof EffortResolutionError)) throw error;
    anthropicError(res, error.statusCode, error.message);
    return undefined;
  }
}

function setEffortDiagnosticHeader(
  res: HttpResponseWriter,
  report: (diagnostic: string | undefined) => string | undefined,
  diagnostic: string | undefined,
): void {
  const reported = report(diagnostic);
  if (reported) res.setHeader(EFFORT_RESOLUTION_HEADER, reported);
}

function reportRoutePricingBoundary(route: ProxyRoute, inputTokens: number): void {
  reportPricingBoundaryCrossing({
    modelKey: route.aliasId,
    modelLabel: route.displayName || route.aliasId,
    pricingBoundary: route.pricingBoundary,
    inputTokens,
  });
}

/**
 * Produce a gateway-discovery-safe alias for a model id.
 * Claude Code's gateway discovery only shows ids starting with 'claude' or 'anthropic'.
 * claude-* ids are returned unchanged; everything else gets an 'anthropic-{providerId}__' prefix.
 * Uses stable provider id (slug), not display name — renaming a provider does not break aliases.
 */
export function aliasModelId(realId: string, providerId: string): string {
  if (realId.startsWith('claude-')) return realId;
  const sanitized = providerId.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return `anthropic-${sanitized}__${realId}`;
}

/** Resolve catalog alias when Claude Code or legacy registry ids differ by prefix/suffix. */
function lookupRoute(byAlias: Map<string, ProxyRoute>, id: string): ProxyRoute | undefined {
  return byAlias.get(normalizeRouteLookupId(id));
}

function anthropicRouteCapability(
  req: Request,
  requestedModelId: string | undefined,
  route: ProxyRoute,
): AnthropicCapabilityRouteFacts {
  return {
    clientBeta: normalizeBetaTokens(req.headers.get('anthropic-beta') ?? undefined),
    requestedModelId,
    advertisedModelId: route.aliasId,
    advertisedContextWindow: route.contextWindow,
  };
}

function responseModelOverride(
  requestedModelId: string | undefined,
  route: ProxyRoute,
): string | undefined {
  if (
    requestedModelId !== undefined
    && hasOneMContextSuffix(requestedModelId)
    && resolveContextWindow(route.aliasId, route.contextWindow) < ONE_M_CONTEXT_WINDOW
  ) return claudeCodeClientModelId(route.aliasId, route.contextWindow);
  return requestedModelId !== undefined && requestedModelId !== route.realModelId
    ? requestedModelId
    : undefined;
}

/** Short alias name → route id, resolvable in request bodies alongside route aliasIds. */
export interface ProxyModelAlias {
  name: string;
  /** Exact spelling retained in configuration, used only for diagnostics and blocking. */
  savedName?: string;
  /** All exact saved spellings represented by this canonical alias. Never routed. */
  sourceNames?: string[];
  routeId?: string;
  unavailableReason?: string;
}

export type ProxyRouteRequestResolver = (
  route: ProxyRoute,
  context: { launchTicket?: string },
) => Promise<ProxyRoute>;

interface ProxyRequestOptimizationContext {
  requestId: string;
  body: Buffer;
  request: AnthropicRequest;
  endpoint: NonNullable<ReturnType<typeof anthropicMessagesEndpoint>>;
  claudeSessionId?: string;
  claudeAgentId?: string;
  route: ProxyRoute;
  processingMode: ApiProcessingMode;
}

export type ProxyRequestOptimizer = (
  context: ProxyRequestOptimizationContext,
) => Promise<Buffer>;

export function proxyModelAliasLookupNames(alias: ProxyModelAlias): string[] {
  const sourceNames = [
    alias.name,
    ...(alias.savedName === undefined ? [] : [alias.savedName]),
    ...(alias.sourceNames ?? []),
  ];
  return [...new Set(sourceNames.map(proxyModelAliasLookupId))];
}

export function proxyModelAliasLookupId(name: string): string {
  return normalizeRouteLookupId(name).trim().toLowerCase();
}

interface ProxyCatalogState {
  byAlias: Map<string, ProxyRoute>;
  configuredAliasNames: Set<string>;
  unavailableAliasReasons: Map<string, string>;
  defaultRoute: ProxyRoute;
  modelsPayload: string;
}

function lookupConfiguredRoute(
  catalog: ProxyCatalogState,
  id: string,
): ProxyRoute | undefined {
  const route = lookupRoute(catalog.byAlias, id);
  if (route) return route;
  const aliasId = proxyModelAliasLookupId(id);
  return catalog.configuredAliasNames.has(aliasId)
    ? catalog.byAlias.get(aliasId)
    : undefined;
}

function createProxyCatalogState(
  routes: ProxyRoute[],
  defaultAliasId: string,
  modelAliases: ProxyModelAlias[] = [],
): ProxyCatalogState {
  if (routes.length === 0) {
    throw new Error('Proxy catalog requires at least one route');
  }
  const byAlias = new Map(routes.map(route => [normalizeRouteLookupId(route.aliasId), route]));
  const configuredAliasNames = new Set(modelAliases.flatMap(proxyModelAliasLookupNames));
  const unavailableAliasReasons = new Map(
    modelAliases
      .filter(alias => alias.unavailableReason !== undefined)
      .flatMap(alias => proxyModelAliasLookupNames(alias).map(name => (
        [name, alias.unavailableReason!] as const
      ))),
  );
  for (const alias of modelAliases) {
    if (alias.routeId === undefined || alias.unavailableReason !== undefined) continue;
    const route = lookupRoute(byAlias, alias.routeId);
    const aliasId = proxyModelAliasLookupId(alias.name);
    if (route && !byAlias.has(aliasId)) byAlias.set(aliasId, route);
  }
  const defaultRoute = lookupRoute(byAlias, defaultAliasId) ?? routes[0]!;
  return {
    byAlias,
    configuredAliasNames,
    unavailableAliasReasons,
    defaultRoute,
    modelsPayload: JSON.stringify(
      formatAnthropicModelList(
        routes.map(route => ({
          id: route.aliasId,
          name: route.displayName,
          contextWindow: route.contextWindow,
        })),
      ),
    ),
  };
}

function createRouteHandoffs() {
  const routes = new Map<string, ProxyRoute>();
  return {
    resolve: (token: string) => routes.get(token),
    create: (route: ProxyRoute) => {
      const token = randomUUID();
      routes.set(token, route);
      return { token, release: () => { routes.delete(token); } };
    },
  };
}

function resolveProxyRequestRoute(
  catalog: ProxyCatalogState,
  requestedModel: string,
  headers: Headers,
  handoffs: ReturnType<typeof createRouteHandoffs>,
): ProxyRoute | undefined {
  const handoffToken = headers.get('x-clodex-route-handoff') ?? undefined;
  if (handoffToken !== undefined) {
    const handedOff = handoffs.resolve(handoffToken);
    if (handedOff) return handedOff;
  }
  return lookupConfiguredRoute(catalog, requestedModel);
}

/** Multi-model proxy: routes each request by body.model to the correct upstream. */
async function runSdkRequestWithRecovery(
  run: () => Promise<void>,
  handleError: (cause: unknown) => Promise<'retry' | 'cancelled' | 'done'>,
): Promise<'cancelled' | 'done'> {
  for (;;) {
    try {
      await run();
      return 'done';
    } catch (error) {
      const outcome = await handleError(error);
      if (outcome === 'retry') continue;
      return outcome;
    }
  }
}

function prepareAgentStreamTransaction(
  clientWantsStream: boolean,
  response: HttpResponseWriter,
  lifecycle: ReturnType<typeof createTranslationLifecycle>,
  plog: ProxyLog,
) {
  const state = { lastDownstreamWriteAt: Date.now() };
  const prepared = createAgentStreamTransaction({
    enabled: clientWantsStream,
    response,
    onOutput: chunk => {
      state.lastDownstreamWriteAt = Date.now();
      lifecycle?.onOutput(chunk);
    },
    onBufferLimitExceeded: bufferedBytes => {
      plog(() => `response stream transaction exceeded ${bufferedBytes} bytes; switching to passthrough`);
    },
  });
  return { ...prepared, state };
}

async function requireReachableProxyServer(
  server: Bun.Server<undefined>,
  onRejection: (cause: unknown) => void,
  onException: (error: Error) => void,
): Promise<number> {
  const boundPort = server.port;
  if (
    boundPort !== undefined
    && await waitForHttpListener(`http://127.0.0.1:${boundPort}/`)
  ) {
    return boundPort;
  }
  await server.stop(true);
  process.off('unhandledRejection', onRejection);
  process.off('uncaughtException', onException);
  if (boundPort === undefined) throw new Error('Proxy did not bind to a TCP port');
  throw new Error(`Proxy did not become reachable on 127.0.0.1:${boundPort}`);
}

async function forwardAnthropicTokenCount({
  req,
  res,
  body,
  route,
  requestedModelId,
  upstreamUrl,
  apiKey,
  authType,
  effortPolicy,
  reportEffortDiagnostic,
  signal,
  plog,
}: {
  req: Request;
  res: HttpResponseWriter;
  body: AnthropicRequest;
  route: ProxyRoute;
  requestedModelId: string | undefined;
  upstreamUrl: string;
  apiKey: string;
  authType: 'api' | 'oauth' | 'none';
  effortPolicy: UnsupportedEffortPolicy;
  reportEffortDiagnostic: (diagnostic: string | undefined) => string | undefined;
  signal: AbortSignal;
  plog: ProxyLog;
}): Promise<void> {
  if (!apiKey && authType !== 'none') {
    anthropicError(res, 401, 'Missing API key');
    return;
  }
  const forwardBody = applyProxyRouteEffort(res, body, route, effortPolicy, reportEffortDiagnostic);
  if (!forwardBody) return;
  const targetUrl = `${upstreamUrl}/v1/messages/count_tokens`;
  const capability = anthropicRouteCapability(req, requestedModelId, route);
  const suppression = resolveNativeIdentitySuppression(upstreamUrl);
  plog(() =>
    `anthropic token-count: model=${route.realModelId}, auth=${authType}, `
    + `native-identity=suppressed(${suppression.reason}), `
    + `capability-beta=${resolveCapabilityBetaTokens({ ...capability, url: targetUrl, body: forwardBody }).join('|') || 'none'}`,
  );
  try {
    await relayAnthropicMessages(res, targetUrl, forwardBody, apiKey, false, {
      authType,
      anthropicAuthMode: route.anthropicAuthMode,
      log: message => plog(message),
      extraHeaders: route.headers,
      capability,
      refreshToken: route.refreshToken,
      onTokenRefreshed: refreshed => { route.apiKey = refreshed; },
      signal,
    });
  } catch (error) {
    if (signal.aborted) return;
    const message = error instanceof UpstreamUnreachableError ? error.message : String(error);
    plog(() => `anthropic token-count error: ${message}`);
    anthropicError(res, 502, message);
  }
}

function nativeCompactionIdentity(
  route: ProxyRoute,
  requestedEffort: string | undefined,
  effortPolicy: UnsupportedEffortPolicy,
): OpenAiCompactionIdentity | undefined {
  if (!supportsOpenAiNativeCompactionRoute(route)) return undefined;
  const accountId = route.oauthAccountId
    ?? extractOpenAiAccountId({ access_token: route.apiKey });
  if (!accountId) return undefined;
  const resolvedEffort = resolvedRouteEffort(route, requestedEffort, effortPolicy);
  // A compatibility hash makes effort irrelevant. Without one, never guess a provider default.
  if (!route.compHash && !resolvedEffort) return undefined;
  return {
    accountId,
    endpoint: CODEX_RESPONSES_LITE_WS_URL,
    modelId: route.realModelId,
    contextWindow: resolveContextWindow(route.realModelId, route.contextWindow),
    ...(resolvedEffort && { resolvedEffort }),
    compHash: route.compHash,
  };
}

/** Node's direct loopback transport never consults HTTP_PROXY/HTTPS_PROXY. */
function postInternalAdapter(
  port: number,
  headers: OutgoingHttpHeaders,
  body: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: '127.0.0.1',
      port,
      path: '/v1/messages',
      method: 'POST',
      headers: {
        ...headers,
        'content-length': Buffer.byteLength(body),
      },
    }, response => {
      const statusCode = response.statusCode ?? 0;
      let errorBody = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        if (statusCode >= 400 && errorBody.length < 512) {
          errorBody += String(chunk).slice(0, 512 - errorBody.length);
        }
      });
      response.once('error', reject);
      response.once('end', () => {
        if (statusCode >= 200 && statusCode < 300) {
          resolve();
          return;
        }
        reject(new Error(`Hybrid OpenAI compaction failed (HTTP ${statusCode}): ${errorBody}`));
      });
    });
    request.once('error', reject);
    request.end(body);
  });
}

function createHybridCompactor({
  getCatalog,
  resolveRouteForRequest,
  checkpointCaptures,
  routeHandoffs,
  proxyToken,
  port,
  effortPolicy,
}: {
  getCatalog: () => ProxyCatalogState;
  resolveRouteForRequest?: ProxyRouteRequestResolver;
  checkpointCaptures: Map<string, (checkpoint: HydratedCompactionCheckpoint) => void>;
  routeHandoffs: ReturnType<typeof createRouteHandoffs>;
  proxyToken: string;
  port: number;
  effortPolicy: UnsupportedEffortPolicy;
}): NonNullable<ProxyHandle['compactForHybrid']> {
  return async request => {
    const configuredRoute = [...getCatalog().byAlias.values()]
      .find(supportsOpenAiNativeCompactionRoute);
    if (!configuredRoute) {
      throw new Error(
        'Hybrid compaction requires at least one enabled OpenAI OAuth model with native compaction',
      );
    }
    const route = resolveRouteForRequest
      ? await resolveRouteForRequest(configuredRoute, { launchTicket: request.launchTicket })
      : configuredRoute;
    if (!supportsOpenAiNativeCompactionRoute(route)) {
      throw new Error('The selected Hybrid OpenAI route does not support native compaction');
    }

    const captureId = randomUUID();
    let resolveCheckpoint!: (checkpoint: HydratedCompactionCheckpoint) => void;
    let rejectCheckpoint!: (error: Error) => void;
    const captured = new Promise<HydratedCompactionCheckpoint>((resolve, reject) => {
      resolveCheckpoint = resolve;
      rejectCheckpoint = reject;
    });
    const timer = setTimeout(() => {
      rejectCheckpoint(new Error('Hybrid native checkpoint was not committed before timeout'));
    }, NATIVE_COMPACTION_TIMEOUT_MS);
    timer.unref();
    checkpointCaptures.set(captureId, resolveCheckpoint);
    const handoff = routeHandoffs.create(route);
    try {
      const headers: OutgoingHttpHeaders = {
        'content-type': 'application/json',
        'x-api-key': proxyToken,
        'x-clodex-checkpoint-capture': captureId,
        'x-clodex-route-handoff': handoff.token,
      };
      if (request.launchTicket) headers['x-clodex-launch-ticket'] = request.launchTicket;
      if (request.claudeSessionId) {
        headers['x-claude-code-session-id'] = request.claudeSessionId;
      }
      if (request.claudeAgentId) headers['x-claude-code-agent-id'] = request.claudeAgentId;
      const responseComplete = postInternalAdapter(
        port,
        headers,
        JSON.stringify({ ...request.body, model: route.aliasId, stream: false }),
      );
      const [, checkpoint] = await Promise.all([responseComplete, captured]);
      const identity = nativeCompactionIdentity(
        route,
        validatedAnthropicEffortFromRequest(request.body),
        effortPolicy,
      );
      if (!identity) throw new Error('Hybrid compaction could not identify its OpenAI account');
      return {
        checkpoint,
        accountId: identity.accountId,
        modelId: identity.modelId,
        effort: identity.resolvedEffort,
        compHash: identity.compHash,
      };
    } finally {
      clearTimeout(timer);
      checkpointCaptures.delete(captureId);
      handoff.release();
    }
  };
}

function createCatalogProxyHandle({
  port,
  token,
  routeHandoffs,
  checkpointCaptures,
  resolveRouteForRequest,
  getCatalog,
  replaceCatalog,
  close,
  effortPolicy,
}: {
  port: number;
  token: string;
  routeHandoffs: ReturnType<typeof createRouteHandoffs>;
  checkpointCaptures: Map<string, (checkpoint: HydratedCompactionCheckpoint) => void>;
  resolveRouteForRequest?: ProxyRouteRequestResolver;
  getCatalog: () => ProxyCatalogState;
  replaceCatalog: ProxyHandle['replaceCatalog'];
  close: () => Promise<void>;
  effortPolicy: UnsupportedEffortPolicy;
}): ProxyHandle {
  return {
    port,
    token,
    createRouteHandoff: routeHandoffs.create,
    compactForHybrid: createHybridCompactor({
      getCatalog,
      resolveRouteForRequest,
      checkpointCaptures,
      routeHandoffs,
      proxyToken: token,
      port,
      effortPolicy,
    }),
    resolveNativeCompactionIdentity: async (modelId, launchTicket, requestedEffort) => {
      const configured = lookupConfiguredRoute(getCatalog(), modelId);
      if (!configured) return undefined;
      const route = resolveRouteForRequest
        ? await resolveRouteForRequest(configured, { launchTicket })
        : configured;
      return nativeCompactionIdentity(route, requestedEffort, effortPolicy);
    },
    replaceCatalog,
    close,
  };
}

async function readAnthropicProxyRequest(req: Request): Promise<{
  decodedBody: Buffer;
  body: AnthropicRequest & JsonObject;
}> {
  const rawBytes = Buffer.from(await req.arrayBuffer());
  if (rawBytes.length > 50 * 1024 * 1024) throw new Error('Request body too large');
  const raw = decodeRequestBody(rawBytes, req.headers.get('content-encoding') ?? undefined);
  // SAFETY: JSON.parse returns a JSON value or throws before assignment.
  const body = JSON.parse(raw) as JsonValue;
  if (!isAnthropicRequest(body)) throw new Error('Invalid Anthropic request body');
  return { decodedBody: Buffer.from(raw), body };
}

export async function startProxyCatalog(
  routes: ProxyRoute[],
  defaultAliasId: string,
  debug = false,
  inferenceLogPath?: string,
  debugLogPath?: string,
  webSocketDiagnosticsLogPath?: string,
  modelAliases?: ProxyModelAlias[],
  resolveRouteForRequest?: ProxyRouteRequestResolver,
  port = 0,
  optimizeRequest?: ProxyRequestOptimizer,
  shouldLogWebSocketDiagnostic?: (event: ResponsesWebSocketDiagnosticEvent) => boolean,
  options: {
    effortPolicy?: UnsupportedEffortPolicy;
    /** Legacy callers may send an unresolved model id and use the catalog default. */
    allowDefaultRouteFallback?: boolean;
  } = {},
): Promise<ProxyHandle> {
  const effortPolicy = options.effortPolicy ?? DEFAULT_UNSUPPORTED_EFFORT_POLICY;
  const proxyToken = getOrCreateProxyToken();
  silenceSdkWarnings();
  let catalog = createProxyCatalogState(routes, defaultAliasId, modelAliases);
  const routeHandoffs = createRouteHandoffs();
  const checkpointCaptures = new Map<string, (checkpoint: HydratedCompactionCheckpoint) => void>();
  const plog = makeProxyLog(debug, debugLogPath);
  const reportEffortDiagnostic = createEffortDiagnosticReporter(diagnostic => plog(() => `effort-resolution ${diagnostic}`));

  const onRejection = (cause: unknown) => plog(() => `Unhandled Rejection: ${cause instanceof Error ? cause.stack || cause.message : String(cause)}`);
  const onException = (error: Error) => plog(() => `Uncaught Exception: ${error.stack || error.message}`);
  process.on('unhandledRejection', onRejection);
  process.on('uncaughtException', onException);

  let server: Bun.Server<undefined>;
  try {
    server = Bun.serve({
      hostname: '127.0.0.1',
      port,
      idleTimeout: INTERNAL_ADAPTER_KEEPALIVE_TIMEOUT_MS / 1_000,
      async fetch(req, bunServer) {
        const requestUrl = new URL(req.url);
        const requestPath = `${requestUrl.pathname}${requestUrl.search}`;
        const protocolPath = `${normalizeAnthropicGatewayPath(requestUrl.pathname)}${requestUrl.search}`;
        const response = new BunHttpResponse();
        const res: HttpResponseWriter = response;
        const run = async () => {
          plog(() => `${req.method} ${requestPath}`);

    // HEAD / — health check ping from Claude Code
    if (req.method === 'HEAD') {
      res.writeHead(200);
      res.end();
      return;
    }

    // GET /v1/models — Claude Code validates the model on startup and populates /model picker
    if (req.method === 'GET' && protocolPath.startsWith('/v1/models')) {
      const requestCatalog = catalog;
      const modelPathMatch = protocolPath.match(/^\/v1\/models\/([^?]+)/);
      if (modelPathMatch) {
        const id = decodeURIComponent(modelPathMatch[1]!);
        const route = lookupConfiguredRoute(requestCatalog, id);
        if (route) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(formatAnthropicModelEntry(route.aliasId, route.displayName, route.contextWindow)));
        } else {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { type: 'not_found_error', message: `Model '${id}' not found` } }));
        }
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(requestCatalog.modelsPayload);
      }
      return;
    }

    const messagesEndpoint = anthropicMessagesEndpoint(protocolPath);

    // Anthropic message creation and token counting are distinct endpoints.
    if (req.method === 'POST' && messagesEndpoint) {
      bunServer.timeout(req, 0);
      const inboundKey = req.headers.get('x-api-key')
        ?? req.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim()
        ?? null;
      const ticketPrefix = `${proxyToken}.`;
      const launchTicketFromKey = inboundKey?.startsWith(ticketPrefix)
        ? inboundKey.slice(ticketPrefix.length)
        : undefined;
      if (inboundKey !== proxyToken && !launchTicketFromKey) {
        anthropicError(res, 401, 'Invalid proxy token');
        return;
      }

      const clientAbort = new AbortController();
      const abortForClientDisconnect = () => {
        if (!clientAbort.signal.aborted) clientAbort.abort(new Error('Client disconnected'));
      };
      req.signal.addEventListener('abort', abortForClientDisconnect, { once: true });
      response.setClientCancelHandler(abortForClientDisconnect);

      let decodedBody: Buffer;
      let anthropicBody: AnthropicRequest & JsonObject;
      try {
        ({ decodedBody, body: anthropicBody } = await readAnthropicProxyRequest(req));
      } catch {
        anthropicError(res, 400, 'Invalid JSON body');
        return;
      }

      const originalModel = anthropicBody.model;
      const requestCatalog = catalog;
      const clientWantsStream = Boolean(anthropicBody.stream);
      const forwardedRequestId = req.headers.get('x-relay-request-id') ?? undefined;
      const relayRequestId = forwardedRequestId ?? randomUUID();

      // Per-request route resolution: look up the alias, fall back to default
      const resolvedRoute = resolveProxyRequestRoute(requestCatalog, originalModel, req.headers, routeHandoffs);
      const configuredModelUnavailable = isString(originalModel)
        && (
          normalizeRouteLookupId(originalModel).startsWith('clodex:')
          || requestCatalog.configuredAliasNames.has(proxyModelAliasLookupId(originalModel))
        );
      if (
        !resolvedRoute
        && isString(originalModel)
        && (configuredModelUnavailable || options.allowDefaultRouteFallback === false)
      ) {
        anthropicError(
          res,
          400,
          routeUnavailableMessage(
            originalModel,
            requestCatalog.unavailableAliasReasons.get(proxyModelAliasLookupId(originalModel)),
          ),
        );
        return;
      }
      let route = resolvedRoute ?? requestCatalog.defaultRoute;
      if (resolveRouteForRequest) {
        const launchTicketFromHeader = req.headers.get('x-clodex-launch-ticket') ?? undefined;
        try {
          route = await resolveRouteForRequest(route, {
            launchTicket: launchTicketFromHeader ?? launchTicketFromKey,
          });
        } catch (error) {
          anthropicError(
            res,
            401,
            error instanceof Error ? error.message : 'Managed account is unavailable',
          );
          return;
        }
      }
      const claudeSessionIdHeader = req.headers.get('x-claude-code-session-id') ?? undefined;
      const claudeAgentIdHeader = req.headers.get('x-claude-code-agent-id') ?? undefined;
      const checkpointCapture = checkpointCaptures.get(
        req.headers.get('x-clodex-checkpoint-capture') ?? '',
      );
      const claudeSessionId = extractClaudeSessionId(anthropicBody, claudeSessionIdHeader);
      const processingMode = requestedProcessingMode(route, anthropicBody);
      // The readable Fable half sees the exact inbound prefix. Its hidden
      // native partner must not let Secondwind rewrite that prefix underneath it.
      if (optimizeRequest && !checkpointCapture) {
        try {
          const optimizedBody = await optimizeRequest({
            requestId: relayRequestId,
            body: decodedBody,
            request: anthropicBody,
            endpoint: messagesEndpoint,
            claudeSessionId,
            claudeAgentId: claudeAgentIdHeader,
            route,
            processingMode,
          });
          if (optimizedBody !== decodedBody) {
            // SAFETY: JSON.parse returns a JSON value or throws before assignment.
            const optimized = JSON.parse(optimizedBody.toString('utf8')) as JsonValue;
            anthropicBody = isAnthropicRequest(optimized) ? optimized : anthropicBody;
          }
        } catch {
          // Optional optimization must not block or alter the original request.
        }
      }
      if (route.modelFormat !== 'anthropic' && !isTranslatableAnthropicRequest(anthropicBody))
        return anthropicError(res, 400, 'Invalid Anthropic request body');
      if (
        messagesEndpoint === 'count_tokens'
        && (route.modelFormat !== 'anthropic' || route.compatibility?.supportsCountTokens === false)
      ) {
        const inputTokens = estimateAnthropicInputTokens(anthropicBody);
        plog(() => `token-count: local estimate model=${originalModel} input_tokens=${inputTokens}`);
        res.setHeader('x-relay-token-count-source', 'local-estimate');
        sendJson(res, 200, { input_tokens: inputTokens });
        return;
      }

      let upstreamUrl = route.upstreamUrl;
      if (route.modelFormat === 'anthropic') {
        upstreamUrl = canonicalAnthropicBaseUrl(upstreamUrl) ?? '';
        if (!upstreamUrl) {
          anthropicError(res, 400, 'Invalid provider baseUrl: expected a safe credential URL');
          return;
        }
      }

      let apiKey = route.apiKey;
      if (route.authType === 'oauth' && route.refreshToken) {
        try {
          const current = await route.refreshToken();
          if (!current) throw new Error('credential is missing');
          apiKey = current;
          route.apiKey = current;
        } catch (err) {
          plog(() =>
            `oauth credential unavailable: ${err instanceof Error ? err.message : String(err)}`,
          );
          anthropicError(res, 401, 'OAuth credential is unavailable');
          return;
        }
      }
      const routeAuthType = route.authType ?? 'api';

      plog(() =>
        `POST /v1/messages - alias=${originalModel} route=${route.realModelId} format=${route.modelFormat} key=${routeAuthType === 'none' ? 'none' : apiKey ? `len:${apiKey.length}` : 'MISSING'}`,
      );

      const usesSdkAdapter = isSdkMigratedNpm(route.npm);

      const providerBody = route.modelFormat === 'anthropic'
        ? stripOpenAiPrivateStateForAnthropic(anthropicBody)
        : anthropicBody;

      if (messagesEndpoint === 'count_tokens') {
        await forwardAnthropicTokenCount({
          req, res, body: providerBody, route, upstreamUrl, apiKey,
          requestedModelId: isString(originalModel) ? originalModel : undefined,
          authType: routeAuthType, effortPolicy, reportEffortDiagnostic,
          signal: clientAbort.signal, plog,
        });
        return;
      }

      if (!apiKey && routeAuthType !== 'none' && !usesSdkAdapter) {
        anthropicError(res, 401, 'Missing API key');
        return;
      }

      if (route.modelFormat === 'anthropic') {
        const forwardBody = applyProxyRouteEffort(res, providerBody, route, effortPolicy, reportEffortDiagnostic);
        if (!forwardBody) return;
        const targetUrl = `${upstreamUrl}/v1/messages`;
        const requestedModelId = isString(originalModel) ? originalModel : undefined;
        const capability = anthropicRouteCapability(req, requestedModelId, route);
        const suppression = resolveNativeIdentitySuppression(upstreamUrl);
        plog(() =>
          `anthropic-passthrough: model=${route.realModelId}, stream=${clientWantsStream}, `
          + `auth=${routeAuthType}, native-identity=suppressed(${suppression.reason}), `
          + `capability-beta=${resolveCapabilityBetaTokens({ ...capability, url: targetUrl, body: forwardBody }).join('|') || 'none'}`,
        );

        try {
          await relayAnthropicMessages(res, targetUrl, forwardBody, apiKey, clientWantsStream, {
            authType: routeAuthType,
            anthropicAuthMode: route.anthropicAuthMode,
            log: message => plog(message),
            extraHeaders: route.headers,
            capability,
            refreshToken: route.refreshToken,
            onTokenRefreshed: refreshed => { route.apiKey = refreshed; },
            signal: clientAbort.signal,
            responseModelOverride: resolvedRoute ? responseModelOverride(requestedModelId, route) : undefined,
            onUpstreamError: inferenceLogPath
              ? (statusCode, errorContent) => writeInferenceResponseErrorLog(inferenceLogPath, {
                  modelId: originalModel,
                  provider: route.providerId ?? route.aliasId.split(':')[1] ?? 'unknown',
                  route: 'passthrough',
                  statusCode,
                  errorContent,
                })
              : undefined,
          });
        } catch (err) {
          if (clientAbort.signal.aborted) return;
          const message = err instanceof UpstreamUnreachableError ? err.message : String(err);
          plog(() => `anthropic-passthrough error: ${message}`);
          anthropicError(res, 502, message);
        }
        return;
      }

      // ── SDK-backed providers (Vercel AI SDK) ────────────────────────
      // OpenCode-assigned npm packages route through the SDK, which owns wire
      // format, endpoint selection, and provider quirks.
      if (usesSdkAdapter) {
        const openAiOAuth = route.npm === '@ai-sdk/openai' && route.authType === 'oauth';
        if (inferenceLogPath && !forwardedRequestId) {
          writeInferenceRequestLog(inferenceLogPath, {
            requestId: relayRequestId,
            claudeSessionId,
            accountId: route.metricsAccountId,
            processingMode,
            modelId: isString(originalModel) ? originalModel : 'unknown',
            resolvedModelId: route.realModelId,
            effort: anthropicEffortFromRequest(anthropicBody),
            provider: route.providerId ?? route.aliasId.split(':')[1] ?? 'unknown',
            route: 'translated',
            stream: clientWantsStream,
          });
        }
        const translationLifecycle = createTranslationLifecycle(
          inferenceLogPath,
          relayRequestId,
          claudeSessionId,
          originalModel,
          route.providerId ?? route.aliasId.split(':')[1] ?? 'unknown',
          !forwardedRequestId,
          route.metricsAccountId,
          processingMode,
          route.realModelId,
        );
        const cancelTranslation = () => translationLifecycle?.cancel('downstream_client_abort');
        if (clientAbort.signal.aborted) cancelTranslation();
        else clientAbort.signal.addEventListener('abort', cancelTranslation, { once: true });
        let responseStreamRetryCount = 0;
        const { transaction: streamTransaction, ensureHeaders: ensureStreamHeaders, state: streamState } =
          prepareAgentStreamTransaction(
            clientWantsStream, res, translationLifecycle, plog,
          );
        const runSdkRequest = async (): Promise<void> => {
          const estimatedInputTokens = estimateAnthropicInputTokens(anthropicBody);
          const onPromptTokens = (total: number): void => reportRoutePricingBoundary(route, total);
          const claudeCompactionRequest = openAiOAuth && isClaudeCodeCompactRequest(anthropicBody);
          const compactionMode = routeCompactionMode(route);
          const forceCompaction = claudeCompactionRequest && compactionMode !== 'portable';
          const { reasoningMetadata, privateStateTarget } = sdkRouteReasoningContext(
            route, anthropicBody, apiKey, effortPolicy,
          );
          const params = sdkTranslateRequest(anthropicBody, route.npm!, {
            effortPolicy,
            onEffortResolution: diagnostic => setEffortDiagnosticHeader(res, reportEffortDiagnostic, diagnostic),
            openAiOAuth,
            processingMode,
            claudeSessionId,
            maxTools: maxToolsForNpm(route.npm),
            reasoningMetadata,
            openAiPrivateStateTarget: privateStateTarget,
          });
          plog(() =>
            `sdk: npm=${route.npm} model=${route.realModelId}, stream=${clientWantsStream}, ` +
            `tools=${anthropicBody.tools?.length ?? 0}, msgs=${params.messages.length}`,
          );
          const model = await createLanguageModel({
            npm: route.npm!,
            modelId: route.realModelId,
            apiKey,
            baseURL: route.baseURL,
            providerId: route.providerId ?? route.aliasId,
            authType: route.authType,
            oauthAccountId: route.oauthAccountId,
            providerData: route.providerData,
            headers: route.headers,
            useResponsesLite: route.useResponsesLite,
            compatibility: route.compatibility,
            openAiCompactThreshold: openAiOAuth
              ? routeNativeCompactionThreshold(route, compactionMode)
              : undefined,
            compactionMode,
            compHash: route.compHash,
            openAiContextWindow: openAiOAuth ? resolveContextWindow(route.realModelId, route.contextWindow) : undefined,
            onDebug: (msg: string) => plog(() => msg),
            onWebSocketDiagnostic: webSocketDiagnosticsLogPath
              ? event => {
                  if (shouldLogWebSocketDiagnostic?.(event) === false) return;
                  writeWebSocketDiagnosticLog(webSocketDiagnosticsLogPath, event);
                }
              : undefined,
            claudeSessionId,
          });
          translationLifecycle?.dispatched();
          if (clientWantsStream) {
            const keepAliveMs =
              Number(process.env.CLODEX_STREAM_KEEPALIVE_INTERVAL_MS) || STREAM_KEEPALIVE_INTERVAL_MS;
            streamState.lastDownstreamWriteAt = Date.now();
            let lastUpstreamPartAt = Date.now();
            const writeStreamChunk = (chunk: string) => {
              streamTransaction.write(chunk);
            };
            // Protocol pings bypass model-output accounting and replay gates.
            const keepAlive = startStreamKeepAlive({
              response: res,
              transactionEnabled: streamTransaction.enabled,
              ensureHeaders: ensureStreamHeaders,
              lastDownstreamWriteAt: streamState,
              lastUpstreamPartAt: () => lastUpstreamPartAt,
              intervalMs: keepAliveMs,
              log: plog,
            });
            let finalUsage: ProcessingUsage | undefined;
            let providerUsage: typeof finalUsage;
            try {
              await withResponsesWebSocketDiagnosticContext(
                {
                  requestId: relayRequestId,
                  claudeSessionId,
                  claudeAgentId: claudeAgentIdHeader,
                  estimatedInputTokens,
                  claudeCompactionRequest,
                  forceCompaction,
                  onCompactionCheckpoint: checkpointCapture,
                  stageCompactionCheckpoint: Boolean(checkpointCapture),
                },
                () => streamAnthropicResponse(
                  model,
                  params,
                  originalModel,
                  writeStreamChunk,
                  plog,
                  {
                    onPart: partType => {
                      lastUpstreamPartAt = Date.now();
                      translationLifecycle?.onPart(partType);
                      commitProviderStreamLive(streamTransaction, route.providerId, partType);
                    },
                    onUsage: usage => { finalUsage = usage; },
                    onProviderUsage: usage => { providerUsage = usage; },
                    onPromptTokens,
                    initialInputTokens: estimatedInputTokens,
                    logicalInputTokens: compactionMode === 'hybrid' ? estimatedInputTokens : undefined,
                    openAiPrivateStateTarget: privateStateTarget,
                    abortSignal: clientAbort.signal,
                  },
                ),
              );
              streamTransaction.commit();
            } finally {
              clearInterval(keepAlive);
            }
            logFastServiceTier(plog, processingMode, providerUsage ?? finalUsage);
            translationLifecycle?.complete(providerUsage ?? finalUsage);
            if (!res.headersSent) writeStreamChunk('');
            res.end();
          } else {
            // ChatGPT's Codex backend (OpenAI OAuth) rejects non-streaming requests
            // outright ("Stream must be set to true"), so always stream internally
            // for it and collect the result, regardless of what the client asked for.
            let providerUsage: ProcessingUsage | undefined;
            const anthropicResponse = await withResponsesWebSocketDiagnosticContext(
              {
                requestId: relayRequestId,
                claudeSessionId,
                claudeAgentId: claudeAgentIdHeader,
                estimatedInputTokens,
                claudeCompactionRequest,
                forceCompaction,
                onCompactionCheckpoint: checkpointCapture,
                stageCompactionCheckpoint: Boolean(checkpointCapture),
              },
              () => generateAnthropicResponse(model, params, originalModel, {
                  forceStream: openAiOAuth,
                  abortSignal: clientAbort.signal,
                  onPart: partType => translationLifecycle?.onPart(partType),
                  onPromptTokens,
                  onProviderUsage: usage => { providerUsage = usage; },
                  logicalInputTokens: compactionMode === 'hybrid' ? estimatedInputTokens : undefined,
                  openAiPrivateStateTarget: privateStateTarget,
                }),
            );
            translationLifecycle?.onOutput(JSON.stringify(anthropicResponse));
            const responseUsage = anthropicResponse.usage;
            logFastServiceTier(plog, processingMode, providerUsage ?? responseUsage);
            translationLifecycle?.complete(providerUsage ?? responseUsage);
            sendJson(res, 200, anthropicResponse);
          }
        };

        let sdkAttempt = 0;
        const handleSdkError = async (
          cause: unknown,
        ): Promise<'retry' | 'cancelled' | 'done'> => {
          if (clientAbort.signal.aborted) {
            translationLifecycle?.cancel();
            return 'cancelled';
          }
          const message = formatUpstreamError(cause);
          const details = sdkUpstreamErrorDetails(cause);
          const upstreamStatus = details?.statusCode ?? upstreamHttpStatus(cause, message);
          const replacement = await resolveOAuthRetryReplacement(
            openAiOAuth,
            upstreamStatus,
            sdkAttempt,
            !streamTransaction.replaySafe,
            apiKey,
            route.refreshToken,
          );
          if (replacement) {
            apiKey = replacement;
            route.apiKey = replacement;
            sdkAttempt += 1;
            plog(() => 'sdk oauth credential replaced after 401; retrying once');
            return 'retry';
          }
          const clientRetryable = details?.isRetryable
            ?? isTransientUpstreamStatus(upstreamStatus);
          const daemonRetryable = isResponseStreamRetryEligible(
            clientRetryable && details?.planUsageLimit !== true,
            details?.retryAfterSeconds,
          );
          if (shouldRetryResponseStream(
            streamTransaction, daemonRetryable, responseStreamRetryCount,
          )) {
            responseStreamRetryCount += 1;
            translationLifecycle?.retry(
              responseStreamRetryCount, RESPONSE_STREAM_MAX_RETRIES,
              streamTransaction.discard() ?? 0, details?.transportCode,
            );
            const retryDelayMs = responseStreamRetryDelayMs(
              responseStreamRetryCount,
              details?.retryAfterSeconds,
            );
            if (!await waitForResponseStreamRetry(retryDelayMs, clientAbort.signal)) {
              translationLifecycle?.cancel();
              return 'cancelled';
            }
            return 'retry';
          }
          const partialResponse = !streamTransaction.replaySafe;
          const replaySafe = !partialResponse;
          const recoveryAction = partialResponse
            ? clientRetryable ? 'client_auto_retry_turn' : 'client_retry_turn'
            : clientRetryable ? 'client_retry_request' : 'none';
          translationLifecycle?.fail(
            cause instanceof Error ? cause.name : 'UpstreamError',
            sdkTranslationErrorSignature(cause),
            details?.transportCode,
            { partialResponse, replaySafe, recoveryAction },
          );
          const contextLengthExceeded = upstreamStatus === 400
            && isContextLengthExceededError(cause, message);
          let clientMessage = contextLengthExceeded
            ? anthropicPromptTooLongMessage(
                anthropicBody,
                resolveContextWindow(route.realModelId, route.contextWindow),
              )
            : message;
          if (partialResponse) {
            clientMessage += clientRetryable
              ? ' The upstream stream ended after partial output. Claude Code can automatically retry this transient interruption; Clodex did not replay it server-side because doing so could duplicate text or tool calls.'
              : ' The upstream stream ended after partial output. Clodex did not replay the request because doing so could duplicate text or tool calls; retry or continue the turn in Claude Code.';
          }
          plog(() => `sdk error: ${message}${details?.errorContent ? ` — body: ${details.errorContent}` : ''}`);
          if (inferenceLogPath && upstreamStatus >= 400) {
            const errorEntry: Parameters<typeof writeInferenceResponseErrorLog>[1] = {
              modelId: originalModel,
              provider: route.providerId ?? route.aliasId.split(':')[1] ?? 'unknown',
              route: 'translated',
              statusCode: upstreamStatus,
              errorContent: details?.errorContent ?? message,
              isRetryable: clientRetryable,
              attemptCount: details?.attemptCount,
              partialResponse,
              replaySafe,
              recoveryAction,
            };
            if (relayRequestId) errorEntry.requestId = relayRequestId;
            if (claudeSessionId) errorEntry.claudeSessionId = claudeSessionId;
            if (claudeAgentIdHeader) errorEntry.claudeAgentId = claudeAgentIdHeader;
            writeInferenceResponseErrorLog(inferenceLogPath, errorEntry);
          }
          if (!res.headersSent) {
            if (details?.retryAfterSeconds !== undefined) {
              res.setHeader('retry-after', String(details.retryAfterSeconds));
            }
            anthropicError(
              res,
              upstreamStatus === 500 ? 502 : upstreamStatus,
              clientMessage,
              contextLengthExceeded ? relayRequestId : undefined,
            );
          } else {
            const errorType = anthropicErrorType(upstreamStatus);
            res.write(`event: error\ndata: ${JSON.stringify({
              type: 'error',
              error: { type: errorType, message: clientMessage },
              request_id: relayRequestId,
            })}\n\n`);
            res.end();
          }
          return 'done';
        };

        const outcome = await runSdkRequestWithRecovery(runSdkRequest, handleSdkError);
        if (outcome === 'cancelled') return;
        return;
      }

      // Non-anthropic route without a registered SDK npm — misconfigured route.
      anthropicError(res, 500, `No SDK provider configured for model ${originalModel} (npm=${route.npm ?? 'none'})`);
      return;
    }

    // Everything else → 404
    anthropicError(res, 404, `Unknown endpoint: ${req.method} ${requestPath}`);
        };
        void run().catch(error => {
          plog(() => `request handler failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
          if (!response.headersSent) {
            anthropicError(res, 500, 'Internal proxy error');
          } else {
            response.destroy(error instanceof Error ? error : new Error(String(error)));
          }
        });
        return response.response;
      },
    });
  } catch (error) {
    process.off('unhandledRejection', onRejection);
    process.off('uncaughtException', onException);
    throw error;
  }
  const boundPort = await requireReachableProxyServer(server, onRejection, onException);
  plog(() => `started on port ${boundPort}, catalog=${routes.length} model(s), default=${catalog.defaultRoute.aliasId}`);
  return createCatalogProxyHandle({
    port: boundPort, token: proxyToken, routeHandoffs, checkpointCaptures, resolveRouteForRequest, effortPolicy,
    getCatalog: () => catalog,
    replaceCatalog: (nextRoutes, nextDefaultAliasId, nextModelAliases) => {
      catalog = createProxyCatalogState(
        nextRoutes,
        nextDefaultAliasId,
        nextModelAliases,
      );
      plog(() =>
        `catalog replaced: ${nextRoutes.length} model(s), default=${catalog.defaultRoute.aliasId}`,
      );
    },
    close: async () => {
      process.off('unhandledRejection', onRejection);
      process.off('uncaughtException', onException);
      await server.stop(true);
    },
  });
}

/** Single-model proxy — backward-compatible wrapper around startProxyCatalog. */
export function startProxy(
  completionsUrl: string,
  modelId: string,
  debug = false,
  contextWindow?: number,
  sdk?: {
    npm?: string;
    baseURL?: string;
    upstreamModelId?: string;
    providerId?: string;
    authType?: 'api' | 'oauth' | 'none';
    oauthAccountId?: string;
    providerData?: Record<string, ProviderDataValue>;
    refreshToken?: ProxyRoute['refreshToken'];
    modelFormat?: 'anthropic' | 'openai';
    supportedParameters?: string[];
    reasoning?: boolean;
    interleavedReasoningField?: string;
    useResponsesLite?: boolean;
    compatibility?: ModelRuntimeCompatibility;
    anthropicAuthMode?: AnthropicAuthMode;
    processingMode?: ApiProcessingMode;
    headers?: Record<string, string>;
    pricingBoundary?: number;
  },
  apiKey?: string,
  options: { effortPolicy?: UnsupportedEffortPolicy } = {},
): Promise<ProxyHandle> {
  const bareModelId = stripOneMContextSuffix(modelId);
  const clientModelId = claudeCodeClientModelId(modelId, contextWindow);
  return startProxyCatalog([{
    aliasId: clientModelId,
    realModelId: sdk?.upstreamModelId ?? bareModelId,
    displayName: bareModelId,
    upstreamUrl: completionsUrl,
    apiKey: apiKey ?? '',
    modelFormat: sdk?.modelFormat ?? 'openai',
    contextWindow,
    pricingBoundary: sdk?.pricingBoundary,
    npm: sdk?.npm,
    baseURL: sdk?.baseURL,
    providerId: sdk?.providerId,
    authType: sdk?.authType,
    oauthAccountId: sdk?.oauthAccountId,
    providerData: sdk?.providerData,
    refreshToken: sdk?.refreshToken,
    supportedParameters: sdk?.supportedParameters,
    reasoning: sdk?.reasoning,
    interleavedReasoningField: sdk?.interleavedReasoningField,
    useResponsesLite: sdk?.useResponsesLite,
    compatibility: sdk?.compatibility,
    anthropicAuthMode: sdk?.anthropicAuthMode,
    processingMode: sdk?.processingMode,
    headers: sdk?.headers,
  }], clientModelId, debug, undefined, undefined, undefined, undefined, undefined, 0, undefined, undefined, options);
}
