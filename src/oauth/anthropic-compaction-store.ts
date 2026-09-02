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
import { getAnthropicCompactionCheckpointsPath } from '../config/paths.js';
import { isNumber, isObject, isString } from '../runtime/type-guards.js';
import { compactionSummaryHash } from './responses-websocket/continuation.js';
import { canonicalJson } from './responses-websocket/fingerprint.js';
import type { JsonObject, JsonValue } from './responses-websocket/types.js';

const SCHEMA_VERSION = 1;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_GENERATIONS = 16;
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const FILE_PATTERN = new RegExp(`^v${SCHEMA_VERSION}-a-(${UUID_PATTERN.source.slice(1, -1)})\\.json$`);

export interface AnthropicCompactionIdentity {
  sessionId: string;
  agentId?: string;
  modelId: string;
  effort?: string;
  endpoint?: string;
  accountId?: string;
  system?: JsonValue;
  tools?: JsonValue;
}

export interface StoredAnthropicCompactionCheckpoint extends JsonObject {
  schemaVersion: typeof SCHEMA_VERSION;
  checkpointId: string;
  sessionHash: string;
  agentHash?: string;
  sequence: number;
  parentCheckpointId?: string;
  rawBlock: JsonObject;
  summaryHash: string;
  cursorHash: string;
  modelId: string;
  effort?: string;
  endpointHash?: string;
  accountHash?: string;
  systemHash: string;
  toolsHash: string;
  createdAt: number;
}

export interface SaveAnthropicCompactionCheckpointOptions {
  directory?: string;
  identity: AnthropicCompactionIdentity;
  summary: string;
  cursor: JsonValue[];
  rawBlock: JsonObject;
  parentCheckpointId?: string;
  now?: () => number;
}

export interface LoadAnthropicCompactionCheckpointOptions {
  directory?: string;
  identity: AnthropicCompactionIdentity;
  summary: string;
  cursor?: JsonValue[];
  now?: number;
}

export type AnthropicCompactionLoadResult =
  | { status: 'found'; checkpoint: StoredAnthropicCompactionCheckpoint; corruptFiles: number }
  | { status: 'missing' | 'incompatible' | 'corrupt'; corruptFiles: number };

function isJsonObject(value: JsonValue): value is JsonObject {
  return isObject(value) && !Array.isArray(value);
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function hashJson(value: JsonValue): string {
  return hash(canonicalJson(value));
}

function optionalHash(value: string | undefined): string | undefined {
  return value === undefined ? undefined : hash(value);
}

function anthropicCompactionCursorHash(cursor: JsonValue[]): string {
  return hashJson(cursor);
}

function isBoundedIdentity(value: JsonValue, maximum: number): value is string {
  return isString(value)
    && value.length > 0
    && value.length <= maximum
    && /^[\x21-\x7e]+$/.test(value);
}

function ensureDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('Anthropic compaction store must be a real directory');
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

function identityMatches(
  checkpoint: StoredAnthropicCompactionCheckpoint,
  identity: AnthropicCompactionIdentity,
  summaryHash: string,
  cursorHash?: string,
): boolean {
  return checkpoint.sessionHash === hash(identity.sessionId)
    && checkpoint.agentHash === optionalHash(identity.agentId)
    && checkpoint.summaryHash === summaryHash
    && (cursorHash === undefined || checkpoint.cursorHash === cursorHash)
    && checkpoint.modelId === identity.modelId
    && checkpoint.effort === identity.effort
    && checkpoint.endpointHash === optionalHash(identity.endpoint)
    && checkpoint.accountHash === optionalHash(identity.accountId)
    && checkpoint.systemHash === hashJson(identity.system ?? null)
    && checkpoint.toolsHash === hashJson(identity.tools ?? null);
}

function isStoredCheckpoint(value: JsonValue, now: number): value is StoredAnthropicCompactionCheckpoint {
  if (!isJsonObject(value)) return false;
  const record = value;
  return record.schemaVersion === SCHEMA_VERSION
    && isString(record.checkpointId)
    && UUID_PATTERN.test(record.checkpointId)
    && isString(record.sessionHash)
    && HASH_PATTERN.test(record.sessionHash)
    && (record.agentHash === undefined || (isString(record.agentHash) && HASH_PATTERN.test(record.agentHash)))
    && isNumber(record.sequence)
    && Number.isSafeInteger(record.sequence)
    && record.sequence > 0
    && (record.parentCheckpointId === undefined
      || (isString(record.parentCheckpointId) && UUID_PATTERN.test(record.parentCheckpointId)))
    && isJsonObject(record.rawBlock)
    && record.rawBlock.type === 'compaction'
    && isString(record.rawBlock.content)
    && isString(record.summaryHash)
    && HASH_PATTERN.test(record.summaryHash)
    && compactionSummaryHash(record.rawBlock.content) === record.summaryHash
    && (record.rawBlock.encrypted_content === undefined
      || record.rawBlock.encrypted_content === null
      || isString(record.rawBlock.encrypted_content))
    && isString(record.cursorHash)
    && HASH_PATTERN.test(record.cursorHash)
    && isBoundedIdentity(record.modelId, 128)
    && (record.effort === undefined || isBoundedIdentity(record.effort, 32))
    && (record.endpointHash === undefined
      || (isString(record.endpointHash) && HASH_PATTERN.test(record.endpointHash)))
    && (record.accountHash === undefined
      || (isString(record.accountHash) && HASH_PATTERN.test(record.accountHash)))
    && isString(record.systemHash)
    && HASH_PATTERN.test(record.systemHash)
    && isString(record.toolsHash)
    && HASH_PATTERN.test(record.toolsHash)
    && isNumber(record.createdAt)
    && Number.isSafeInteger(record.createdAt)
    && record.createdAt >= 0
    && record.createdAt <= now;
}

function checkpointPath(directory: string, checkpointId: string): string {
  return join(directory, `v${SCHEMA_VERSION}-a-${checkpointId}.json`);
}

function readCheckpoint(path: string, now: number): StoredAnthropicCompactionCheckpoint | undefined {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_FILE_BYTES) return undefined;
  const parsed: JsonValue = JSON.parse(readFileSync(path, 'utf8'));
  return isStoredCheckpoint(parsed, now) ? parsed : undefined;
}

interface ScanResult {
  checkpoints: StoredAnthropicCompactionCheckpoint[];
  corruptFiles: number;
}

function scan(directory: string, now: number): ScanResult {
  const checkpoints: StoredAnthropicCompactionCheckpoint[] = [];
  let corruptFiles = 0;
  for (const name of readdirSync(directory)) {
    const match = FILE_PATTERN.exec(name);
    if (!match) continue;
    try {
      const checkpoint = readCheckpoint(join(directory, name), now);
      if (!checkpoint || checkpoint.checkpointId !== match[1]) {
        corruptFiles += 1;
        continue;
      }
      try { chmodSync(join(directory, name), 0o600); } catch { /* best effort */ }
      checkpoints.push(checkpoint);
    } catch {
      corruptFiles += 1;
    }
  }
  return { checkpoints, corruptFiles };
}

function newestFirst(
  left: StoredAnthropicCompactionCheckpoint,
  right: StoredAnthropicCompactionCheckpoint,
): number {
  return right.sequence - left.sequence || right.createdAt - left.createdAt;
}

function valueContainsSummary(value: JsonValue, summaryHash: string): boolean {
  if (isString(value)) return compactionSummaryHash(value) === summaryHash;
  if (Array.isArray(value)) return value.some(item => valueContainsSummary(item, summaryHash));
  return isJsonObject(value)
    && Object.values(value).some(item => valueContainsSummary(item, summaryHash));
}

/** Persist one raw Anthropic compaction block without transforming it. */
export function saveAnthropicCompactionCheckpoint(
  options: SaveAnthropicCompactionCheckpointOptions,
): StoredAnthropicCompactionCheckpoint {
  const directory = options.directory ?? getAnthropicCompactionCheckpointsPath();
  const now = options.now?.() ?? Date.now();
  const summaryHash = compactionSummaryHash(options.summary);
  if (!summaryHash || !options.identity.sessionId.trim() || !isBoundedIdentity(options.identity.modelId, 128)
    || (options.identity.effort !== undefined && !isBoundedIdentity(options.identity.effort, 32))
    || (options.parentCheckpointId !== undefined && !UUID_PATTERN.test(options.parentCheckpointId))) {
    throw new Error('Anthropic compaction checkpoint identity is invalid');
  }
  ensureDirectory(directory);
  const sessionHash = hash(options.identity.sessionId);
  const agentHash = optionalHash(options.identity.agentId);
  const previous = scan(directory, now).checkpoints
    .filter(checkpoint => checkpoint.sessionHash === sessionHash && checkpoint.agentHash === agentHash)
    .toSorted(newestFirst);
  const inferredParent = previous.find(candidate => (
    options.cursor.some(value => valueContainsSummary(value, candidate.summaryHash))
  ));
  const checkpoint: StoredAnthropicCompactionCheckpoint = {
    schemaVersion: SCHEMA_VERSION,
    checkpointId: randomUUID(),
    sessionHash,
    agentHash,
    sequence: (previous[0]?.sequence ?? 0) + 1,
    parentCheckpointId: options.parentCheckpointId ?? inferredParent?.checkpointId,
    rawBlock: options.rawBlock,
    summaryHash,
    cursorHash: anthropicCompactionCursorHash(options.cursor),
    modelId: options.identity.modelId,
    effort: options.identity.effort,
    endpointHash: optionalHash(options.identity.endpoint),
    accountHash: optionalHash(options.identity.accountId),
    systemHash: hashJson(options.identity.system ?? null),
    toolsHash: hashJson(options.identity.tools ?? null),
    createdAt: now,
  };
  if (!isStoredCheckpoint(checkpoint, now)) {
    throw new Error('Anthropic compaction checkpoint failed validation');
  }
  const serialized = `${JSON.stringify(checkpoint)}\n`;
  if (Buffer.byteLength(serialized) > MAX_FILE_BYTES) {
    throw new Error('Anthropic compaction checkpoint exceeds the durable limit');
  }
  writePrivateAtomic(checkpointPath(directory, checkpoint.checkpointId), serialized);
  for (const obsolete of [...previous, checkpoint].toSorted(newestFirst).slice(MAX_GENERATIONS)) {
    rmSync(checkpointPath(directory, obsolete.checkpointId), { force: true });
  }
  return checkpoint;
}

/** Load only a checkpoint with the same Claude branch, compact summary, cursor, and route identity. */
export function loadAnthropicCompactionCheckpoint(
  options: LoadAnthropicCompactionCheckpointOptions,
): AnthropicCompactionLoadResult {
  const directory = options.directory ?? getAnthropicCompactionCheckpointsPath();
  if (!existsSync(directory)) return { status: 'missing', corruptFiles: 0 };
  const now = options.now ?? Date.now();
  const summaryHash = compactionSummaryHash(options.summary);
  if (!summaryHash || !options.identity.sessionId.trim() || !isBoundedIdentity(options.identity.modelId, 128)) {
    return { status: 'incompatible', corruptFiles: 0 };
  }
  ensureDirectory(directory);
  const scanned = scan(directory, now);
  const checkpoint = scanned.checkpoints
    .filter(candidate => identityMatches(
      candidate,
      options.identity,
      summaryHash,
      options.cursor ? anthropicCompactionCursorHash(options.cursor) : undefined,
    ))
    .toSorted(newestFirst)[0];
  if (checkpoint) return { status: 'found', checkpoint, corruptFiles: scanned.corruptFiles };
  return {
    status: scanned.corruptFiles > 0 ? 'corrupt' : scanned.checkpoints.length > 0 ? 'incompatible' : 'missing',
    corruptFiles: scanned.corruptFiles,
  };
}
