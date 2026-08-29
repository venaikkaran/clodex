import { ResponsesCompactionError } from '../../responses-compaction.js';
import { isObject, isString } from '../../../runtime/type-guards.js';
import type { JsonObject, JsonValue, RequestContext, ConnectionEntry } from '../types.js';
import type { PromptFieldHashes } from '../fingerprint.js';
import { connectionEntries } from '../state.js';
import { inputArray } from '../fingerprint.js';
import { conversationItemKind, isOpaqueCompactionKind } from '../continuation.js';
import {
  boundedDiagnosticIdentifier,
  closeContext,
  eventType,
  expectedAssistantItems,
  responseErrorCode,
  responseErrorMessage,
  responsePlanLimitType,
  responseErrorStatus,
  responseErrorType,
  responseIsContextLengthError,
} from '../protocol.js';
import { outgoingPayload, dispatchContext, deleteEntry } from '../transport.js';

interface CompactionTriggerOptions {
  /** Existing warm response head. Omit to compact the full payload on a fresh head. */
  entry?: ConnectionEntry;
  delta?: JsonValue[];
  compactTimeoutMs: number;
  payload: JsonObject;
  promptFieldHashes: PromptFieldHashes;
  instructionsSnapshot?: string;
  partitionKey?: string;
  diagnostic?: (event: { event: string } & JsonObject) => void;
  createReplacement: () => ConnectionEntry;
  signal?: AbortSignal | null;
}

interface CompactionTriggerResult {
  output: JsonValue[];
  usage?: import('../protocol.js').ResponseUsage;
  triggerWireBytes: number;
}

function failedTriggerError(ctx: RequestContext): ResponsesCompactionError {
  const terminal = ctx.terminalEvent;
  const reportedStatusCode = responseErrorStatus(terminal);
  const planLimited = responsePlanLimitType(terminal) !== undefined;
  const statusCode = planLimited
    && (reportedStatusCode === undefined || reportedStatusCode >= 500)
    ? 429
    : reportedStatusCode;
  const errorCode = boundedDiagnosticIdentifier(responseErrorCode(terminal));
  const errorType = boundedDiagnosticIdentifier(responseErrorType(terminal));
  const discriminator = `${errorCode ?? ''} ${errorType ?? ''}`.toLowerCase();
  const failureClass = terminal === undefined
    ? 'timeout_or_transport'
    : responseIsContextLengthError(terminal) ? 'context_length'
    : statusCode === 401 || statusCode === 403 || /auth/.test(discriminator)
      ? 'auth'
      : statusCode === 408 || statusCode === 409 || statusCode === 429
        || /rate_limit|capacity|overload/.test(discriminator)
        ? 'rate_limit_or_capacity'
        : statusCode !== undefined && statusCode >= 500 || /server|internal/.test(discriminator)
          ? 'server'
          : statusCode !== undefined && statusCode >= 400 ? 'other_4xx' : 'invalid_response';
  return new ResponsesCompactionError(
    responseErrorMessage(terminal)
      ?? `Native compaction trigger ended with ${eventType(terminal) ?? 'no terminal event'}`,
    statusCode,
    ctx.responseUsage,
    { failureClass, errorCode, errorType },
  );
}

export async function runCompactionTrigger({
  entry,
  delta,
  compactTimeoutMs,
  payload,
  promptFieldHashes,
  instructionsSnapshot,
  partitionKey,
  diagnostic,
  createReplacement,
  signal,
}: CompactionTriggerOptions): Promise<CompactionTriggerResult> {
      if (entry && !entry.responseId) {
        throw new ResponsesCompactionError('Native compaction trigger requires a live response chain');
      }
      const trigger = { type: 'compaction_trigger' };
      const triggerPayload: JsonObject = {
        ...payload,
        input: [...inputArray(payload), trigger],
      };
      delete triggerPayload.previous_response_id;
      const triggerSendPayload: JsonObject = entry
        ? {
            ...payload,
            input: [...(delta ?? []), trigger],
            previous_response_id: entry.responseId,
          }
        : triggerPayload;
      const triggerWireBytes = Buffer.byteLength(outgoingPayload(triggerSendPayload), 'utf8');
      const triggerEntry = entry ?? createReplacement();
      let ctx: RequestContext | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const hiddenContext: RequestContext = {
            controller,
            encoder: new TextEncoder(),
            originalPayload: triggerPayload,
            sendPayload: triggerSendPayload,
            retryPayload: triggerPayload,
            promptFieldHashes,
            instructionsSnapshot,
            continued: Boolean(entry),
            retried: false,
            closed: false,
            frameCount: 0,
            pendingEvents: [],
            emittedModelData: false,
            emittedDownstreamData: false,
            transportRetryPending: false,
            overflowRecoveryPending: false,
            overflowRetried: false,
            outputByIndex: new Map(),
            outputIndexByItemId: new Map(),
            emitDiagnostic: diagnostic,
            createReplacement,
          };
          ctx = hiddenContext;
          dispatchContext(triggerEntry, hiddenContext);
          if (signal) {
            const abort = () => {
              if (hiddenContext.closed) return;
              if (hiddenContext.entry) deleteEntry(hiddenContext.entry);
              closeContext(hiddenContext);
            };
            if (signal.aborted) abort();
            else {
              signal.addEventListener('abort', abort, { once: true });
              hiddenContext.abortCleanup = () => signal.removeEventListener('abort', abort);
            }
          }
        },
        cancel() {
          if (!ctx || ctx.closed) return;
          if (ctx.entry) deleteEntry(ctx.entry);
          closeContext(ctx);
        },
      });
      let timedOut = false;
      const didTimeOut = () => timedOut;
      const compactTimer = setTimeout(() => {
        timedOut = true;
        if (!ctx || ctx.closed) return;
        if (ctx.entry) deleteEntry(ctx.entry);
        closeContext(ctx);
      }, compactTimeoutMs);
      compactTimer.unref();
      try {
        await new Response(stream).arrayBuffer();
      } finally {
        clearTimeout(compactTimer);
      }
      if (didTimeOut()) {
        throw new ResponsesCompactionError(
          `Native compaction trigger exceeded ${Math.round(compactTimeoutMs / 1000)}s`,
          undefined,
          ctx?.responseUsage,
          { failureClass: 'timeout_or_transport' },
        );
      }
      const completedEntry = ctx?.entry;
      if (!ctx || eventType(ctx.terminalEvent) !== 'response.completed' || !ctx.responseId) {
        throw ctx ? failedTriggerError(ctx) : new ResponsesCompactionError(
          'Native compaction trigger did not complete',
        );
      }
      const output = expectedAssistantItems(ctx);
      if (completedEntry && connectionEntries(partitionKey).includes(completedEntry)) {
        // The trigger advances the connection-local previous-response slot, so
        // the pre-trigger response id is no longer usable. Its canonical
        // compact checkpoint remains a valid fallback until the rebased
        // response establishes a newer durable checkpoint.
        deleteEntry(completedEntry);
      }
      const nativeState = output[0];
      if (
        output.length !== 1
        || !isOpaqueCompactionKind(conversationItemKind(nativeState))
        || !isObject(nativeState)
        || Array.isArray(nativeState)
        || !('encrypted_content' in nativeState)
        || !isString(nativeState.encrypted_content)
        || nativeState.encrypted_content.trim().length === 0
      ) {
        throw new ResponsesCompactionError(
          'Native compaction trigger returned invalid opaque state',
          undefined,
          ctx.responseUsage,
        );
      }
      return { output, usage: ctx.responseUsage, triggerWireBytes };
}
