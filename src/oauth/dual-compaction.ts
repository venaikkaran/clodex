import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { isNumber, isObject, isString } from '../runtime/type-guards.js';
import {
  compactionSummaryHash,
  conversationItemHash,
  conversationItemKind,
  hasMatchingClaudeCompactionEnvelope,
} from './responses-websocket/continuation.js';
import type {
  HydratedCompactionCheckpoint,
  JsonObject,
  JsonValue,
} from './responses-websocket/types.js';
import type { AnthropicRequest } from '../sdk-adapter.js';

const VERSION = 5;
const KEY_PATTERN = /^[a-f0-9]{64}$/;
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const PAIR_PATTERN = new RegExp(`^v5-p-([a-f0-9]{64})-(\\d+)-(${UUID_PATTERN.source.slice(1, -1)})\\.json$`);
const PENDING_PATTERN = new RegExp(
  `^v5-j-(?:[a-f0-9]{64}-)?(${UUID_PATTERN.source.slice(1, -1)})\\.json$`,
);
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_PAIRS_PER_PARTITION = 16;
const PENDING_TTL_MS = 24 * 60 * 60_000;
const locks = new Map<string, Promise<void>>();
const activeJournals = new Set<string>();
const reservations = new Map<string, DualCompactionReservationState>();

export interface DualCompactionNativeHalf {
  checkpoint: HydratedCompactionCheckpoint;
  accountId: string;
  endpoint?: string;
  modelId: string;
  effort?: string;
  compHash?: string;
}

export interface StoredDualCompactionPair extends JsonObject {
  version: typeof VERSION;
  pairId: string;
  checkpointKey: string;
  sessionHash: string;
  agentHash?: string;
  sequence: number;
  parentPairId?: string;
  cursorDigest: string;
  cursorHashes: string[];
  cursorItems: number;
  readableSummary: string;
  readableSummaryHash: string;
  compactedInput: JsonValue[];
  requestInputHashes: string[];
  requestInputKinds: string[];
  expectedAssistantHashes: string[];
  expectedAssistantKinds: string[];
  nativeAccountHash: string;
  nativeEndpointHash?: string;
  nativeModelId: string;
  nativeEffort?: string;
  nativeCompHash?: string;
  lastInputTokens?: number;
  postCompactionInputTokens?: number;
  nextCompactionInputTokens?: number;
  promptFieldHashes?: Record<string, string>;
  createdAt: number;
}

export interface RunDualCompactionOptions<TReadable> {
  directory: string;
  checkpointKey: string;
  sessionId: string;
  agentId?: string;
  cursorInput: JsonValue[];
  createReadable: () => Promise<{ summary: string; value: TReadable }>;
  createNative: () => Promise<DualCompactionNativeHalf>;
  reservation?: DualCompactionReservation;
  now?: () => number;
}

export interface BeginDualCompactionOptions {
  directory: string;
  sessionId: string;
  agentId?: string;
  cursorInput: JsonValue[];
  now?: () => number;
}

/** Opaque process-local handle for one durable in-flight Hybrid checkpoint. */
export interface DualCompactionReservation {
  id: string;
}

interface DualCompactionReservationState {
  directory: string;
  journalPath: string;
  pairId: string;
  sessionHash: string;
  agentHash?: string;
  cursorDigest: string;
  cursorHashes: string[];
  cursorItems: number;
  createdAt: number;
}

function isJsonObject(value: JsonValue): value is JsonObject {
  return isObject(value) && !Array.isArray(value);
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function dualCompactionCursorDigest(input: JsonValue[]): string {
  return hash(JSON.stringify(input.map(conversationItemHash)));
}

/** Provider-neutral snapshot covered by both halves; excludes Claude's compact instruction. */
export function dualCompactionCursorFromAnthropicRequest(
  request: AnthropicRequest,
): JsonValue[] {
  const serialized = JSON.stringify({
    system: request.system,
    tools: request.tools,
    messages: request.messages.slice(0, -1),
  });
  const cursor: JsonValue = JSON.parse(serialized);
  return [cursor];
}

function anthropicResponseText(value: JsonValue): string {
  if (!isJsonObject(value) || !Array.isArray(value.content)) return '';
  return value.content.flatMap(block => (
    isJsonObject(block) && block.type === 'text' && isString(block.text)
      ? [block.text]
      : []
  )).join('');
}

export class AnthropicTerminalResponseError extends Error {
  readonly errorCode?: string;
  readonly errorType?: string;

  constructor(message: string, errorCode?: string, errorType?: string) {
    super(message);
    this.name = 'AnthropicTerminalResponseError';
    this.errorCode = errorCode;
    this.errorType = errorType;
  }
}

export interface AnthropicTerminalResponse {
  text: string;
}

function parseAnthropicJsonResponse(body: string): AnthropicTerminalResponse {
  let value: JsonValue;
  try {
    value = JSON.parse(body);
  } catch {
    throw new AnthropicTerminalResponseError('Anthropic response was not complete JSON');
  }
  if (!isJsonObject(value) || value.type !== 'message' || !Array.isArray(value.content)) {
    throw new AnthropicTerminalResponseError('Anthropic response was not a completed message');
  }
  return { text: anthropicResponseText(value) };
}

function parseAnthropicSseResponse(body: string): AnthropicTerminalResponse {
  let text = '';
  let started = false;
  let stopped = false;
  let terminalError: AnthropicTerminalResponseError | undefined;
  const blocks = body.replace(/\r\n/g, '\n').split('\n\n');
  for (const block of blocks) {
    const data = block.split('\n')
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart())
      .join('\n');
    if (!data || data === '[DONE]') continue;
    let event: JsonValue;
    try {
      event = JSON.parse(data);
    } catch {
      terminalError ??= new AnthropicTerminalResponseError(
        'Anthropic SSE response contained invalid event data',
      );
      continue;
    }
    if (!isJsonObject(event)) continue;
    if (event.type === 'error') {
      const nested = isJsonObject(event.error) ? event.error : event;
      terminalError ??= new AnthropicTerminalResponseError(
        isString(nested.message) ? nested.message : 'Anthropic SSE response failed',
        isString(nested.code) ? nested.code : undefined,
        isString(nested.type) ? nested.type : undefined,
      );
      continue;
    }
    if (event.type === 'message_start') started = true;
    if (event.type === 'message_stop') stopped = true;
    const delta = isJsonObject(event.delta) ? event.delta : undefined;
    if (event.type === 'content_block_delta'
      && delta?.type === 'text_delta'
      && isString(delta.text)) {
      text += delta.text;
    }
    if (event.type === 'content_block_start' && isJsonObject(event.content_block)
      && event.content_block.type === 'text' && isString(event.content_block.text)) {
      text += event.content_block.text;
    }
  }
  if (terminalError) throw terminalError;
  if (!started || !stopped) {
    throw new AnthropicTerminalResponseError(
      'Anthropic SSE response ended before message_stop',
    );
  }
  return { text };
}

/** Validate a complete Anthropic response before it can advance durable state. */
export function parseAnthropicTerminalResponse(
  body: string,
  contentType?: string,
): AnthropicTerminalResponse {
  if (contentType?.toLowerCase().includes('text/event-stream')) {
    return parseAnthropicSseResponse(body);
  }
  if (contentType?.toLowerCase().includes('application/json')) {
    return parseAnthropicJsonResponse(body);
  }
  return body.trimStart().startsWith('{')
    ? parseAnthropicJsonResponse(body)
    : parseAnthropicSseResponse(body);
}

/** Extract the real compact summary from a completed Anthropic JSON or SSE response. */
export function readableSummaryFromAnthropicResponse(
  body: string,
  contentType?: string,
): string {
  const { text } = parseAnthropicTerminalResponse(body, contentType);
  if (!compactionSummaryHash(text)) {
    throw new Error('Anthropic compact response did not contain a usable readable summary');
  }
  return text;
}

function hasOpaqueState(input: JsonValue[]): boolean {
  return input.some(value => isJsonObject(value)
    && (value.type === 'compaction' || value.type === 'compaction_summary')
    && isString(value.encrypted_content)
    && value.encrypted_content.length > 0);
}

function cursorContainsReadableSummary(
  value: JsonValue,
  expectedSummaryHash: string,
): boolean {
  if (isString(value)) return compactionSummaryHash(value) === expectedSummaryHash;
  if (Array.isArray(value)) {
    return value.some(candidate => cursorContainsReadableSummary(candidate, expectedSummaryHash));
  }
  if (!isJsonObject(value)) return false;
  if (hasMatchingClaudeCompactionEnvelope({ input: [value] }, expectedSummaryHash)) return true;
  return Object.values(value).some(candidate => (
    cursorContainsReadableSummary(candidate, expectedSummaryHash)
  ));
}

function sameConversation(
  pair: StoredDualCompactionPair,
  sessionHash: string,
  agentHash: string | undefined,
): boolean {
  return pair.sessionHash === sessionHash && pair.agentHash === agentHash;
}

function readableAssistantMessage(itemId: string, text: string): JsonObject {
  return {
    type: 'message',
    id: itemId,
    status: 'completed',
    role: 'assistant',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
}

function nativeCompactedPrefix(checkpoint: HydratedCompactionCheckpoint): JsonValue[] {
  const assistantCount = checkpoint.expectedAssistantHashes.length;
  if (assistantCount !== checkpoint.expectedAssistantKinds.length
    || assistantCount > checkpoint.compactedInput.length) {
    throw new Error('Native compaction assistant tail is inconsistent');
  }
  const prefixLength = checkpoint.compactedInput.length - assistantCount;
  for (let index = 0; index < assistantCount; index += 1) {
    const item = checkpoint.compactedInput[prefixLength + index]!;
    if (conversationItemHash(item) !== checkpoint.expectedAssistantHashes[index]
      || conversationItemKind(item) !== checkpoint.expectedAssistantKinds[index]) {
      throw new Error('Native compaction assistant tail does not match its checkpoint');
    }
  }
  return checkpoint.compactedInput.slice(0, prefixLength);
}

function ensureDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('Dual compaction store must be a real directory');
  }
  try { chmodSync(directory, 0o700); } catch { /* best effort */ }
}

function syncDirectory(directory: string): void {
  const fd = openSync(directory, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function writePrivateAtomic(path: string, serialized: string): void {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, serialized, { encoding: 'utf8', mode: 0o600 });
    const fd = openSync(temporary, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, path);
    syncDirectory(dirname(path));
    try { chmodSync(path, 0o600); } catch { /* best effort */ }
  } finally {
    rmSync(temporary, { force: true });
  }
}

function reservationRecord(
  state: DualCompactionReservationState,
  checkpoint?: {
    checkpointKey: string;
    sequence: number;
    parentPairId?: string;
  },
): JsonObject {
  return {
    version: VERSION,
    pairId: state.pairId,
    sessionHash: state.sessionHash,
    agentHash: state.agentHash,
    cursorDigest: state.cursorDigest,
    cursorHashes: state.cursorHashes,
    cursorItems: state.cursorItems,
    createdAt: state.createdAt,
    checkpointKey: checkpoint?.checkpointKey,
    sequence: checkpoint?.sequence,
    parentPairId: checkpoint?.parentPairId,
  };
}

function releaseReservation(state: DualCompactionReservationState): void {
  reservations.delete(state.pairId);
  activeJournals.delete(state.journalPath);
  rmSync(state.journalPath, { force: true });
  syncDirectory(state.directory);
}

/** Publish a pending journal before either provider starts compaction work. */
export function beginDualCompaction(
  options: BeginDualCompactionOptions,
): DualCompactionReservation {
  if (!options.sessionId.trim() || options.cursorInput.length === 0) {
    throw new Error('Dual compaction requires a session and non-empty cursor');
  }
  ensureDirectory(options.directory);
  const pairId = randomUUID();
  const state: DualCompactionReservationState = {
    directory: options.directory,
    journalPath: join(options.directory, `v5-j-${pairId}.json`),
    pairId,
    sessionHash: hash(options.sessionId),
    agentHash: options.agentId ? hash(options.agentId) : undefined,
    cursorDigest: dualCompactionCursorDigest(options.cursorInput),
    cursorHashes: options.cursorInput.map(conversationItemHash),
    cursorItems: options.cursorInput.length,
    createdAt: options.now?.() ?? Date.now(),
  };
  activeJournals.add(state.journalPath);
  try {
    writePrivateAtomic(state.journalPath, `${JSON.stringify(reservationRecord(state))}\n`);
    reservations.set(pairId, state);
    return { id: pairId };
  } catch (error) {
    activeJournals.delete(state.journalPath);
    rmSync(state.journalPath, { force: true });
    throw error;
  }
}

/** Cancel provider work that failed before it reached atomic publication. */
export function cancelDualCompaction(reservation: DualCompactionReservation): void {
  const state = reservations.get(reservation.id);
  if (state) releaseReservation(state);
}

function pairPath(directory: string, pair: Pick<StoredDualCompactionPair, 'checkpointKey' | 'sequence' | 'pairId'>): string {
  return join(directory, `v5-p-${pair.checkpointKey}-${pair.sequence}-${pair.pairId}.json`);
}

function isStoredPair(value: JsonValue, now: number): value is StoredDualCompactionPair {
  if (!isJsonObject(value)) return false;
  const record = value;
  if (record.version !== VERSION
    || !isString(record.pairId)
    || !UUID_PATTERN.test(record.pairId)
    || !isString(record.checkpointKey)
    || !KEY_PATTERN.test(record.checkpointKey)
    || !isString(record.sessionHash)
    || !HASH_PATTERN.test(record.sessionHash)
    || (record.agentHash !== undefined
      && (!isString(record.agentHash) || !HASH_PATTERN.test(record.agentHash)))
    || !isNumber(record.sequence)
    || !Number.isSafeInteger(record.sequence)
    || record.sequence < 1
    || (record.parentPairId !== undefined
      && (!isString(record.parentPairId) || !UUID_PATTERN.test(record.parentPairId)))
    || !isString(record.cursorDigest)
    || !HASH_PATTERN.test(record.cursorDigest)
    || !Array.isArray(record.cursorHashes)
    || !record.cursorHashes.every(candidate => isString(candidate) && /^[a-f0-9]{16}$/.test(candidate))
    || hash(JSON.stringify(record.cursorHashes)) !== record.cursorDigest
    || !isNumber(record.cursorItems)
    || !Number.isSafeInteger(record.cursorItems)
    || record.cursorItems < 1
    || record.cursorItems !== record.cursorHashes.length
    || !isString(record.readableSummary)
    || !isString(record.readableSummaryHash)
    || compactionSummaryHash(record.readableSummary) !== record.readableSummaryHash
    || !Array.isArray(record.compactedInput)
    || !hasOpaqueState(record.compactedInput)
    || !isString(record.nativeAccountHash)
    || !HASH_PATTERN.test(record.nativeAccountHash)
    || (record.nativeEndpointHash !== undefined
      && (!isString(record.nativeEndpointHash) || !HASH_PATTERN.test(record.nativeEndpointHash)))
    || !isString(record.nativeModelId)
    || record.nativeModelId.length < 1
    || record.nativeModelId.length > 128
    || !isNumber(record.createdAt)
    || !Number.isSafeInteger(record.createdAt)
    || record.createdAt < 0
    || record.createdAt > now) return false;
  for (const field of [
    record.requestInputHashes,
    record.requestInputKinds,
    record.expectedAssistantHashes,
    record.expectedAssistantKinds,
  ]) {
    if (!Array.isArray(field) || !field.every(isString)) return false;
  }
  // SAFETY: Every required v5 field and parallel-array invariant is validated above.
  const pair = record as StoredDualCompactionPair;
  return pair.requestInputHashes.length === pair.requestInputKinds.length
    && pair.expectedAssistantHashes.length === pair.expectedAssistantKinds.length;
}

function readPair(path: string, now: number): StoredDualCompactionPair | undefined {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_FILE_BYTES) return undefined;
  const parsed: JsonValue = JSON.parse(readFileSync(path, 'utf8'));
  return isStoredPair(parsed, now) ? parsed : undefined;
}

export function loadStoredDualCompactionPairs(
  directory: string,
  checkpointKey?: string,
  now = Date.now(),
): StoredDualCompactionPair[] {
  if (!existsSync(directory)) return [];
  ensureDirectory(directory);
  const pairs: StoredDualCompactionPair[] = [];
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (PENDING_PATTERN.test(name)) {
      try {
        // A journal from a previous process cannot finish. Remove it so the
        // prior committed pair remains usable after restart. Current jobs keep
        // their path registered until publication or failure finishes.
        if (!activeJournals.has(path) || now - lstatSync(path).mtimeMs >= PENDING_TTL_MS) {
          rmSync(path, { force: true });
        }
      } catch { /* ignore incomplete journals */ }
      continue;
    }
    const match = PAIR_PATTERN.exec(name);
    if (!match || (checkpointKey && match[1] !== checkpointKey)) continue;
    try {
      const pair = readPair(path, now);
      if (!pair
        || pair.checkpointKey !== match[1]
        || pair.sequence !== Number(match[2])
        || pair.pairId !== match[3]) {
        rmSync(path, { force: true });
        continue;
      }
      pairs.push(pair);
    } catch {
      rmSync(path, { force: true });
    }
  }
  return pairs.toSorted((left, right) => right.sequence - left.sequence
    || right.createdAt - left.createdAt);
}

export interface DualCompactionSessionState {
  pending: boolean;
  latest?: StoredDualCompactionPair;
}

export function dualCompactionStateForSession(
  directory: string,
  sessionId: string,
  agentId?: string,
  now = Date.now(),
): DualCompactionSessionState {
  if (!existsSync(directory)) return { pending: false };
  ensureDirectory(directory);
  const sessionHash = hash(sessionId);
  const agentHash = agentId ? hash(agentId) : undefined;
  const latest = loadStoredDualCompactionPairs(directory, undefined, now)
    .find(pair => pair.sessionHash === sessionHash && pair.agentHash === agentHash);
  let pending = false;
  for (const name of readdirSync(directory)) {
    if (!PENDING_PATTERN.test(name)) continue;
    try {
      const value: JsonValue = JSON.parse(readFileSync(join(directory, name), 'utf8'));
      if (!isJsonObject(value)) continue;
      if (value.sessionHash === sessionHash && value.agentHash === agentHash) {
        pending = true;
        break;
      }
    } catch { /* incomplete journals are never active checkpoints */ }
  }
  return { pending, latest };
}

export function dualCompactionPairAsCheckpoint(
  pair: StoredDualCompactionPair,
  directory: string,
  now = Date.now(),
): HydratedCompactionCheckpoint {
  return {
    connectionId: 0,
    lineageId: 0,
    lineageKey: pair.pairId,
    key: pair.checkpointKey,
    requestInputHashes: pair.requestInputHashes,
    requestInputKinds: pair.requestInputKinds,
    expectedAssistantHashes: pair.expectedAssistantHashes,
    expectedAssistantKinds: pair.expectedAssistantKinds,
    compactedInput: pair.compactedInput,
    lastInputTokens: pair.lastInputTokens,
    postCompactionInputTokens: pair.postCompactionInputTokens,
    nextCompactionInputTokens: pair.nextCompactionInputTokens,
    claudeCompactionSummaryHash: pair.readableSummaryHash,
    promptFieldHashes: pair.promptFieldHashes,
    lastUsedAt: now,
    ttlMs: Number.POSITIVE_INFINITY,
    checkpointStoreDir: directory,
    // The v5 pair is independently durable. Runtime continuations should use
    // normal cache retention so their derived v4 heads cannot fill the
    // non-evictable OpenAI-locked quota after repeated Hybrid checkpoints.
    retention: 'cache',
  };
}

async function withPairLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  const queued = previous.then(() => current);
  locks.set(key, queued);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (locks.get(key) === queued) locks.delete(key);
  }
}

export async function runDualCompaction<TReadable>(
  options: RunDualCompactionOptions<TReadable>,
): Promise<{ readable: TReadable; pair: StoredDualCompactionPair }> {
  if (!KEY_PATTERN.test(options.checkpointKey)
    || !options.sessionId.trim()
    || options.cursorInput.length === 0) {
    if (options.reservation) cancelDualCompaction(options.reservation);
    throw new Error('Dual compaction requires a session, valid checkpoint key, and non-empty cursor');
  }
  const reservation = options.reservation ?? beginDualCompaction(options);
  const reserved = reservations.get(reservation.id);
  if (!reserved) throw new Error('Dual compaction reservation is missing or already finished');

  try {
    const requestedAgentHash = options.agentId ? hash(options.agentId) : undefined;
    if (reserved.directory !== options.directory
      || reserved.sessionHash !== hash(options.sessionId)
      || reserved.agentHash !== requestedAgentHash
      || reserved.cursorDigest !== dualCompactionCursorDigest(options.cursorInput)) {
      throw new Error('Dual compaction reservation does not match its session cursor');
    }
    return await withPairLock(options.checkpointKey, async () => {
      const now = options.now?.() ?? reserved.createdAt;
      const storedPairs = loadStoredDualCompactionPairs(
        options.directory,
        options.checkpointKey,
        now,
      );
      const conversationPairs = storedPairs.filter(pair => sameConversation(
        pair,
        reserved.sessionHash,
        reserved.agentHash,
      ));
      const previous = conversationPairs.find(pair => options.cursorInput.some(value => (
        cursorContainsReadableSummary(value, pair.readableSummaryHash)
      )));
      const pairId = reserved.pairId;
      // Sequence numbers stay unique within the checkpoint partition. Parentage
      // is separate: it follows the readable summary actually present in this branch.
      const sequence = (storedPairs[0]?.sequence ?? 0) + 1;
      writePrivateAtomic(reserved.journalPath, `${JSON.stringify(reservationRecord(reserved, {
        checkpointKey: options.checkpointKey,
        sequence,
        parentPairId: previous?.pairId,
      }))}\n`);
      const [readable, native] = await Promise.all([
        options.createReadable(),
        options.createNative(),
      ]);
      const readableSummaryHash = compactionSummaryHash(readable.summary);
      if (!readableSummaryHash) throw new Error('Readable compaction summary is missing or too short');
      if (native.checkpoint.key !== options.checkpointKey) {
        throw new Error('Native checkpoint belongs to a different session partition');
      }
      const assistant = readableAssistantMessage(`msg_${pairId}`, readable.summary);
      const nativePrefix = nativeCompactedPrefix(native.checkpoint);
      const compactedInput = [...nativePrefix, assistant];
      if (!hasOpaqueState(compactedInput)) throw new Error('Native compaction returned no opaque state');
      const pair: StoredDualCompactionPair = {
        version: VERSION,
        pairId,
        checkpointKey: options.checkpointKey,
        sessionHash: hash(options.sessionId),
        agentHash: options.agentId ? hash(options.agentId) : undefined,
        sequence,
        parentPairId: previous?.pairId,
        cursorDigest: reserved.cursorDigest,
        cursorHashes: reserved.cursorHashes,
        cursorItems: reserved.cursorItems,
        readableSummary: readable.summary,
        readableSummaryHash,
        compactedInput,
        requestInputHashes: native.checkpoint.requestInputHashes,
        requestInputKinds: native.checkpoint.requestInputKinds,
        expectedAssistantHashes: [conversationItemHash(assistant)],
        expectedAssistantKinds: [conversationItemKind(assistant)],
        nativeAccountHash: hash(native.accountId),
        nativeEndpointHash: native.endpoint ? hash(native.endpoint) : undefined,
        nativeModelId: native.modelId,
        nativeEffort: native.effort,
        nativeCompHash: native.compHash,
        lastInputTokens: native.checkpoint.lastInputTokens,
        postCompactionInputTokens: native.checkpoint.postCompactionInputTokens,
        nextCompactionInputTokens: native.checkpoint.nextCompactionInputTokens,
        promptFieldHashes: native.checkpoint.promptFieldHashes,
        createdAt: now,
      };
      if (!isStoredPair(pair, now)) throw new Error('Dual compaction pair failed validation');
      const serialized = `${JSON.stringify(pair)}\n`;
      if (Buffer.byteLength(serialized) > MAX_FILE_BYTES) {
        throw new Error('Dual compaction pair exceeds the durable checkpoint limit');
      }
      writePrivateAtomic(pairPath(options.directory, pair), serialized);
      const obsolete = loadStoredDualCompactionPairs(
        options.directory,
        options.checkpointKey,
        now,
      ).filter(candidate => sameConversation(
        candidate,
        reserved.sessionHash,
        reserved.agentHash,
      )).slice(MAX_PAIRS_PER_PARTITION);
      for (const candidate of obsolete) rmSync(pairPath(options.directory, candidate), { force: true });
      return { readable: readable.value, pair };
    });
  } finally {
    if (reservations.get(reserved.pairId) === reserved) releaseReservation(reserved);
  }
}
