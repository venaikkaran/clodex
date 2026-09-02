import { isNumber, isObject, isString } from '../runtime/type-guards.js';
import type { AnthropicRequest } from '../sdk-adapter.js';
import { compactionSummaryHash } from '../oauth/responses-websocket/continuation.js';
import { parseClaudeCompactionEnvelope } from '../oauth/responses-websocket/continuation.js';
import type { JsonObject, JsonValue } from '../oauth/responses-websocket/types.js';
import type { ProviderDataValue } from '../types.js';
import { ANTHROPIC_COMPACTION_BETA } from '../anthropic-beta-policy.js';

export const ANTHROPIC_SERVER_COMPACTION_BETA = ANTHROPIC_COMPACTION_BETA;
const ANTHROPIC_SERVER_COMPACTION_TRIGGER_TOKENS = 50_000;

function isJsonObject(value: JsonValue): value is JsonObject {
  return isObject(value) && !Array.isArray(value);
}

function isProviderDataRecord(
  value: ProviderDataValue | undefined,
): value is { [key: string]: ProviderDataValue } {
  return isObject(value) && !Array.isArray(value);
}

/** Build the paused server-compaction request without changing the caller's request object. */
export function prepareAnthropicServerCompactionRequest(
  request: AnthropicRequest,
): AnthropicRequest {
  const finalUser = request.messages.findLast(message => message.role === 'user');
  const finalContent = finalUser?.content;
  const instructions = isString(finalContent)
    ? finalContent
    : finalContent?.filter(block => block.type === 'text')
      .map(block => block.text ?? '')
      .join('\n');
  if (!instructions?.trim()) {
    throw new AnthropicServerCompactionError(
      'Claude compact request did not contain readable summary instructions',
    );
  }
  const { tool_choice: _toolChoice, ...prepared } = request;
  return {
    ...prepared,
    context_management: {
      edits: [{
        type: 'compact_20260112',
        trigger: { type: 'input_tokens', value: ANTHROPIC_SERVER_COMPACTION_TRIGGER_TOKENS },
        pause_after_compaction: true,
        instructions,
      }],
    },
  };
}

export class AnthropicServerCompactionError extends Error {
  readonly errorCode?: string;
  readonly errorType?: string;

  constructor(message: string, errorType?: string, errorCode?: string) {
    super(message);
    this.name = 'AnthropicServerCompactionError';
    this.errorType = errorType;
    this.errorCode = errorCode;
  }
}

function usableSummary(summary: string): string {
  if (!compactionSummaryHash(summary)) {
    throw new AnthropicServerCompactionError(
      'Anthropic compact response did not contain a usable readable summary',
    );
  }
  return summary;
}

export interface AnthropicServerCompactionResult {
  summary: string;
  block?: JsonObject;
}

export interface AnthropicCompactionUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
}

function nonNegativeUsage(value: JsonValue): number {
  return isNumber(value) && Number.isFinite(value) && value >= 0 ? value : 0;
}

function usageRecord(value: JsonValue): JsonObject | undefined {
  return isJsonObject(value) ? value : undefined;
}

function usageFromRecord(record: JsonObject): AnthropicCompactionUsage {
  const iterations = Array.isArray(record.iterations)
    ? record.iterations.flatMap(iteration => isJsonObject(iteration) ? [iteration] : [])
    : [];
  const sources = iterations.length > 0 ? iterations : [record];
  const sum = (key: string) => sources.reduce(
    (total, source) => total + nonNegativeUsage(source[key]),
    0,
  );
  return {
    inputTokens: sum('input_tokens'),
    outputTokens: sum('output_tokens'),
    cacheCreationInputTokens: sum('cache_creation_input_tokens'),
    cacheReadInputTokens: sum('cache_read_input_tokens'),
  };
}

/** Aggregate all billed Anthropic sampling iterations into one metrics record. */
export function anthropicCompactionUsage(
  body: string,
  contentType?: string,
): AnthropicCompactionUsage | undefined {
  const records: JsonObject[] = [];
  if (contentType?.toLowerCase().includes('text/event-stream') || !body.trimStart().startsWith('{')) {
    for (const event of sseEvents(body)) {
      const message = isJsonObject(event.message) ? event.message : undefined;
      const usage = usageRecord(message?.usage) ?? usageRecord(event.usage);
      if (usage) records.push(usage);
    }
  } else {
    let parsed: JsonValue;
    try { parsed = JSON.parse(body); } catch { return undefined; }
    if (isJsonObject(parsed) && isJsonObject(parsed.usage)) records.push(parsed.usage);
  }
  if (records.length === 0) return undefined;
  const withIterations = records.findLast(record => Array.isArray(record.iterations));
  if (withIterations) return usageFromRecord(withIterations);
  const usages = records.map(usageFromRecord);
  const maximum = (key: keyof AnthropicCompactionUsage) => Math.max(
    0,
    ...usages.map(usage => usage[key] ?? 0),
  );
  return {
    inputTokens: maximum('inputTokens'),
    outputTokens: maximum('outputTokens'),
    cacheCreationInputTokens: maximum('cacheCreationInputTokens'),
    cacheReadInputTokens: maximum('cacheReadInputTokens'),
  };
}

export interface AnthropicCompactionEnvelopeMatch {
  messageIndex: number;
  partIndex?: number;
  summary: string;
  summaryHash: string;
  trailingText?: string;
}

/** Locate the single readable compact envelope Claude Code persisted locally. */
export function anthropicCompactionEnvelopeInRequest(
  request: AnthropicRequest,
): AnthropicCompactionEnvelopeMatch | undefined {
  let match: AnthropicCompactionEnvelopeMatch | undefined;
  for (let messageIndex = 0; messageIndex < request.messages.length; messageIndex += 1) {
    const message = request.messages[messageIndex]!;
    if (message.role !== 'user') continue;
    const parts = isString(message.content)
      ? [{ text: message.content, partIndex: undefined }]
      : message.content.flatMap((part, partIndex) => (
          part.type === 'text' && isString(part.text) ? [{ text: part.text, partIndex }] : []
        ));
    for (const part of parts) {
      const envelope = parseClaudeCompactionEnvelope(part.text);
      if (!envelope) continue;
      if (match) return undefined;
      match = { messageIndex, partIndex: part.partIndex, ...envelope };
    }
  }
  return match;
}

/** Replace the local readable envelope with an exact provider-private checkpoint. */
export function hydrateAnthropicCompactionRequest(
  request: AnthropicRequest,
  rawBlock: JsonObject,
  expectedSummaryHash: string,
): AnthropicRequest | undefined {
  if (rawBlock.type !== 'compaction' || !isString(rawBlock.content)
    || compactionSummaryHash(rawBlock.content) !== expectedSummaryHash) return undefined;
  const match = anthropicCompactionEnvelopeInRequest(request);
  if (!match || match.summaryHash !== expectedSummaryHash) return undefined;
  const matched = request.messages[match.messageIndex]!;
  const compactionBlock: Exclude<AnthropicRequest['messages'][number]['content'], string>[number] = {
    ...rawBlock,
    type: 'compaction',
    content: rawBlock.content,
  };
  const messages: AnthropicRequest['messages'] = [{
    role: 'assistant',
    content: [compactionBlock],
  }];
  if (isString(matched.content)) {
    if (match.trailingText) messages.push({ role: 'user', content: match.trailingText });
  } else {
    const remainder = matched.content.slice((match.partIndex ?? -1) + 1);
    if (match.trailingText) remainder.unshift({ type: 'text', text: match.trailingText });
    if (remainder.length > 0) messages.push({ role: 'user', content: remainder });
  }
  messages.push(...request.messages.slice(match.messageIndex + 1));
  const hydrated = { ...request, messages };
  const context = isProviderDataRecord(hydrated.context_management)
    ? hydrated.context_management
    : undefined;
  if (!context || !Array.isArray(context.edits)) return hydrated;
  const edits = context.edits.filter(edit => (
    !isJsonObject(edit) || edit.type !== 'clear_thinking_20251015'
  ));
  if (edits.length === context.edits.length) return hydrated;
  if (edits.length > 0) {
    return { ...hydrated, context_management: { ...context, edits } };
  }
  const { context_management: _contextManagement, ...withoutContextManagement } = hydrated;
  return withoutContextManagement;
}

/** Remove model-bound thinking when only the portable summary can be used. */
export function stripThinkingAfterPortableCompaction(
  request: AnthropicRequest,
): AnthropicRequest {
  if (!anthropicCompactionEnvelopeInRequest(request)) return request;
  const removesThinking = request.messages.some(message => (
    Array.isArray(message.content) && message.content.some(block => (
      block.type === 'thinking' || block.type === 'redacted_thinking'
    ))
  ));
  if (!removesThinking) return request;
  const messages: AnthropicRequest['messages'] = request.messages.flatMap(message => {
    if (!Array.isArray(message.content)) return [message];
    const content = message.content.filter(block => (
      block.type !== 'thinking' && block.type !== 'redacted_thinking'
    ));
    if (content.length === 0) return [];
    return [content.length === message.content.length ? message : { ...message, content }];
  });
  return { ...request, messages };
}

function summaryFromJsonContent(content: JsonValue[]): AnthropicServerCompactionResult {
  let compaction: { block: JsonObject; content: string } | undefined;
  const text: string[] = [];
  for (const block of content) {
    if (!isJsonObject(block)) continue;
    if (block.type === 'compaction') {
      if (!isString(block.content)) {
        throw new AnthropicServerCompactionError('Anthropic compaction block content was missing');
      }
      compaction = { block, content: block.content };
    } else if (block.type === 'text' && isString(block.text)) {
      text.push(block.text);
    }
  }
  if (compaction) return { summary: usableSummary(compaction.content), block: compaction.block };
  return { summary: usableSummary(text.join('')) };
}

function parseJsonResponse(body: string): AnthropicServerCompactionResult {
  let value: JsonValue;
  try {
    value = JSON.parse(body);
  } catch {
    throw new AnthropicServerCompactionError('Anthropic response was not complete JSON');
  }
  if (!isJsonObject(value) || value.type !== 'message' || !Array.isArray(value.content)) {
    throw new AnthropicServerCompactionError('Anthropic response was not a completed message');
  }
  return summaryFromJsonContent(value.content);
}

interface StreamCompactionBlock {
  index: number;
  block: JsonObject;
  content?: string;
  stopped: boolean;
}

function sseData(block: string): string {
  return block.split('\n')
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).trimStart())
    .join('\n');
}

function parseSseResponse(body: string): AnthropicServerCompactionResult {
  let started = false;
  let stopped = false;
  const text: string[] = [];
  const compactions = new Map<number, StreamCompactionBlock>();
  let latestCompaction: StreamCompactionBlock | undefined;

  for (const block of body.replace(/\r\n/g, '\n').split('\n\n')) {
    const data = sseData(block);
    if (!data || data === '[DONE]') continue;
    let event: JsonValue;
    try {
      event = JSON.parse(data);
    } catch {
      throw new AnthropicServerCompactionError('Anthropic SSE response contained invalid event data');
    }
    if (!isJsonObject(event)) {
      throw new AnthropicServerCompactionError('Anthropic SSE response contained an invalid event');
    }
    if (event.type === 'error') {
      const error = isJsonObject(event.error) ? event.error : event;
      throw new AnthropicServerCompactionError(
        isString(error.message) ? error.message : 'Anthropic SSE response failed',
        isString(error.type) ? error.type : undefined,
        isString(error.code) ? error.code : undefined,
      );
    }
    if (event.type === 'message_start') started = true;
    if (event.type === 'message_stop') stopped = true;

    if (event.type === 'content_block_start' && isJsonObject(event.content_block)
      && event.content_block.type === 'compaction') {
      const initialContent = event.content_block.content;
      if (!isNumber(event.index) || !Number.isSafeInteger(event.index) || event.index < 0
        || initialContent !== undefined && initialContent !== null && !isString(initialContent)) {
        throw new AnthropicServerCompactionError('Anthropic SSE compaction block was malformed');
      }
      const compaction: StreamCompactionBlock = {
        index: event.index,
        block: { ...event.content_block },
        ...(isString(initialContent) && { content: initialContent }),
        stopped: false,
      };
      compactions.set(event.index, compaction);
      latestCompaction = compaction;
      continue;
    }

    if (event.type === 'content_block_delta' && isJsonObject(event.delta)) {
      if (event.delta.type === 'text_delta' && isString(event.delta.text)) {
        text.push(event.delta.text);
      }
      if (event.delta.type === 'compaction_delta') {
        if (!isNumber(event.index) || !Number.isSafeInteger(event.index)) {
          throw new AnthropicServerCompactionError('Anthropic SSE compaction delta was malformed');
        }
        const compaction = compactions.get(event.index);
        if (!compaction || !isString(event.delta.content)) {
          throw new AnthropicServerCompactionError('Anthropic SSE compaction delta was malformed');
        }
        const content = (compaction.content ?? '') + event.delta.content;
        compaction.content = content;
        compaction.block = {
          ...compaction.block,
          ...event.delta,
          type: 'compaction',
          content,
        };
      }
    }

    if (event.type === 'content_block_stop' && isNumber(event.index)) {
      const compaction = compactions.get(event.index);
      if (compaction) compaction.stopped = true;
    }
  }

  if (!started || !stopped) {
    throw new AnthropicServerCompactionError('Anthropic SSE response ended before message_stop');
  }
  if (latestCompaction) {
    if ([...compactions.values()].some(compaction => (
      !compaction.stopped || compaction.content === undefined
    ))) {
      throw new AnthropicServerCompactionError('Anthropic SSE compaction block was incomplete');
    }
    const content = latestCompaction.content;
    if (!isString(content)) {
      throw new AnthropicServerCompactionError('Anthropic SSE compaction block was incomplete');
    }
    const summary = usableSummary(content);
    return {
      summary,
      block: { ...latestCompaction.block, type: 'compaction', content },
    };
  }
  return { summary: usableSummary(text.join('')) };
}

/** Extract a server compaction block, falling back to an ordinary text summary. */
export function parseAnthropicServerCompactionResponse(
  body: string,
  contentType?: string,
): AnthropicServerCompactionResult {
  if (contentType?.toLowerCase().includes('text/event-stream')) return parseSseResponse(body);
  if (contentType?.toLowerCase().includes('application/json')) return parseJsonResponse(body);
  return body.trimStart().startsWith('{') ? parseJsonResponse(body) : parseSseResponse(body);
}

export function summaryFromAnthropicServerCompactionResponse(
  body: string,
  contentType?: string,
): string {
  return parseAnthropicServerCompactionResponse(body, contentType).summary;
}

function sseEvents(body: string): JsonObject[] {
  return body.replace(/\r\n/g, '\n').split('\n\n').flatMap(block => {
    const data = sseData(block);
    if (!data || data === '[DONE]') return [];
    let parsed: JsonValue;
    try { parsed = JSON.parse(data); } catch { return []; }
    return isJsonObject(parsed) ? [parsed] : [];
  });
}

/** Rewrite a paused native checkpoint as the ordinary text response Claude Code persists. */
export function claudeCodeCompactionResponseBody(
  body: string,
  contentType: string | undefined,
  summary: string,
  model: string,
): string {
  usableSummary(summary);
  if (!contentType?.toLowerCase().includes('text/event-stream')) {
    let parsed: JsonValue;
    try { parsed = JSON.parse(body); } catch {
      throw new AnthropicServerCompactionError('Anthropic response was not complete JSON');
    }
    if (!isJsonObject(parsed) || parsed.type !== 'message') {
      throw new AnthropicServerCompactionError('Anthropic response was not a completed message');
    }
    return JSON.stringify({
      ...parsed,
      model,
      content: [{ type: 'text', text: summary }],
      stop_reason: 'end_turn',
      stop_sequence: null,
    });
  }

  const events = sseEvents(body);
  const output: JsonObject[] = [];
  let insertedText = false;
  let sawDelta = false;
  for (const event of events) {
    if (event.type === 'content_block_start'
      || event.type === 'content_block_delta'
      || event.type === 'content_block_stop') continue;
    if (event.type === 'message_start' && isJsonObject(event.message)) {
      output.push({
        ...event,
        message: {
          ...event.message,
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
        },
      });
      output.push(
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: summary } },
        { type: 'content_block_stop', index: 0 },
      );
      insertedText = true;
      continue;
    }
    if (event.type === 'message_delta') {
      const delta: JsonObject = isJsonObject(event.delta) ? { ...event.delta } : {};
      delta.stop_reason = 'end_turn';
      delta.stop_sequence = null;
      output.push({
        ...event,
        delta,
      });
      sawDelta = true;
      continue;
    }
    if (event.type === 'message_stop' && !sawDelta) {
      output.push({
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 0 },
      });
    }
    output.push(event);
  }
  if (!insertedText || !output.some(event => event.type === 'message_stop')) {
    throw new AnthropicServerCompactionError('Anthropic SSE response ended before message_stop');
  }
  return output.map(event => {
    if (!isString(event.type)) {
      throw new AnthropicServerCompactionError('Anthropic SSE response contained an invalid event');
    }
    return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  }).join('');
}

/** Present the validated server-side summary as the normal Claude Code compact response. */
export function claudeCodeCompactionSummaryResponse(
  summary: string,
  model: string,
  id = `msg_${Date.now()}`,
): JsonObject {
  return {
    id,
    type: 'message',
    role: 'assistant',
    model,
    content: [{ type: 'text', text: usableSummary(summary) }],
    stop_reason: 'end_turn',
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
  };
}
