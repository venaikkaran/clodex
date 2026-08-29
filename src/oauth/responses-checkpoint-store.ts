import { randomUUID } from 'node:crypto';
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
import type { PromptFieldHashes } from './responses-websocket/fingerprint.js';
import type { JsonObject, JsonValue } from './responses-websocket/types.js';

const STORE_VERSION = 4;
const LEGACY_STORE_VERSION = 3;
// Native compact output can legitimately retain a large, dependency-closed
// tool tail (screenshots and workflow results are the common case).
const MAX_CHECKPOINT_FILE_BYTES = 64 * 1024 * 1024;
const CHECKPOINT_FILE_SUFFIX = '.json';
const CHECKPOINT_KEY_PATTERN = /^[a-f0-9]{64}$/;
const ITEM_HASH_PATTERN = /^[a-f0-9]{16}$/;
const SUMMARY_HASH_PATTERN = /^[a-f0-9]{64}$/;
const PROMPT_FIELD_HASH_PATTERN = /^[a-f0-9]{12}$/;
const ITEM_KIND_PATTERN = /^[a-zA-Z0-9_.:-]{1,80}$/;
const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const CHECKPOINT_IDENTITY_PATTERN =
  '[a-f0-9]{64}-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}';
const CHECKPOINT_FILE_PATTERN = new RegExp(`^v${STORE_VERSION}-([cl])-(${CHECKPOINT_IDENTITY_PATTERN})\\.json$`);
const VERSION_3_CHECKPOINT_FILE_PATTERN = new RegExp(`^v${LEGACY_STORE_VERSION}-(${CHECKPOINT_IDENTITY_PATTERN})\\.json$`);
const VERSION_2_CHECKPOINT_FILE_PATTERN = new RegExp(`^${CHECKPOINT_IDENTITY_PATTERN}\\.json$`);
const NATIVE_MARKER_PATTERN = new RegExp(
  'Context compacted natively by OpenAI and retained in Clodex checkpoint '
  + `(${UUID_PATTERN.source.slice(1, -1)})\\. Continue from the attached native context\\.`,
);

type StoredResponsesCheckpointRetention = 'cache' | 'locked';

export interface StoredResponsesCheckpointFile {
  checkpointKey: string;
  lineageKey: string;
  retention: StoredResponsesCheckpointRetention;
  mtimeMs: number;
}

export interface StoredResponsesCheckpoint {
  version: typeof STORE_VERSION;
  retention: StoredResponsesCheckpointRetention;
  markerId?: string;
  checkpointKey: string;
  lineageKey: string;
  requestInputHashes: string[];
  requestInputKinds: string[];
  expectedAssistantHashes: string[];
  expectedAssistantKinds: string[];
  compactedInput: JsonValue[];
  lastInputTokens?: number;
  postCompactionInputTokens?: number;
  nextCompactionInputTokens?: number;
  claudeCompactionSummaryHash?: string;
  promptFieldHashes?: PromptFieldHashes;
  lastUsedAt: number;
}

type LegacyStoredResponsesCheckpoint = Omit<
  StoredResponsesCheckpoint,
  'version' | 'retention' | 'markerId'
> & { version: typeof LEGACY_STORE_VERSION };

export type SaveStoredResponsesCheckpointResult =
  | { ok: true; retention: StoredResponsesCheckpointRetention; evicted: number }
  | { ok: false; reason: 'invalid' | 'too-large' | 'quota-full' | 'locked-conflict' };

interface StoreFile extends StoredResponsesCheckpointFile {
  name: string;
  path: string;
}

function isStringArray<Value>(value: Value): value is Value & string[] {
  return Array.isArray(value) && value.every(isString);
}

function isJsonObject<Value>(value: Value): value is Value & JsonObject {
  return isObject(value) && !Array.isArray(value);
}

function isSafeCounter(value: JsonValue, minimum = 0): value is number {
  return isNumber(value) && Number.isSafeInteger(value) && value >= minimum;
}

function isHashArray(value: JsonValue): value is string[] {
  return isStringArray(value) && value.every(hash => ITEM_HASH_PATTERN.test(hash));
}

function isKindArray(value: JsonValue): value is string[] {
  return isStringArray(value) && value.every(kind => ITEM_KIND_PATTERN.test(kind));
}

function isPromptFieldHashes(value: JsonValue): value is PromptFieldHashes {
  return isJsonObject(value) && Object.entries(value).every(([field, hash]) => (
    field.length > 0
    && field.length <= 128
    && isString(hash)
    && PROMPT_FIELD_HASH_PATTERN.test(hash)
  ));
}

function isCheckpointItem(value: JsonValue): value is JsonObject {
  if (!isJsonObject(value)) return false;
  const kind = isString(value.type) ? value.type : value.role;
  return isString(kind) && ITEM_KIND_PATTERN.test(kind);
}

function markerIdFromCompactedInput(input: JsonValue): string | undefined {
  if (!Array.isArray(input)) return undefined;
  const pending = [...input];
  while (pending.length > 0) {
    const value = pending.pop();
    if (isString(value)) {
      const markerId = NATIVE_MARKER_PATTERN.exec(value)?.[1];
      if (markerId) return markerId;
    } else if (Array.isArray(value)) {
      pending.push(...value);
    } else if (isJsonObject(value)) {
      pending.push(...Object.values(value));
    }
  }
  return undefined;
}

function hasValidCheckpointBody(record: JsonObject, now: number): boolean {
  return isString(record.checkpointKey)
    && CHECKPOINT_KEY_PATTERN.test(record.checkpointKey)
    && isString(record.lineageKey)
    && UUID_PATTERN.test(record.lineageKey)
    && isHashArray(record.requestInputHashes)
    && isKindArray(record.requestInputKinds)
    && record.requestInputHashes.length === record.requestInputKinds.length
    && isHashArray(record.expectedAssistantHashes)
    && isKindArray(record.expectedAssistantKinds)
    && record.expectedAssistantHashes.length === record.expectedAssistantKinds.length
    && Array.isArray(record.compactedInput)
    && record.compactedInput.length > 0
    && record.compactedInput.every(isCheckpointItem)
    && record.compactedInput.some(item => (
      (item.type === 'compaction' || item.type === 'compaction_summary')
      && isString(item.encrypted_content)
      && item.encrypted_content.length > 0
    ))
    && (record.lastInputTokens === undefined || isSafeCounter(record.lastInputTokens))
    && (record.postCompactionInputTokens === undefined
      || isSafeCounter(record.postCompactionInputTokens))
    && (record.nextCompactionInputTokens === undefined
      || isSafeCounter(record.nextCompactionInputTokens, 1))
    && (record.claudeCompactionSummaryHash === undefined
      || (isString(record.claudeCompactionSummaryHash)
        && SUMMARY_HASH_PATTERN.test(record.claudeCompactionSummaryHash)))
    && (record.promptFieldHashes === undefined || isPromptFieldHashes(record.promptFieldHashes))
    && isSafeCounter(record.lastUsedAt)
    && record.lastUsedAt <= now;
}

function isStoredCheckpoint<Value>(
  value: Value,
  now: number,
): value is Value & StoredResponsesCheckpoint {
  if (!isJsonObject(value) || value.version !== STORE_VERSION || !hasValidCheckpointBody(value, now)) {
    return false;
  }
  if (value.retention === 'cache') return value.markerId === undefined;
  return value.retention === 'locked'
    && isString(value.markerId)
    && UUID_PATTERN.test(value.markerId)
    && isString(value.claudeCompactionSummaryHash)
    && markerIdFromCompactedInput(value.compactedInput) === value.markerId;
}

function isLegacyStoredCheckpoint<Value>(
  value: Value,
  now: number,
): value is Value & LegacyStoredResponsesCheckpoint {
  return isJsonObject(value)
    && value.version === LEGACY_STORE_VERSION
    && value.retention === undefined
    && value.markerId === undefined
    && hasValidCheckpointBody(value, now);
}

function checkpointPath(
  directory: string,
  retention: StoredResponsesCheckpointRetention,
  checkpointKey: string,
  lineageKey: string,
): string {
  if (!CHECKPOINT_KEY_PATTERN.test(checkpointKey) || !UUID_PATTERN.test(lineageKey)) {
    throw new Error('Invalid Responses checkpoint identity');
  }
  const kind = retention === 'cache' ? 'c' : 'l';
  return join(directory, `v${STORE_VERSION}-${kind}-${checkpointKey}-${lineageKey}${CHECKPOINT_FILE_SUFFIX}`);
}

function checkpointIdentity(name: string): Omit<StoreFile, 'name' | 'path' | 'mtimeMs'> | undefined {
  const match = CHECKPOINT_FILE_PATTERN.exec(name);
  if (!match) return undefined;
  const identity = match[2]!;
  return {
    retention: match[1] === 'c' ? 'cache' : 'locked',
    checkpointKey: identity.slice(0, 64),
    lineageKey: identity.slice(65),
  };
}

function ensurePrivateDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  assertPrivateDirectory(directory);
}

function assertPrivateDirectory(directory: string): void {
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('Responses checkpoint store must be a real directory');
  }
  try { chmodSync(directory, 0o700); } catch { /* best effort */ }
}

function writeCheckpoint(path: string, serialized: string): void {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, serialized, { encoding: 'utf8', mode: 0o600 });
    const file = openSync(temporary, 'r');
    try { fsyncSync(file); } finally { closeSync(file); }
    renameSync(temporary, path);
    const directory = openSync(dirname(path), 'r');
    try { fsyncSync(directory); } finally { closeSync(directory); }
    try { chmodSync(path, 0o600); } catch { /* best effort */ }
  } finally {
    try { rmSync(temporary, { force: true }); } catch { /* ignore */ }
  }
}

function readCheckpoint(
  path: string,
  now: number,
): StoredResponsesCheckpoint | undefined {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_CHECKPOINT_FILE_BYTES) return undefined;
  const parsed: JsonValue = JSON.parse(readFileSync(path, 'utf8'));
  return isStoredCheckpoint(parsed, now) ? parsed : undefined;
}

function migrateVersion3Checkpoints(directory: string, now: number, ttlMs: number): void {
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (VERSION_2_CHECKPOINT_FILE_PATTERN.test(name)) {
      rmSync(path, { force: true });
      continue;
    }
    const match = VERSION_3_CHECKPOINT_FILE_PATTERN.exec(name);
    if (!match) continue;
    let validated = false;
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_CHECKPOINT_FILE_BYTES) {
        rmSync(path, { force: true });
        continue;
      }
      const parsed: JsonValue = JSON.parse(readFileSync(path, 'utf8'));
      if (!isLegacyStoredCheckpoint(parsed, now)) {
        rmSync(path, { force: true });
        continue;
      }
      validated = true;
      // SAFETY: isLegacyStoredCheckpoint validated every persisted field above.
      const legacy = parsed as LegacyStoredResponsesCheckpoint;
      const markerId = legacy.claudeCompactionSummaryHash
        ? markerIdFromCompactedInput(legacy.compactedInput)
        : undefined;
      if (legacy.claudeCompactionSummaryHash && !markerId) {
        rmSync(path, { force: true });
        continue;
      }
      const retention: StoredResponsesCheckpointRetention = markerId ? 'locked' : 'cache';
      if (retention === 'cache' && now - legacy.lastUsedAt >= ttlMs) {
        rmSync(path, { force: true });
        continue;
      }
      const migrated: StoredResponsesCheckpoint = {
        ...legacy,
        version: STORE_VERSION,
        retention,
      };
      if (markerId) migrated.markerId = markerId;
      const identity = match[1]!;
      if (`${migrated.checkpointKey}-${migrated.lineageKey}` !== identity
        || !isStoredCheckpoint(migrated, now)) {
        rmSync(path, { force: true });
        continue;
      }
      const destination = checkpointPath(
        directory,
        retention,
        migrated.checkpointKey,
        migrated.lineageKey,
      );
      let shouldWrite = true;
      try {
        const existing = readCheckpoint(destination, now);
        shouldWrite = !existing || existing.lastUsedAt < migrated.lastUsedAt;
      } catch { /* replace invalid destination */ }
      if (shouldWrite) writeCheckpoint(destination, `${JSON.stringify(migrated)}\n`);
      if (retention === 'locked') {
        rmSync(checkpointPath(directory, 'cache', migrated.checkpointKey, migrated.lineageKey), {
          force: true,
        });
      }
      rmSync(path, { force: true });
    } catch {
      // Preserve validated state if the replacement write failed; corrupt
      // legacy files are not useful and would otherwise be retried forever.
      if (!validated) try { rmSync(path, { force: true }); } catch { /* ignore */ }
    }
  }
}

function storeFiles(directory: string): StoreFile[] {
  return readdirSync(directory).flatMap(name => {
    const identity = checkpointIdentity(name);
    if (!identity) return [];
    const path = join(directory, name);
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_CHECKPOINT_FILE_BYTES) {
        rmSync(path, { force: true });
        return [];
      }
      return [{ ...identity, name, path, mtimeMs: stat.mtimeMs }];
    } catch {
      try { rmSync(path, { force: true }); } catch { /* ignore */ }
      return [];
    }
  });
}

function removeDuplicateCaches(files: StoreFile[]): StoreFile[] {
  const lockedIdentities = new Set(files
    .filter(file => file.retention === 'locked')
    .map(file => `${file.checkpointKey}:${file.lineageKey}`));
  return files.filter(file => {
    if (file.retention === 'locked'
      || !lockedIdentities.has(`${file.checkpointKey}:${file.lineageKey}`)) return true;
    rmSync(file.path, { force: true });
    return false;
  });
}

export function loadStoredResponsesCheckpoints(
  directory: string,
  now: number,
  ttlMs: number,
): StoredResponsesCheckpoint[] {
  if (!existsSync(directory)) return [];
  assertPrivateDirectory(directory);
  migrateVersion3Checkpoints(directory, now, ttlMs);
  const loaded: StoredResponsesCheckpoint[] = [];
  for (const file of removeDuplicateCaches(storeFiles(directory))) {
    try {
      const parsed = readCheckpoint(file.path, now);
      if (
        !parsed
        || parsed.checkpointKey !== file.checkpointKey
        || parsed.lineageKey !== file.lineageKey
        || parsed.retention !== file.retention
        || (parsed.retention === 'cache' && now - parsed.lastUsedAt >= ttlMs)
      ) {
        rmSync(file.path, { force: true });
        continue;
      }
      loaded.push(parsed);
    } catch {
      try { rmSync(file.path, { force: true }); } catch { /* ignore */ }
    }
  }
  return loaded;
}

export function listStoredResponsesCheckpointFiles(
  directory: string,
  now: number,
  ttlMs: number,
): StoredResponsesCheckpointFile[] {
  if (!existsSync(directory)) return [];
  assertPrivateDirectory(directory);
  migrateVersion3Checkpoints(directory, now, ttlMs);
  const files: StoredResponsesCheckpointFile[] = [];
  for (const file of removeDuplicateCaches(storeFiles(directory))) {
    if (file.retention === 'cache' && now - file.mtimeMs >= ttlMs) {
      rmSync(file.path, { force: true });
      continue;
    }
    files.push({
      checkpointKey: file.checkpointKey,
      lineageKey: file.lineageKey,
      retention: file.retention,
      mtimeMs: file.mtimeMs,
    });
  }
  return files;
}

export function loadStoredResponsesCheckpoint(
  directory: string,
  checkpointKey: string,
  lineageKey: string,
): StoredResponsesCheckpoint | undefined {
  try {
    if (!existsSync(directory)) return undefined;
    assertPrivateDirectory(directory);
    migrateVersion3Checkpoints(directory, Date.now(), Number.POSITIVE_INFINITY);
    for (const retention of ['locked', 'cache'] as const) {
      const path = checkpointPath(directory, retention, checkpointKey, lineageKey);
      if (!existsSync(path)) continue;
      const parsed = readCheckpoint(path, Date.now());
      if (
        !parsed
        || parsed.checkpointKey !== checkpointKey
        || parsed.lineageKey !== lineageKey
        || parsed.retention !== retention
      ) {
        rmSync(path, { force: true });
        continue;
      }
      if (retention === 'locked') {
        rmSync(checkpointPath(directory, 'cache', checkpointKey, lineageKey), { force: true });
      }
      return parsed;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function normalizeSaveCheckpoint(
  checkpoint: StoredResponsesCheckpoint | LegacyStoredResponsesCheckpoint,
): StoredResponsesCheckpoint | undefined {
  if (checkpoint.version === STORE_VERSION) {
    return isStoredCheckpoint(checkpoint, Date.now()) ? checkpoint : undefined;
  }
  if (!isLegacyStoredCheckpoint(checkpoint, Date.now())) return undefined;
  return { ...checkpoint, version: STORE_VERSION, retention: 'cache' };
}

function pruneCaches(
  files: StoreFile[],
  checkpointKey: string,
  maxPerPartition: number,
  maxTotal: number,
): number {
  let retained = [...files];
  let evicted = 0;
  const prune = (candidates: StoreFile[], excess: number): void => {
    for (const candidate of candidates
      .filter(file => file.retention === 'cache')
      .toSorted((left, right) => left.mtimeMs - right.mtimeMs || left.name.localeCompare(right.name))
      .slice(0, Math.max(0, excess))) {
      rmSync(candidate.path, { force: true });
      retained = retained.filter(file => file.path !== candidate.path);
      evicted += 1;
    }
  };
  const partition = retained.filter(file => file.checkpointKey === checkpointKey);
  prune(partition, partition.length - maxPerPartition);
  prune(retained, retained.length - maxTotal);
  return evicted;
}

export function saveStoredResponsesCheckpoint(
  directory: string,
  checkpoint: LegacyStoredResponsesCheckpoint,
  maxPerPartition: number,
  maxTotal: number,
): boolean;
export function saveStoredResponsesCheckpoint(
  directory: string,
  checkpoint: StoredResponsesCheckpoint,
  maxPerPartition: number,
  maxTotal: number,
  supersededLineageKey?: string,
): SaveStoredResponsesCheckpointResult;
export function saveStoredResponsesCheckpoint(
  directory: string,
  checkpoint: StoredResponsesCheckpoint | LegacyStoredResponsesCheckpoint,
  maxPerPartition: number,
  maxTotal: number,
  supersededLineageKey?: string,
): SaveStoredResponsesCheckpointResult | boolean {
  const legacyResult = checkpoint.version === LEGACY_STORE_VERSION;
  const finish = (result: SaveStoredResponsesCheckpointResult): SaveStoredResponsesCheckpointResult | boolean => (
    legacyResult ? result.ok : result
  );
  const normalized = normalizeSaveCheckpoint(checkpoint);
  if (!normalized
    || !Number.isSafeInteger(maxPerPartition)
    || maxPerPartition < 1
    || !Number.isSafeInteger(maxTotal)
    || maxTotal < 1
    || (supersededLineageKey !== undefined
      && (normalized.retention !== 'locked'
        || !UUID_PATTERN.test(supersededLineageKey)
        || supersededLineageKey === normalized.lineageKey))) {
    return finish({ ok: false, reason: 'invalid' });
  }
  const serialized = `${JSON.stringify(normalized)}\n`;
  if (Buffer.byteLength(serialized, 'utf8') > MAX_CHECKPOINT_FILE_BYTES) {
    return finish({ ok: false, reason: 'too-large' });
  }
  ensurePrivateDirectory(directory);
  migrateVersion3Checkpoints(directory, Date.now(), Number.POSITIVE_INFINITY);
  let files = removeDuplicateCaches(storeFiles(directory));
  const identity = `${normalized.checkpointKey}:${normalized.lineageKey}`;
  if (normalized.retention === 'cache' && files.some(file => (
    file.retention === 'locked'
    && `${file.checkpointKey}:${file.lineageKey}` === identity
  ))) return finish({ ok: false, reason: 'locked-conflict' });

  if (normalized.retention === 'locked') {
    const alreadyLocked = files.some(file => (
      file.retention === 'locked'
      && `${file.checkpointKey}:${file.lineageKey}` === identity
    ));
    const locked = files.filter(file => file.retention === 'locked');
    const lockedInPartition = locked.filter(file => file.checkpointKey === normalized.checkpointKey);
    const replacesLocked = supersededLineageKey !== undefined && lockedInPartition.some(file => (
      file.lineageKey === supersededLineageKey
    ));
    if (!alreadyLocked
      && (locked.length - Number(replacesLocked) >= maxTotal
        || lockedInPartition.length - Number(replacesLocked) >= maxPerPartition)) {
      return finish({ ok: false, reason: 'quota-full' });
    }
  }

  const path = checkpointPath(
    directory,
    normalized.retention,
    normalized.checkpointKey,
    normalized.lineageKey,
  );
  writeCheckpoint(path, serialized);
  if (supersededLineageKey !== undefined) {
    deleteStoredResponsesCheckpoint(
      directory,
      normalized.checkpointKey,
      supersededLineageKey,
    );
  }
  if (normalized.retention === 'locked') {
    rmSync(checkpointPath(directory, 'cache', normalized.checkpointKey, normalized.lineageKey), {
      force: true,
    });
  }
  files = removeDuplicateCaches(storeFiles(directory));
  const evicted = pruneCaches(
    files,
    normalized.checkpointKey,
    maxPerPartition,
    maxTotal,
  );
  if (!existsSync(path)) return finish({ ok: false, reason: 'quota-full' });
  return finish({ ok: true, retention: normalized.retention, evicted });
}

export function deleteStoredResponsesCheckpoint(
  directory: string,
  checkpointKey: string,
  lineageKey: string,
): void {
  try {
    if (!existsSync(directory)) return;
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    for (const retention of ['cache', 'locked'] as const) {
      rmSync(checkpointPath(directory, retention, checkpointKey, lineageKey), { force: true });
    }
    rmSync(join(directory, `v${LEGACY_STORE_VERSION}-${checkpointKey}-${lineageKey}.json`), {
      force: true,
    });
  } catch { /* ignore */ }
}
