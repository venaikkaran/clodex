import { randomUUID } from 'node:crypto';
import type { FetchFunction } from '@ai-sdk/provider-utils';
import { outboundProxyUrlForTarget } from '../transport/outbound-proxy.js';
import { loadBunNativeWebSocket } from '../transport/bun-websocket.js';
import { isBigInt, isBoolean, isFunction, isNumber, isString, isSymbol, isUndefined } from '../runtime/type-guards.js';
import {
  compactResponsesWindow,
  resolveOpenAiCompactionRearmThreshold,
  ResponsesCompactionError,
  type ResponsesCompactionUsage,
} from './responses-compaction.js';
import {
  approximateResponsesItemsTokens,
  estimatedRebasedInputTokens,
  ResponsesOverflowRecoverySession,
  type OverflowRecoveryReason,
  type OverflowRecoverySource,
} from './responses-overflow-recovery.js';
import {
  RESPONSES_COMPACTION_CHECKPOINT_TTL_MS,
  RESPONSES_COMPACTION_DURABLE_CHECKPOINT_TTL_MS,
  diagnosticContext,
} from './responses-websocket/types.js';
import type {
  ResponsesWebSocketDiagnosticEvent,
  JsonObject,
  JsonValue,
  RequestContext,
  ConnectionEntry,
  HydratedCompactionCheckpoint,
} from './responses-websocket/types.js';
import type {
  ResponsesWebSocketFetchOptions,
} from './responses-websocket/api/public.js';
import {
  allocateLineageDebugId,
  peekNextConnectionDebugId,
  connectionEntries,
  connectionCount,
  connectionCountByGeneration,
  checkpointEntries,
  persistCompactionCheckpoint,
  syntheticClaudeCompactionSummary,
  syntheticAssistantMessage,
  syntheticClaudeCompactionResponse,
  loadCompactionCheckpointStore,
  hydrateCompactionCheckpoint,
  debugKey,
  emitDiagnostic,
  repartitionEntry,
} from './responses-websocket/state.js';
import {
  changedPromptFields,
  instructionChangeSummary,
  inputArray,
} from './responses-websocket/fingerprint.js';
import {
  conversationItemKind,
  retainedUserMessages,
  compactionSummaryHash,
  conversationItemHash,
} from './responses-websocket/continuation.js';
import {
  finalizeResponsesSession,
  planResponsesSessionHead,
  responsesSessionDecisionMetadata,
  type ResponsesSessionDecision,
} from './responses-websocket/session-planner.js';
import { boundedDiagnosticIdentifier, closeContext } from './responses-websocket/protocol.js';
import {
  beginRecycledLineage,
  deleteEntry,
  cleanupExpiredConnections,
  evictOldestIdleGeneration,
  reusableCacheAffinityHead,
  dispatchContext,
  createConnection,
} from './responses-websocket/transport.js';
import { createOverflowRecoveryHandler } from './responses-websocket/overflow/recovery-handler.js';
import { runCompactionTrigger } from './responses-websocket/compaction/trigger.js';
import {
  checkpointStoreDirectory,
  prepareResponsesRequest,
  resolveWebSocketOptions,
} from './responses-websocket/request/setup.js';
import { withRehomedInstructionPrefix } from './responses-websocket/request/instructions.js';

export * from './responses-websocket/api/public.js';

function runtimeTypeName<Value>(value: Value): string {
  if (value instanceof Error) return value.name;
  if (isUndefined(value)) return 'undefined';
  if (isString(value)) return 'string';
  if (isNumber(value)) return 'number';
  if (isBoolean(value)) return 'boolean';
  if (isBigInt(value)) return 'bigint';
  if (isSymbol(value)) return 'symbol';
  if (isFunction(value)) return 'function';
  return 'object';
}

function compactionErrorDiagnostic(error: ResponsesCompactionError | undefined): JsonObject {
  return {
    statusCode: error?.statusCode,
    failureClass: error?.failureClass,
    errorCode: boundedDiagnosticIdentifier(error?.errorCode),
    providerErrorType: boundedDiagnosticIdentifier(error?.errorType),
    errorFingerprint: error?.errorFingerprint,
  };
}

interface NativeCompactionInputPlan {
  claudeCompactionRequest: boolean;
  forceCompaction: boolean;
  excludedNativeInputItems: number;
  nativeCompactionPayload: JsonObject;
  error?: Response;
}

function nativeCompactionInputError(code: string, message: string, status: number): Response {
  return new Response(JSON.stringify({
    error: { type: status === 400 ? 'invalid_request_error' : 'compaction_error', code, message },
  }), { status, headers: { 'content-type': 'application/json' } });
}

function hybridCoordinatorError(
  plan: NativeCompactionInputPlan,
  options: ResponsesWebSocketFetchOptions,
  diagnostic: ReturnType<typeof diagnosticContext.getStore>,
): Response | undefined {
  if (!plan.forceCompaction
    || !plan.claudeCompactionRequest
    || options.compactionMode !== 'hybrid'
    || diagnostic?.stageCompactionCheckpoint === true
    || diagnostic?.claudeAgentId) return undefined;
  return nativeCompactionInputError(
    'hybrid_compaction_coordinator_required',
    'Main-thread Hybrid compaction must be coordinated by the Clodex Anthropic endpoint',
    503,
  );
}

function compactedInputTokenEstimate(
  input: JsonValue[],
  providerOutput: JsonValue[],
  usage?: ResponsesCompactionUsage,
): number {
  return usage?.outputTokens === undefined
    ? approximateResponsesItemsTokens(input)
    : usage.outputTokens + Math.max(
        0,
        approximateResponsesItemsTokens(input) - approximateResponsesItemsTokens(providerOutput),
      );
}

async function compactWithRetainedUserInput(
  compact: (payload: JsonObject, timeoutMs: number) => Promise<{
    output: JsonValue[];
    usage?: ResponsesCompactionUsage;
  }>,
  payload: JsonObject,
  timeoutMs: number,
) {
  const result = await compact(payload, timeoutMs);
  return { ...result, retainedInput: retainedUserMessages(inputArray(payload)) };
}

function nativeCompactionInputPlan(
  payload: JsonObject,
  options: ResponsesWebSocketFetchOptions,
  diagnostic: ReturnType<typeof diagnosticContext.getStore>,
  checkpointKey: string | undefined,
  checkpointStoreDir: string | undefined,
): NativeCompactionInputPlan {
  const claudeCompactionRequest = diagnostic?.claudeCompactionRequest
    ?? diagnostic?.forceCompaction === true;
  const forceCompaction = options.compactionMode === 'portable'
    ? false
    : diagnostic?.forceCompaction === true;
  if (forceCompaction && (!checkpointKey || !checkpointStoreDir)) {
    return {
      claudeCompactionRequest, forceCompaction, excludedNativeInputItems: 0,
      nativeCompactionPayload: payload,
      error: nativeCompactionInputError(
        'native_compaction_checkpoint_store_unavailable',
        'OpenAI native compaction needs a durable session checkpoint store',
        503,
      ),
    };
  }
  if (forceCompaction && inputArray(payload).length === 0) {
    return {
      claudeCompactionRequest, forceCompaction, excludedNativeInputItems: 0,
      nativeCompactionPayload: payload,
      error: nativeCompactionInputError(
        'native_compaction_input_required',
        'OpenAI native compaction needs readable session input',
        400,
      ),
    };
  }
  // Claude's final item is its readable-summary instruction. Anthropic keeps
  // it; OpenAI compacts only the completed conversation prefix before it.
  const excludedNativeInputItems = forceCompaction && claudeCompactionRequest ? 1 : 0;
  const nativeCompactionPayload = excludedNativeInputItems > 0
    ? { ...payload, input: inputArray(payload).slice(0, -1) }
    : payload;
  return {
    claudeCompactionRequest,
    forceCompaction,
    excludedNativeInputItems,
    nativeCompactionPayload,
    error: forceCompaction && inputArray(nativeCompactionPayload).length === 0
      ? nativeCompactionInputError(
          'native_compaction_history_required',
          'OpenAI native compaction needs conversation history before the compact instruction',
          400,
        )
      : undefined,
  };
}

function claudeCompactionCheckpoint(options: {
  stage: boolean;
  checkpointId: string;
  checkpointKey: string;
  requestInput: JsonValue[];
  nativeRequestInput: JsonValue[];
  compactedInputBase: JsonValue[];
  assistantItem: JsonObject;
  summaryHash: string;
  compactionOutputTokens?: number;
  promptFieldHashes: Record<string, string>;
  instructionsSnapshot?: string;
  now: number;
  checkpointStoreDir?: string;
}): HydratedCompactionCheckpoint {
  const coveredInput = options.stage ? options.nativeRequestInput : options.requestInput;
  const expectedAssistant = options.stage ? [] : [options.assistantItem];
  return {
    connectionId: 0,
    lineageId: allocateLineageDebugId(),
    lineageKey: randomUUID(),
    key: options.checkpointKey,
    requestInput: coveredInput,
    expectedAssistant,
    requestInputHashes: coveredInput.map(conversationItemHash),
    requestInputKinds: coveredInput.map(conversationItemKind),
    expectedAssistantHashes: expectedAssistant.map(conversationItemHash),
    expectedAssistantKinds: expectedAssistant.map(conversationItemKind),
    compactedInput: options.stage
      ? options.compactedInputBase
      : [...options.compactedInputBase, options.assistantItem],
    lastInputTokens: options.compactionOutputTokens,
    postCompactionInputTokens: options.compactionOutputTokens,
    claudeCompactionSummaryHash: options.stage ? undefined : options.summaryHash,
    promptFieldHashes: options.promptFieldHashes,
    instructionsSnapshot: options.instructionsSnapshot,
    lastUsedAt: options.now,
    ttlMs: options.checkpointStoreDir
      ? RESPONSES_COMPACTION_DURABLE_CHECKPOINT_TTL_MS
      : RESPONSES_COMPACTION_CHECKPOINT_TTL_MS,
    checkpointStoreDir: options.checkpointStoreDir,
    retention: options.stage ? 'cache' : 'locked',
    markerId: options.stage ? undefined : options.checkpointId,
  };
}

function liveContinuationInputTokens(
  entry: ConnectionEntry | undefined,
  delta: JsonValue[] | undefined,
): number | undefined {
  return entry?.responseId && delta && entry.lastInputTokens !== undefined
    ? entry.lastInputTokens + approximateResponsesItemsTokens([
        ...(entry.expectedAssistant ?? []),
        ...delta,
      ])
    : undefined;
}

function checkpointContinuationInputTokens(
  checkpoint: HydratedCompactionCheckpoint | undefined,
  delta: JsonValue[] | undefined,
): number | undefined {
  if (!checkpoint || !delta || checkpoint.lastInputTokens === undefined) return undefined;
  return checkpoint.lastInputTokens + approximateResponsesItemsTokens([
    ...checkpoint.compactedInput.slice(
      Math.max(0, checkpoint.compactedInput.length - checkpoint.expectedAssistantHashes.length),
    ),
    ...delta,
  ]);
}

function checkpointNotNeededResponse(): Response {
  const checkpointId = randomUUID();
  const text = 'OpenAI native compaction is not needed for this conversation yet.';
  return syntheticClaudeCompactionResponse(
    `clodex_compact_not_needed_${checkpointId}`,
    syntheticAssistantMessage(`msg_${checkpointId}`, text),
    text,
    undefined,
  );
}

/**
 * Build a fetch transport backed by persistent, session-aware Responses sockets.
 * Each returned Response still represents exactly one AI SDK request.
 */
export function createResponsesWebSocketFetch(
  wsUrl: string,
  log?: (message: string) => void,
  options: ResponsesWebSocketFetchOptions = {},
): FetchFunction {
  const debug = (message: string) => { try { log?.(`ws: ${message}`); } catch { /* ignore */ } };
  let standaloneCompactionNotFound = false;
  const resolvedOptions = resolveWebSocketOptions(options);
  // Durable native state must never remain active after the user disables the
  // native compaction opt-in, even if a caller accidentally supplies a path.
  const checkpointStoreDir = checkpointStoreDirectory(options);

  // SAFETY: This async implementation matches the provider-utils FetchFunction contract.
  return (async (requestUrl, init): Promise<Response> => {
    const WebSocket = options.webSocketConstructor
      ?? loadBunNativeWebSocket();
    const proxyUrl = outboundProxyUrlForTarget(wsUrl);
    const diagnosticCorrelation = diagnosticContext.getStore();
    const {
      headers,
      payload,
      partitionKey,
      cacheAffinityKey,
      checkpointKey,
      promptFingerprint,
      promptFieldHashes,
      instructionsSnapshot,
      rehomedInstructions,
    } = prepareResponsesRequest(wsUrl, init, options, diagnosticCorrelation);
    if (rehomedInstructions) {
      emitDiagnostic(options, {
        event: 'ws_instructions_rehomed',
        outcome: 'completed',
        originalCharacters: rehomedInstructions.originalCharacters,
        chunkCount: rehomedInstructions.chunkCount,
        largestChunkCharacters: rehomedInstructions.largestChunkCharacters,
      }, diagnosticCorrelation);
    }
    const retainedInstructionItems = rehomedInstructions
      ? inputArray(payload).slice(0, rehomedInstructions.chunkCount)
      : [];
    const now = resolvedOptions.now();
    const nativeInputPlan = nativeCompactionInputPlan(
      payload,
      options,
      diagnosticCorrelation,
      checkpointKey,
      checkpointStoreDir,
    );
    if (nativeInputPlan.error) return nativeInputPlan.error;
    const coordinatorError = hybridCoordinatorError(nativeInputPlan, options, diagnosticCorrelation);
    if (coordinatorError) return coordinatorError;
    const {
      claudeCompactionRequest,
      forceCompaction,
      excludedNativeInputItems,
      nativeCompactionPayload,
    } = nativeInputPlan;
    const stageCompactionCheckpoint = diagnosticCorrelation?.stageCompactionCheckpoint === true;
    const checkpointOnly = diagnosticCorrelation?.checkpointOnly === true;
    const nativeInputPrefix = (items: JsonValue[]): JsonValue[] => excludedNativeInputItems > 0
      ? items.slice(0, -excludedNativeInputItems)
      : items;
    loadCompactionCheckpointStore(checkpointStoreDir, now, checkpointKey);
    const evictions = cleanupExpiredConnections(now);

    const candidates = !stageCompactionCheckpoint && partitionKey ? connectionEntries(partitionKey) : [];
    const checkpoints = checkpointKey ? checkpointEntries(checkpointKey) : [];
    const headPlan = planResponsesSessionHead({
      payload,
      candidates,
      checkpoints,
      now,
      forceCompaction,
      claudeAgentId: diagnosticCorrelation?.claudeAgentId,
      hydrateCheckpoint: hydrateCompactionCheckpoint,
    });
    const {
      preparedConversation,
      diagnosticEntry,
      compactionEnvelopeCount,
      anchored,
    } = headPlan;
    let {
      selected,
      selectedMatch,
      selectedDelta,
      selectedCheckpoint,
      checkpointMatch,
    } = headPlan;
    const hasCompacted = () => compacted;
    if (headPlan.missedCompactionAnchor) {
      emitDiagnostic(options, {
        event: 'ws_compaction',
        outcome: 'anchor_missed',
        reason: 'claude_compaction_summary',
        envelopeCount: compactionEnvelopeCount,
      }, diagnosticCorrelation);
      if (headPlan.nativeCompactionMarker) {
        return new Response(JSON.stringify({
          error: {
            type: 'invalid_request_error',
            code: 'native_compaction_checkpoint_unavailable',
            message: 'The native compaction checkpoint is unavailable; start a new session from a portable handoff',
          },
        }), {
          // Claude retries 409 responses, but this local safety failure cannot
          // recover without a new portable session.
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
    }
    debug(
      `lookup key=${debugKey(partitionKey)} prompt=${debugKey(promptFingerprint)} hit=${candidates.length > 0} heads=${candidates.length} active_connections=${connectionCount()}`,
    );
    const promptChanges = changedPromptFields(diagnosticEntry?.promptFieldHashes, promptFieldHashes);
    if (promptChanges.length) debug(`prompt fields changed: ${promptChanges.join(',')}`);
    if (promptChanges.includes('instructions')) {
      const summary = instructionChangeSummary(diagnosticEntry?.instructionsSnapshot, instructionsSnapshot);
      if (summary) debug(summary);
    }
    let sendPayload = payload;
    let retryPayload: JsonObject | undefined;
    let compactedInputBase: JsonValue[] | undefined;
    let supersededEntry: ConnectionEntry | undefined;
    let continued = false;
    let persistent = Boolean(partitionKey);
    let decision: ResponsesSessionDecision = partitionKey
        ? 'new_partition_head'
        : 'unpartitioned_socket';
    // Hybrid and Portable let Claude produce a readable summary for /compact.
    // OpenAI Locked is the only mode whose explicit /compact request is native.
    const compactThreshold = options.compactionMode === 'portable'
      ? undefined
      : claudeCompactionRequest && !forceCompaction
      ? undefined
      : options.compactThreshold;
    const contextWindow = options.contextWindow;
    const liveContinuationEstimatedTokens = liveContinuationInputTokens(selected, selectedMatch?.delta);
    const checkpointContinuationEstimatedTokens = checkpointContinuationInputTokens(
      selectedCheckpoint, checkpointMatch?.delta,
    );
    const measuredInputTokens = checkpointContinuationEstimatedTokens
      ?? liveContinuationEstimatedTokens
      ?? selected?.lastInputTokens
      ?? selectedCheckpoint?.lastInputTokens;
    const estimatedInputTokens = diagnosticCorrelation?.estimatedInputTokens;
    const rearmSource = selected?.compactedInput ? selected : selectedCheckpoint;
    const persistedPostCompactionInputTokens = rearmSource?.postCompactionInputTokens;
    const persistedNextCompactionInputTokens = rearmSource?.nextCompactionInputTokens;
    // Older checkpoints have no rearm metadata. Treat their latest measured
    // compacted input as a provisional floor so an upgrade cannot immediately
    // re-enter the loop this guard fixes. The next successful response records
    // an exact post-compaction baseline.
    const provisionalPostCompactionInputTokens = persistedPostCompactionInputTokens
      ?? (persistedNextCompactionInputTokens === undefined ? rearmSource?.lastInputTokens : undefined);
    const effectiveCompactThreshold = compactThreshold === undefined
      ? undefined
      : checkpointOnly
        ? compactThreshold
        : Math.max(
            compactThreshold,
            persistedNextCompactionInputTokens
              ?? (provisionalPostCompactionInputTokens === undefined
                ? compactThreshold
                : resolveOpenAiCompactionRearmThreshold(
                    compactThreshold,
                    provisionalPostCompactionInputTokens,
                    contextWindow,
                  )),
          );
    const compactionReason = forceCompaction
      ? 'claude_compaction_request'
      : effectiveCompactThreshold !== undefined
        && measuredInputTokens !== undefined
        && measuredInputTokens >= effectiveCompactThreshold
        ? 'measured_threshold'
        : compactThreshold !== undefined
          && !selected?.compactedInput
          && !selectedCheckpoint
          && estimatedInputTokens !== undefined
          && estimatedInputTokens >= compactThreshold
          ? 'estimated_threshold'
          : undefined;
    let compacted = false;
    let compactionUsage: ResponsesCompactionUsage | undefined;
    let compactedInputTokens: number | undefined;
    let failedTriggerCompactedInput: JsonValue[] | undefined;
    let terminalOverflowReason: string | undefined;
    let terminalRecoveryFailure: ResponsesCompactionError | undefined;
    let lastNativeCompactionError: ResponsesCompactionError | undefined;
    let suppressStandaloneCompaction = false;
    let overflowRebasedEstimate: number | undefined;
    const overflowSources = (): OverflowRecoverySource[] => {
      const sources: OverflowRecoverySource[] = [];
      if (
        selected
        && selectedMatch
        && selected.requestInput
        && selected.expectedAssistant
      ) {
        const assistantCount = selected.expectedAssistant.length;
        const prefix = selected.compactedInput && selected.compactedInput.length >= assistantCount
          ? selected.compactedInput.slice(0, selected.compactedInput.length - assistantCount)
          : selected.requestInput;
        sources.push({
          kind: 'live_head',
          prefix,
          tail: [...selected.expectedAssistant, ...nativeInputPrefix(selectedMatch.delta)],
          prefixInputTokens: selected.lastInputTokens,
        });
      }
      if (selectedCheckpoint && checkpointMatch) {
        const assistantCount = selectedCheckpoint.expectedAssistantHashes.length;
        if (selectedCheckpoint.compactedInput.length >= assistantCount) {
          sources.push({
            kind: 'checkpoint',
            prefix: selectedCheckpoint.compactedInput.slice(
              0,
              selectedCheckpoint.compactedInput.length - assistantCount,
            ),
            tail: [
              ...selectedCheckpoint.compactedInput.slice(
                selectedCheckpoint.compactedInput.length - assistantCount,
              ),
              ...nativeInputPrefix(checkpointMatch.delta),
            ],
            prefixInputTokens: selectedCheckpoint.lastInputTokens,
          });
        }
      }
      return sources;
    };
    const recoverySources = overflowSources();
    const sourceEstimatedInputTokens = recoverySources.reduce<number | undefined>((largest, source) => {
      if (source.prefixInputTokens === undefined) return largest;
      const estimate = source.prefixInputTokens + approximateResponsesItemsTokens(source.tail);
      return largest === undefined ? estimate : Math.max(largest, estimate);
    }, undefined);
    const overflowSourceEntry = selected && connectionEntries(partitionKey).includes(selected)
      ? selected
      : undefined;
    const checkpointContinuationInput = selectedCheckpoint && checkpointMatch
      ? [...selectedCheckpoint.compactedInput, ...nativeInputPrefix(checkpointMatch.delta)]
      : undefined;
    const matchedCanonicalInput = selected?.compactedInput && selectedDelta
      ? [...selected.compactedInput, ...nativeInputPrefix(selectedDelta)]
      : checkpointContinuationInput;
    const measuredMatchedCanonicalTokens = liveContinuationEstimatedTokens
      ?? checkpointContinuationEstimatedTokens;
    const matchedCanonicalEstimatedTokens = measuredMatchedCanonicalTokens
      ?? (matchedCanonicalInput
        ? estimatedRebasedInputTokens(
          matchedCanonicalInput,
          [],
          inputArray(payload),
          estimatedInputTokens,
        )
        : undefined);
    const matchedCanonicalFitsContext = (
      contextWindow !== undefined
      && matchedCanonicalEstimatedTokens !== undefined
      && matchedCanonicalEstimatedTokens < contextWindow
    );
    const rawPortableSummaryFitsContext = (
      !forceCompaction
      && anchored
      // A native-only marker is an opaque checkpoint lookup key, not a
      // readable summary. Dropping the checkpoint and forwarding that marker
      // alone would silently discard the conversation.
      && !headPlan.nativeCompactionMarker
      && contextWindow !== undefined
      && estimatedInputTokens !== undefined
      && estimatedInputTokens < contextWindow
      && matchedCanonicalEstimatedTokens !== undefined
      && matchedCanonicalEstimatedTokens >= contextWindow
    );
    const createLocalConnection = (persistConnection: boolean): ConnectionEntry => createConnection(
      WebSocket, wsUrl, headers, persistConnection && Boolean(partitionKey), partitionKey,
      cacheAffinityKey, checkpointKey, checkpointStoreDir, resolvedOptions, debug, proxyUrl,
    );
    const compactWithFreshTrigger = (compactPayload: JsonObject, timeoutMs: number) =>
      runCompactionTrigger({
        compactTimeoutMs: timeoutMs,
        payload: compactPayload,
        promptFieldHashes,
        instructionsSnapshot,
        partitionKey,
        diagnostic: options.onDiagnostic
          ? event => emitDiagnostic(options, event, diagnosticCorrelation)
          : undefined,
        createReplacement: () => createLocalConnection(false),
        signal: init?.signal,
      });
    const compactPrefixWithFreshTrigger = (compactPayload: JsonObject, timeoutMs: number) =>
      compactWithRetainedUserInput(compactWithFreshTrigger, compactPayload, timeoutMs);
    const overflowRecovery = compactThreshold !== undefined
      ? new ResponsesOverflowRecoverySession({
        requestUrl,
        headers,
        payload: nativeCompactionPayload,
        retainedInputPrefix: retainedInstructionItems,
        compactThreshold,
        contextWindow: contextWindow ?? Number.MAX_SAFE_INTEGER,
        fetch: options.compactFetch,
        compact: options.compactFetch ? undefined : compactPrefixWithFreshTrigger,
        compactionTransport: options.compactFetch
          ? 'responses_compact_endpoint'
          : 'fresh_response_compaction_trigger',
        signal: init?.signal ?? undefined,
        compactTimeoutMs: options.compactTimeoutMs,
        maxCompactCalls: options.overflowRecoveryMaxCompactCalls,
        maxContextRejections: options.overflowRecoveryMaxContextRejections,
        deadlineMs: options.overflowRecoveryDeadlineMs,
        finalCreateReserveMs: options.overflowRecoveryFinalCreateReserveMs,
        now: resolvedOptions.now,
        onDiagnostic: event => {
          // SAFETY: Overflow recovery emits the same structured diagnostic contract.
          emitDiagnostic(options, event as ResponsesWebSocketDiagnosticEvent, diagnosticCorrelation);
        },
      })
      : undefined;
    const commitOverflowRebase = (rebasedInput: JsonValue[], rebasedEstimate: number): void => {
      sendPayload = { ...payload, input: rebasedInput };
      delete sendPayload.previous_response_id;
      retryPayload = sendPayload;
      compactedInputBase = rebasedInput;
      overflowRebasedEstimate = rebasedEstimate;
      compactedInputTokens = rebasedEstimate;
      supersededEntry ??= overflowSourceEntry;
      selected = undefined;
      continued = false;
      compacted = true;
      decision = 'overflow_rebase_new_head';
    };
    const runOverflowRecovery = async (
      reason: OverflowRecoveryReason,
      forceInitialCompaction = reason !== 'known_oversized',
    ): Promise<boolean> => {
      if (!overflowRecovery || contextWindow === undefined || contextWindow <= 0) return false;
      const recoverFromMatchedCanonical = reason !== 'known_oversized' || anchored
        ? matchedCanonicalInput
        : undefined;
      const recoveryInput = compactedInputBase
        ?? recoverFromMatchedCanonical
        ?? inputArray(nativeCompactionPayload);
      const recoveryEstimate = compactedInputBase
        ? overflowRebasedEstimate ?? estimatedRebasedInputTokens(
          recoveryInput,
          [],
          inputArray(payload),
          estimatedInputTokens,
        )
        : recoverFromMatchedCanonical && matchedCanonicalEstimatedTokens !== undefined
          ? matchedCanonicalEstimatedTokens
        : sourceEstimatedInputTokens === undefined
          ? estimatedInputTokens
          : Math.max(estimatedInputTokens ?? 0, sourceEstimatedInputTokens);
      const result = await overflowRecovery.recover({
        input: recoveryInput,
        sources: compactedInputBase ? [] : recoverySources,
        estimatedInputTokens: recoveryEstimate,
        reason,
        forceInitialCompaction,
      });
      compactionUsage = overflowRecovery.usage;
      if (result.recovered && result.estimatedInputTokens !== undefined) {
        const admission = overflowRecovery.admitFinalCreate();
        if (!admission.ok) {
          emitDiagnostic(options, {
            event: 'ws_overflow_recovery',
            outcome: 'budget_exhausted',
            reason: admission.reason,
            remainingMs: admission.remainingMs,
            attemptCount: overflowRecovery.attemptCount,
          }, diagnosticCorrelation);
          return false;
        }
        commitOverflowRebase(result.input, result.estimatedInputTokens);
      }
      return result.recovered;
    };
    const recoverRejectedCompaction = async (): Promise<void> => {
      try {
        if (!await runOverflowRecovery('compact_context_rejection')) {
          terminalOverflowReason =
            'OpenAI rejected the oversized compact window and no dependency-safe prefix recovery succeeded';
        }
      } catch (error) {
        if (!(error instanceof ResponsesCompactionError)) throw error;
        terminalRecoveryFailure = error;
      }
    };
    if (rawPortableSummaryFitsContext) {
      // The exact Claude summary is independently usable context. If restoring
      // the older opaque checkpoint plus Claude's retained tail would exceed
      // the hard window, start a fresh head from that smaller portable summary.
      // Do not reject a legal raw request because its optional anchor is larger.
      emitDiagnostic(options, {
        event: 'ws_overflow_recovery',
        outcome: 'fallback',
        reason: 'known_oversized',
        skipReason: 'canonical_context_overflow',
        fallback: 'raw_portable_summary',
        contextWindow,
        estimatedInputTokens,
        canonicalEstimatedInputTokens: matchedCanonicalEstimatedTokens,
      }, diagnosticCorrelation);
      selected = undefined;
      selectedMatch = undefined;
      selectedDelta = undefined;
      selectedCheckpoint = undefined;
      checkpointMatch = undefined;
    } else if (
      compactThreshold !== undefined
      && anchored
      && matchedCanonicalInput
      && matchedCanonicalEstimatedTokens !== undefined
      && effectiveCompactThreshold !== undefined
      && matchedCanonicalEstimatedTokens >= effectiveCompactThreshold
    ) {
      if (standaloneCompactionNotFound && matchedCanonicalFitsContext) {
        // The optional compact endpoint is unavailable, but the restored
        // checkpoint plus Claude's current compact prompt is still a legal
        // response-create request. Let Claude's normal summary inference run.
        emitDiagnostic(options, {
          event: 'ws_overflow_recovery',
          outcome: 'skipped',
          reason: 'known_oversized',
          skipReason: 'endpoint_not_found_cached',
          fallback: 'matched_canonical_response',
          contextWindow,
          estimatedInputTokens: matchedCanonicalEstimatedTokens,
        }, diagnosticCorrelation);
      } else {
        try {
          const recovered = await runOverflowRecovery('known_oversized', true);
          if (
            !recovered
            && contextWindow !== undefined
            && matchedCanonicalEstimatedTokens >= contextWindow
          ) {
            terminalOverflowReason =
              'No dependency-safe native compaction prefix could recover the oversized anchored continuation';
          }
        } catch (error) {
          if (!(error instanceof ResponsesCompactionError)) throw error;
          if (error.statusCode === 404 && matchedCanonicalFitsContext) {
            standaloneCompactionNotFound = true;
            emitDiagnostic(options, {
              event: 'ws_overflow_recovery',
              outcome: 'fallback',
              reason: 'known_oversized',
              skipReason: 'endpoint_not_found',
              fallback: 'matched_canonical_response',
              statusCode: 404,
              contextWindow,
              estimatedInputTokens: matchedCanonicalEstimatedTokens,
            }, diagnosticCorrelation);
          } else {
            terminalRecoveryFailure = error;
          }
        }
      }
    }
    if (
      compactThreshold !== undefined
      && contextWindow !== undefined
      && estimatedInputTokens !== undefined
      && estimatedInputTokens >= contextWindow
      && !matchedCanonicalFitsContext
      && !hasCompacted()
      && !terminalOverflowReason
      && !terminalRecoveryFailure
    ) {
      try {
        if (!await runOverflowRecovery('known_oversized')) {
          terminalOverflowReason = 'No dependency-safe native compaction prefix could recover the oversized request';
        }
      } catch (error) {
        if (!(error instanceof ResponsesCompactionError)) throw error;
        terminalRecoveryFailure = error;
      }
    }
    if (
      compactThreshold !== undefined
      && compactionReason
      && !rawPortableSummaryFitsContext
      && inputArray(payload).length > 0
      && !hasCompacted()
      && !terminalOverflowReason
    ) {
      if (selected && selectedDelta) {
        const triggerEntry = selected;
        let triggerStartedAt: number | undefined;
        failedTriggerCompactedInput = triggerEntry.compactedInput
          ? [
              ...triggerEntry.compactedInput,
              ...nativeInputPrefix(selectedDelta),
            ]
          : undefined;
        try {
          const triggerClaim = overflowRecovery!.claimCompactionCall();
          if (!triggerClaim.ok) {
            throw new ResponsesCompactionError(
              `Overflow recovery budget exhausted: ${triggerClaim.reason}`,
            );
          }
          triggerStartedAt = resolvedOptions.now();
          emitDiagnostic(options, {
            event: 'ws_compaction',
            outcome: 'started',
            transport: 'previous_response_compaction_trigger',
            reason: compactionReason,
            threshold: effectiveCompactThreshold,
            configuredThreshold: compactThreshold,
            postCompactionInputTokens: provisionalPostCompactionInputTokens,
            measuredInputTokens,
            estimatedInputTokens,
            canonicalEstimatedInputTokens: matchedCanonicalEstimatedTokens,
            sourceItems: inputArray(payload).length,
            incrementalItems: selectedDelta.length,
            compactCallAttempt: triggerClaim.attempt,
          }, diagnosticCorrelation);
          const result = await runCompactionTrigger({
            entry: triggerEntry,
            delta: nativeInputPrefix(selectedDelta),
            compactTimeoutMs: triggerClaim.timeoutMs,
            payload: nativeCompactionPayload,
            promptFieldHashes,
            instructionsSnapshot,
            partitionKey,
            diagnostic: options.onDiagnostic
              ? event => emitDiagnostic(options, event, diagnosticCorrelation)
              : undefined,
            createReplacement: () => createLocalConnection(true),
            signal: init?.signal,
          });
          overflowRecovery!.recordExternalCompaction(undefined, result.usage);
          const compactedInput = withRehomedInstructionPrefix([
            ...retainedUserMessages(inputArray(nativeCompactionPayload)),
            ...result.output,
          ], retainedInstructionItems);
          compactedInputTokens = compactedInputTokenEstimate(
            compactedInput, result.output, result.usage,
          );
          sendPayload = { ...payload, input: compactedInput };
          delete sendPayload.previous_response_id;
          retryPayload = sendPayload;
          compactedInputBase = compactedInput;
          supersededEntry = undefined;
          selected = undefined;
          continued = false;
          compacted = true;
          compactionUsage = overflowRecovery!.usage;
          decision = 'compaction_trigger_new_head';
          debug(
            `native compaction trigger produced ${result.output.length} item(s); `
            + `retained ${compactedInput.length - result.output.length} context item(s) `
            + `reason=${compactionReason}`,
          );
          emitDiagnostic(options, {
            event: 'ws_compaction',
            outcome: 'completed',
            transport: 'previous_response_compaction_trigger',
            reason: compactionReason,
            durationMs: Math.max(0, resolvedOptions.now() - triggerStartedAt),
            threshold: effectiveCompactThreshold,
            configuredThreshold: compactThreshold,
            postCompactionInputTokens: provisionalPostCompactionInputTokens,
            measuredInputTokens,
            estimatedInputTokens,
            liveContinuationEstimatedTokens,
            sourceItems: inputArray(payload).length,
            retainedItems: compactedInput.length - result.output.length,
            compactedItems: result.output.length,
            triggerWireBytes: result.triggerWireBytes,
            ...result.usage,
          }, diagnosticCorrelation);
        } catch (error) {
          const triggerError = error instanceof ResponsesCompactionError ? error : undefined;
          lastNativeCompactionError = triggerError
            ?? new ResponsesCompactionError('Native compaction trigger failed');
          suppressStandaloneCompaction = triggerError?.failureClass === 'auth'
            || triggerError?.failureClass === 'rate_limit_or_capacity';
          if (forceCompaction && suppressStandaloneCompaction) terminalRecoveryFailure = lastNativeCompactionError;
          overflowRecovery?.recordExternalCompaction(error, triggerError?.usage, false);
          compactionUsage = overflowRecovery?.usage ?? triggerError?.usage;
          debug(suppressStandaloneCompaction
            ? 'native compaction trigger rejected by account policy; not retrying'
            : 'native compaction trigger unavailable; trying a fresh compaction head');
          emitDiagnostic(options, {
            event: 'ws_compaction',
            outcome: suppressStandaloneCompaction ? 'failed' : 'fallback',
            transport: 'previous_response_compaction_trigger',
            reason: compactionReason,
            durationMs: triggerStartedAt === undefined
              ? undefined
              : Math.max(0, resolvedOptions.now() - triggerStartedAt),
            threshold: effectiveCompactThreshold,
            configuredThreshold: compactThreshold,
            postCompactionInputTokens: provisionalPostCompactionInputTokens,
            measuredInputTokens,
            estimatedInputTokens,
            errorType: boundedDiagnosticIdentifier(runtimeTypeName(error)),
            ...compactionErrorDiagnostic(triggerError),
          }, diagnosticCorrelation);
          if (!connectionEntries(partitionKey).includes(triggerEntry)) selected = undefined;
        }
      }

      if (!compacted && !suppressStandaloneCompaction && standaloneCompactionNotFound) {
        debug('standalone compaction skipped after an earlier HTTP 404 on this transport');
        emitDiagnostic(options, {
          event: 'ws_compaction',
          outcome: 'skipped',
          transport: 'responses_compact_endpoint',
          mode: 'routine',
          reason: compactionReason,
          skipReason: 'endpoint_not_found_cached',
          statusCode: 404,
          threshold: effectiveCompactThreshold,
          configuredThreshold: compactThreshold,
          postCompactionInputTokens: provisionalPostCompactionInputTokens,
          contextWindow,
          measuredInputTokens,
          estimatedInputTokens,
        }, diagnosticCorrelation);
        if (forceCompaction) {
          terminalRecoveryFailure = lastNativeCompactionError
            ?? new ResponsesCompactionError('OpenAI native compaction endpoint is unavailable', 404);
        }
      } else if (!compacted && !suppressStandaloneCompaction) {
        let standaloneStartedAt: number | undefined;
        const standaloneTransport = options.compactFetch
          ? 'responses_compact_endpoint'
          : 'fresh_response_compaction_trigger';
        try {
          const checkpointInput = selectedCheckpoint && checkpointMatch
            ? [
                ...selectedCheckpoint.compactedInput,
                ...nativeInputPrefix(checkpointMatch.delta),
              ]
            : undefined;
          const selectedCompactedInput = selected?.compactedInput && selectedDelta
            ? [
                ...selected.compactedInput,
                ...nativeInputPrefix(selectedDelta),
              ]
            : undefined;
          const canonicalInput = checkpointInput
            ?? selectedCompactedInput
            ?? failedTriggerCompactedInput;
          const compactPayload = canonicalInput
            ? { ...nativeCompactionPayload, input: canonicalInput }
            : nativeCompactionPayload;
          const compactClaim = overflowRecovery!.claimCompactionCall();
          if (!compactClaim.ok) {
            throw new ResponsesCompactionError(
              `Overflow recovery budget exhausted: ${compactClaim.reason}`,
            );
          }
          standaloneStartedAt = resolvedOptions.now();
          emitDiagnostic(options, {
            event: 'ws_compaction',
            outcome: 'started',
            transport: standaloneTransport,
            mode: 'routine',
            reason: compactionReason,
            threshold: effectiveCompactThreshold,
            configuredThreshold: compactThreshold,
            postCompactionInputTokens: provisionalPostCompactionInputTokens,
            contextWindow,
            measuredInputTokens,
            estimatedInputTokens,
            canonicalEstimatedInputTokens: matchedCanonicalEstimatedTokens,
            rawReplayItems: inputArray(payload).length,
            sourceItems: inputArray(compactPayload).length,
            source: canonicalInput ? 'canonical' : 'raw',
            compactCallAttempt: compactClaim.attempt,
          }, diagnosticCorrelation);
          const result = options.compactFetch
            ? await compactResponsesWindow({
                requestUrl,
                headers,
                payload: compactPayload,
                fetch: options.compactFetch,
                signal: init?.signal ?? undefined,
                timeoutMs: compactClaim.timeoutMs,
              })
            : await compactWithFreshTrigger(compactPayload, compactClaim.timeoutMs);
          overflowRecovery!.recordExternalCompaction(undefined, result.usage);
          const compactedOutput = withRehomedInstructionPrefix(
            options.compactFetch
              ? result.output
              : [
                  ...retainedUserMessages(inputArray(compactPayload)),
                  ...result.output,
                ],
            retainedInstructionItems,
          );
          compactedInputTokens = compactedInputTokenEstimate(
            compactedOutput, result.output, result.usage,
          );
          sendPayload = { ...payload, input: compactedOutput };
          delete sendPayload.previous_response_id;
          retryPayload = sendPayload;
          compactedInputBase = compactedOutput;
          supersededEntry = selected && connectionEntries(partitionKey).includes(selected)
            ? selected
            : undefined;
          selected = undefined;
          continued = false;
          compacted = true;
          compactionUsage = overflowRecovery!.usage;
          decision = 'compaction_new_head';
          debug(
            `fresh compaction reduced ${inputArray(compactPayload).length} input item(s) `
            + `to ${result.output.length} item(s) reason=${compactionReason}`,
          );
          const usage: ResponsesCompactionUsage | undefined = result.usage;
          emitDiagnostic(options, {
            event: 'ws_compaction',
            outcome: 'completed',
            transport: standaloneTransport,
            reason: compactionReason,
            durationMs: Math.max(0, resolvedOptions.now() - standaloneStartedAt),
            threshold: effectiveCompactThreshold,
            configuredThreshold: compactThreshold,
            postCompactionInputTokens: provisionalPostCompactionInputTokens,
            measuredInputTokens,
            estimatedInputTokens,
            sourceItems: inputArray(compactPayload).length,
            compactedItems: result.output.length,
            ...usage,
          }, diagnosticCorrelation);
        } catch (error) {
          const compactError = error instanceof ResponsesCompactionError ? error : undefined;
          lastNativeCompactionError = compactError
            ?? new ResponsesCompactionError('OpenAI native compaction failed');
          if (options.compactFetch && compactError?.statusCode === 404) {
            standaloneCompactionNotFound = true;
          }
          overflowRecovery?.recordExternalCompaction(error, compactError?.usage);
          compactionUsage = overflowRecovery?.usage ?? compactionUsage;
          const contextRejected = compactError?.failureClass === 'context_length';
          debug(contextRejected
            ? 'standalone compaction rejected oversized input; planning dependency-safe prefix recovery'
            : 'standalone compaction unavailable; preserving normal response path');
          emitDiagnostic(options, {
            event: 'ws_compaction',
            outcome: contextRejected ? 'overflow_recovery' : 'fallback',
            transport: standaloneTransport,
            reason: compactionReason,
            durationMs: standaloneStartedAt === undefined
              ? undefined
              : Math.max(0, resolvedOptions.now() - standaloneStartedAt),
            threshold: effectiveCompactThreshold,
            configuredThreshold: compactThreshold,
            postCompactionInputTokens: provisionalPostCompactionInputTokens,
            contextWindow,
            measuredInputTokens,
            estimatedInputTokens,
            errorType: boundedDiagnosticIdentifier(runtimeTypeName(error)),
            ...compactionErrorDiagnostic(compactError),
          }, diagnosticCorrelation);
          if (contextRejected) await recoverRejectedCompaction();
          else if (forceCompaction) terminalRecoveryFailure = lastNativeCompactionError;
        }
      }
    }

    if (checkpointOnly
      && !compacted
      && !terminalOverflowReason
      && !terminalRecoveryFailure) {
      if (!compactionReason) {
        diagnosticCorrelation.onCompactionNotNeeded?.();
        emitDiagnostic(options, {
          event: 'ws_compaction',
          outcome: 'skipped',
          reason: 'below_threshold',
          threshold: effectiveCompactThreshold,
          measuredInputTokens,
          estimatedInputTokens,
        }, diagnosticCorrelation);
        return checkpointNotNeededResponse();
      }
      terminalRecoveryFailure = lastNativeCompactionError
        ?? new ResponsesCompactionError('OpenAI native compaction did not produce a checkpoint');
    }

    if (terminalRecoveryFailure) {
      const status = terminalRecoveryFailure.statusCode
        ?? (terminalRecoveryFailure.failureClass === 'timeout_or_transport' ? 504 : 502);
      emitDiagnostic(options, {
        event: 'ws_overflow_recovery',
        outcome: 'failed',
        reason: 'non_context_compaction_failure',
        statusCode: status,
        failureClass: terminalRecoveryFailure.failureClass,
        errorCode: terminalRecoveryFailure.errorCode,
        providerErrorType: terminalRecoveryFailure.errorType,
        errorFingerprint: terminalRecoveryFailure.errorFingerprint,
      }, diagnosticCorrelation);
      return new Response(JSON.stringify({
        error: {
          type: terminalRecoveryFailure.errorType ?? 'compaction_error',
          code: terminalRecoveryFailure.errorCode ?? terminalRecoveryFailure.failureClass,
          message: terminalRecoveryFailure.message,
        },
      }), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (terminalOverflowReason) {
      emitDiagnostic(options, {
        event: 'ws_overflow_recovery',
        outcome: 'exhausted',
        reason: terminalOverflowReason,
        contextWindow,
        compactThreshold,
        estimatedInputTokens,
        attemptCount: overflowRecovery?.attemptCount ?? 0,
      }, diagnosticCorrelation);
      return new Response(JSON.stringify({
        error: {
          type: 'invalid_request_error',
          code: 'context_length_exceeded',
          message: terminalOverflowReason,
        },
      }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }

    const nurseryConnectionCount = connectionCountByGeneration('nursery');
    const dispatchPlan = finalizeResponsesSession({
      payload,
      partitionKey,
      now,
      maxNurseryConnections: resolvedOptions.maxNurseryConnections,
      nurseryConnectionCount,
      hasIdleNursery: connectionEntries()
        .some(entry => !entry.inFlight && entry.generation === 'nursery'),
      forceCompaction: forceCompaction
        && (
          options.compactionMode !== 'hybrid'
          || Boolean(diagnosticCorrelation?.claudeAgentId)
          || stageCompactionCheckpoint
        )
        && Boolean(checkpointKey),
      compacted,
      checkpointOnly,
      sendPayload,
      compactedInputBase,
      retryPayload,
      initialDecision: decision,
      initialPersistent: persistent,
      headPlan: {
        ...headPlan,
        selected,
        selectedMatch,
        selectedDelta,
        selectedCheckpoint,
        checkpointMatch,
      },
      findReusableHead: () => stageCompactionCheckpoint
        ? undefined
        : reusableCacheAffinityHead(
            partitionKey,
            cacheAffinityKey,
            diagnosticCorrelation?.claudeAgentId,
            promptFieldHashes,
          ),
    });
    ({
      selected,
      selectedCheckpoint,
      selectedMatch,
      checkpointMatch,
      sendPayload,
      retryPayload,
      compactedInputBase,
      continued,
      persistent,
      decision,
    } = dispatchPlan);
    selectedDelta = selectedMatch?.delta;
    if (retainedInstructionItems.length > 0) {
      if (!continued) {
        sendPayload = {
          ...sendPayload,
          input: withRehomedInstructionPrefix(inputArray(sendPayload), retainedInstructionItems),
        };
      }
      if (retryPayload) {
        retryPayload = {
          ...retryPayload,
          input: withRehomedInstructionPrefix(inputArray(retryPayload), retainedInstructionItems),
        };
      }
      if (compactedInputBase) {
        compactedInputBase = withRehomedInstructionPrefix(
          compactedInputBase,
          retainedInstructionItems,
        );
      }
    }
    if (dispatchPlan.promoteSelected && selected) {
      evictions.push(...evictOldestIdleGeneration(
        'established',
        resolvedOptions.maxConnections,
        'established_lru_cap',
      ));
      selected.generation = 'established';
    }
    if (dispatchPlan.debugMessage) debug(dispatchPlan.debugMessage);

    if (dispatchPlan.evictNurseryBeforeCreate) {
      evictions.push(...evictOldestIdleGeneration(
        'nursery',
        resolvedOptions.maxNurseryConnections,
        'nursery_lru_cap',
      ));
    }

    const requestInput = preparedConversation.items;
    emitDiagnostic(options, responsesSessionDecisionMetadata({
      wsUrl,
      options,
      payload,
      partitionKey,
      checkpointCount: checkpoints.length,
      promptFingerprint,
      promptFieldHashes,
      promptChanges,
      now,
      compactThreshold,
      effectiveCompactThreshold,
      provisionalPostCompactionInputTokens,
      persistedNextCompactionInputTokens,
      contextWindow,
      activeConnectionCount: connectionCount(),
      nurseryConnectionCount: connectionCountByGeneration('nursery'),
      establishedConnectionCount: connectionCountByGeneration('established'),
      maxConnections: resolvedOptions.maxConnections,
      maxNurseryConnections: resolvedOptions.maxNurseryConnections,
      nextConnectionDebugId: peekNextConnectionDebugId(),
      evictions,
      headPlan,
      dispatchPlan: {
        ...dispatchPlan,
        selected,
        selectedCheckpoint,
        selectedMatch,
        checkpointMatch,
      },
    }), diagnosticCorrelation);

    if (
      decision === 'claude_compaction_checkpoint'
      && compactedInputBase
      && checkpointKey
    ) {
      const checkpointId = randomUUID();
      const responseId = `clodex_compact_${checkpointId}`;
      const itemId = `msg_${checkpointId}`;
      const summaryText = syntheticClaudeCompactionSummary(checkpointId);
      const assistantItem = syntheticAssistantMessage(itemId, summaryText);
      const summaryHash = compactionSummaryHash(summaryText);
      if (!summaryHash) {
        throw new ResponsesCompactionError('Synthetic Claude compaction marker was not anchorable');
      }
      const checkpoint = claudeCompactionCheckpoint({
        stage: stageCompactionCheckpoint,
        checkpointId, checkpointKey, requestInput, assistantItem, summaryHash,
        nativeRequestInput: inputArray(nativeCompactionPayload),
        compactedInputBase,
        compactionOutputTokens: compactedInputTokens ?? compactionUsage?.outputTokens,
        promptFieldHashes, instructionsSnapshot, now, checkpointStoreDir,
      });
      if (stageCompactionCheckpoint) {
        diagnosticCorrelation.onCompactionCheckpoint?.(checkpoint);
        return syntheticClaudeCompactionResponse(
          responseId,
          assistantItem,
          summaryText,
          compactionUsage,
        );
      }
      const checkpointDurable = persistCompactionCheckpoint(checkpoint, debug);
      if (!checkpointDurable.ok) {
        emitDiagnostic(options, {
          event: 'ws_compaction',
          outcome: 'failed',
          transport: 'claude_compaction_response',
          reason: checkpointDurable.reason,
        }, diagnosticCorrelation);
        return new Response(JSON.stringify({
          error: {
            type: 'compaction_error',
            code: 'native_compaction_checkpoint_persistence_failed',
            message: `OpenAI native compaction could not save its durable checkpoint (${checkpointDurable.reason})`,
          },
        }), {
          status: 507,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (supersededEntry) deleteEntry(supersededEntry);
      emitDiagnostic(options, {
        event: 'ws_compaction',
        outcome: 'synthetic_checkpoint',
        transport: 'claude_compaction_response',
        reason: compactionReason,
        checkpointItems: checkpoint.compactedInput.length,
        checkpointDurable: true,
        ...compactionUsage,
      }, diagnosticCorrelation);
      return syntheticClaudeCompactionResponse(
        responseId,
        assistantItem,
        summaryText,
        compactionUsage,
      );
    }

    const recoverContextOverflow = createOverflowRecoveryHandler({
      contextWindow,
      recover: () => runOverflowRecovery('response_context_rejection'),
      retryState: () => ({
        retryPayload,
        compactedInputBase,
        attemptCount: overflowRecovery?.attemptCount ?? 0,
      }),
    });

    let activeContext: RequestContext | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const ctx: RequestContext = {
          controller,
          encoder: new TextEncoder(),
          originalPayload: payload,
          sendPayload,
          retryPayload,
          compactedInputBase,
          establishCompactionRearm: compacted
            || Boolean(compactedInputBase && persistedNextCompactionInputTokens === undefined),
          compactThreshold,
          contextWindow,
          postCompactionInputTokens: compacted
            ? undefined
            : persistedPostCompactionInputTokens,
          nextCompactionInputTokens: compacted
            ? undefined
            : persistedNextCompactionInputTokens,
          supersededEntry,
          claudeCompactionRequest,
          claudeCompactionSummaryHash: headPlan.matchedCompactionSummaryHash,
          onCompactionCheckpoint: diagnosticCorrelation?.onCompactionCheckpoint,
          stageCompactionCheckpoint,
          requireDurableCompactionCheckpoint: forceCompaction
            && options.compactionMode === 'hybrid'
            && !stageCompactionCheckpoint
            && !diagnosticCorrelation?.claudeAgentId,
          claudeAgentId: diagnosticCorrelation?.claudeAgentId,
          promptFieldHashes,
          instructionsSnapshot,
          continued,
          retried: false,
          closed: false,
          frameCount: 0,
          pendingEvents: [],
          emittedModelData: false,
          emittedDownstreamData: false,
          transportRetryPending: false,
          overflowRecoveryPending: false,
          overflowRetried: false,
          recoverContextOverflow: compactThreshold !== undefined && contextWindow !== undefined
            ? recoverContextOverflow
            : undefined,
          outputByIndex: new Map(),
          outputIndexByItemId: new Map(),
          emitDiagnostic: options.onDiagnostic
            ? event => emitDiagnostic(options, event, diagnosticCorrelation)
            : undefined,
          createReplacement: () => createLocalConnection(persistent),
        };
        activeContext = ctx;

        const entry = selected ?? createLocalConnection(persistent);
        if (decision === 'history_mismatch_reused_head') {
          beginRecycledLineage(entry);
          repartitionEntry(entry, partitionKey, checkpointKey, checkpointStoreDir);
        }
        if (decision === 'compaction_checkpoint' && selectedCheckpoint && selectedCheckpoint.retention !== 'shadow') {
          entry.lineageId = selectedCheckpoint.lineageId;
          entry.lineageKey = selectedCheckpoint.lineageKey;
          entry.checkpointRetention = selectedCheckpoint.retention;
          entry.checkpointMarkerId = selectedCheckpoint.markerId;
        }
        dispatchContext(entry, ctx);

        const signal = init?.signal;
        if (signal) {
          const abort = () => {
            if (ctx.closed) return;
            if (ctx.entry) deleteEntry(ctx.entry);
            closeContext(ctx);
          };
          if (signal.aborted) abort();
          else {
            signal.addEventListener('abort', abort, { once: true });
            ctx.abortCleanup = () => signal.removeEventListener('abort', abort);
          }
        }
      },
      cancel() {
        // The SDK cancelling the synthetic response invalidates any in-flight
        // connection-local state; the AbortSignal path normally runs first.
        const ctx = activeContext;
        if (!ctx || ctx.closed) return;
        if (ctx.entry) deleteEntry(ctx.entry);
        closeContext(ctx);
      },
    });

    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    });
  }) as FetchFunction;
}
