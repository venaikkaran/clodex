import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'bun:test';
import {
  deleteStoredResponsesCheckpoint,
  listStoredResponsesCheckpointFiles,
  loadStoredResponsesCheckpoint,
  loadStoredResponsesCheckpoints,
  saveStoredResponsesCheckpoint,
  type StoredResponsesCheckpoint,
} from '../src/oauth/responses-checkpoint-store.js';

function checkpoint(
  checkpointKey: string,
  lineageKey = randomUUID(),
  lastUsedAt = Date.now(),
  retention: StoredResponsesCheckpoint['retention'] = 'cache',
): StoredResponsesCheckpoint {
  const markerId = retention === 'locked' ? randomUUID() : undefined;
  const markerText = markerId
    ? `Context compacted natively by OpenAI and retained in Clodex checkpoint ${markerId}. Continue from the attached native context.`
    : undefined;
  const value: StoredResponsesCheckpoint = {
    version: 4,
    retention,
    checkpointKey,
    lineageKey,
    requestInputHashes: ['1'.repeat(16)],
    requestInputKinds: ['user'],
    expectedAssistantHashes: ['2'.repeat(16)],
    expectedAssistantKinds: ['assistant'],
    compactedInput: [
      { type: 'compaction', encrypted_content: 'opaque-state' },
      ...(markerText ? [{ role: 'assistant', content: [{ type: 'output_text', text: markerText }] }] : []),
    ],
    lastInputTokens: 42,
    postCompactionInputTokens: 40,
    nextCompactionInputTokens: 16_040,
    lastUsedAt,
  };
  if (markerId) {
    value.markerId = markerId;
    value.claudeCompactionSummaryHash = '3'.repeat(64);
  }
  if (retention === 'shadow') {
    Object.assign(value, {
      nativeModelId: 'gpt-5.6-sol',
      nativeAccountHash: 'a'.repeat(64),
      nativeEndpointHash: 'b'.repeat(64),
      nativeEffort: 'high',
      nativeCompHash: 'family-56',
      sourceSessionHash: 'c'.repeat(64),
      sourceMessageHashes: ['e'.repeat(16)],
    });
  }
  return value;
}

function version3Checkpoint(value: StoredResponsesCheckpoint) {
  return {
    version: 3,
    checkpointKey: value.checkpointKey,
    lineageKey: value.lineageKey,
    requestInputHashes: value.requestInputHashes,
    requestInputKinds: value.requestInputKinds,
    expectedAssistantHashes: value.expectedAssistantHashes,
    expectedAssistantKinds: value.expectedAssistantKinds,
    compactedInput: value.compactedInput,
    lastInputTokens: value.lastInputTokens,
    postCompactionInputTokens: value.postCompactionInputTokens,
    nextCompactionInputTokens: value.nextCompactionInputTokens,
    claudeCompactionSummaryHash: value.claudeCompactionSummaryHash,
    promptFieldHashes: value.promptFieldHashes,
    lastUsedAt: value.lastUsedAt,
  };
}

function storeDirectory(label: string): string {
  mkdirSync(process.env.CLODEX_HOME!, { recursive: true });
  return mkdtempSync(join(process.env.CLODEX_HOME!, `${label}-`));
}

describe('Responses checkpoint store', () => {
  it('round-trips a checkpoint with owner-only permissions', () => {
    const directory = storeDirectory('checkpoint-roundtrip');
    const value = checkpoint('a'.repeat(64));
    expect(saveStoredResponsesCheckpoint(directory, value, 8, 32))
      .toEqual({ ok: true, retention: 'cache', evicted: 0 });

    const files = readdirSync(directory);
    expect(files).toHaveLength(1);
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    expect(statSync(join(directory, files[0]!)).mode & 0o777).toBe(0o600);
    expect(loadStoredResponsesCheckpoints(directory, value.lastUsedAt + 1, 10_000))
      .toEqual([value]);
  });

  it('round-trips compacted state larger than the former 8 MiB limit', () => {
    const directory = storeDirectory('checkpoint-large');
    const value = checkpoint('9'.repeat(64));
    value.compactedInput = [{
      type: 'compaction',
      encrypted_content: 'opaque-state',
    }, {
      type: 'function_call_output',
      call_id: 'large-tool-result',
      output: 'x'.repeat(9 * 1024 * 1024),
    }];

    expect(saveStoredResponsesCheckpoint(directory, value, 16, 256))
      .toEqual({ ok: true, retention: 'cache', evicted: 0 });
    const loaded = loadStoredResponsesCheckpoints(directory, value.lastUsedAt + 1, 10_000);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.compactedInput).toEqual(value.compactedInput);
  });

  it('drops expired, corrupt, and identity-invalid checkpoint files', () => {
    const directory = storeDirectory('checkpoint-validation');
    const expired = checkpoint('b'.repeat(64), randomUUID(), 0);
    saveStoredResponsesCheckpoint(directory, expired, 8, 32);
    const corruptName = `${'c'.repeat(64)}-${randomUUID()}.json`;
    const invalidName = `${'d'.repeat(64)}-${randomUUID()}.json`;
    writeFileSync(join(directory, corruptName), '{', { mode: 0o600 });
    writeFileSync(join(directory, invalidName), JSON.stringify({
      ...checkpoint('c'.repeat(64)),
      lineageKey: '../../outside',
    }), { mode: 0o600 });
    writeFileSync(join(directory, 'unrelated.json'), '{"keep":true}', { mode: 0o600 });

    expect(loadStoredResponsesCheckpoints(directory, 1_001, 1_000)).toEqual([]);
    expect(readdirSync(directory)).toEqual(['unrelated.json']);
  });

  it('rejects malformed checkpoint counters, timestamps, hashes, and items', () => {
    const directory = storeDirectory('checkpoint-strict-validation');
    const now = Date.now();
    const invalid = [
      { lastInputTokens: -1 },
      { postCompactionInputTokens: 1.5 },
      { nextCompactionInputTokens: 0 },
      { lastUsedAt: now + 60_000 },
      { requestInputHashes: ['not-a-hash'] },
      { expectedAssistantHashes: ['f'.repeat(17)] },
      { claudeCompactionSummaryHash: 'short' },
      { promptFieldHashes: { tools: 'not-a-hash' } },
      { compactedInput: ['plaintext'] },
      { compactedInput: [{ type: 'compaction', encrypted_content: '' }] },
    ];

    for (const [index, change] of invalid.entries()) {
      const value = { ...checkpoint(index.toString(16).padStart(64, '0'), randomUUID(), now), ...change };
      // SAFETY: Runtime validation is the behavior under test.
      expect(saveStoredResponsesCheckpoint(directory, value as StoredResponsesCheckpoint, 8, 32))
        .toEqual({ ok: false, reason: 'invalid' });
    }
    expect(readdirSync(directory)).toEqual([]);

    const future = checkpoint('f'.repeat(64), randomUUID(), now + 60_000);
    const name = `v4-c-${future.checkpointKey}-${future.lineageKey}.json`;
    writeFileSync(join(directory, name), JSON.stringify(future), { mode: 0o600 });
    expect(loadStoredResponsesCheckpoints(directory, now, 10_000)).toEqual([]);
    expect(readdirSync(directory)).toEqual([]);
  });

  it('purges legacy version 2 checkpoints instead of adopting unscoped state', () => {
    const directory = storeDirectory('checkpoint-v2-upgrade');
    const value = checkpoint('8'.repeat(64));
    const name = `${value.checkpointKey}-${value.lineageKey}.json`;
    writeFileSync(join(directory, name), JSON.stringify({ ...value, version: 2 }), { mode: 0o600 });

    expect(loadStoredResponsesCheckpoints(directory, value.lastUsedAt + 1, 10_000)).toEqual([]);
    expect(readdirSync(directory)).toEqual([]);
  });

  it('migrates version 3 cache and marker-backed checkpoints without losing locks', () => {
    const directory = storeDirectory('checkpoint-v3-migration');
    const cache = checkpoint('4'.repeat(64), randomUUID(), 10);
    const locked = checkpoint('5'.repeat(64), randomUUID(), 0, 'locked');
    writeFileSync(
      join(directory, `v3-${cache.checkpointKey}-${cache.lineageKey}.json`),
      JSON.stringify(version3Checkpoint(cache)),
      { mode: 0o600 },
    );
    writeFileSync(
      join(directory, `v3-${locked.checkpointKey}-${locked.lineageKey}.json`),
      JSON.stringify(version3Checkpoint(locked)),
      { mode: 0o600 },
    );

    const loaded = loadStoredResponsesCheckpoints(directory, 11, 2);
    expect(loaded).toHaveLength(2);
    expect(loaded.find(value => value.checkpointKey === cache.checkpointKey)?.retention)
      .toBe('cache');
    expect(loaded.find(value => value.checkpointKey === locked.checkpointKey)).toMatchObject({
      retention: 'locked',
      markerId: locked.markerId,
    });
    expect(readdirSync(directory).toSorted()).toEqual([
      `v4-c-${cache.checkpointKey}-${cache.lineageKey}.json`,
      `v4-l-${locked.checkpointKey}-${locked.lineageKey}.json`,
    ]);
  });

  it('keeps locked checkpoints past cache TTL and deletes every retention kind explicitly', () => {
    const directory = storeDirectory('checkpoint-locked-ttl');
    const value = checkpoint('2'.repeat(64), randomUUID(), 10, 'locked');
    expect(saveStoredResponsesCheckpoint(directory, value, 8, 32))
      .toEqual({ ok: true, retention: 'locked', evicted: 0 });

    expect(loadStoredResponsesCheckpoints(directory, 10_000, 1)).toEqual([value]);
    expect(listStoredResponsesCheckpointFiles(directory, 10_000, 1)[0]?.retention)
      .toBe('locked');
    deleteStoredResponsesCheckpoint(directory, value.checkpointKey, value.lineageKey);
    expect(readdirSync(directory)).toEqual([]);
  });

  it('keeps marker-free shadow checkpoints past cache TTL by lineage', () => {
    const directory = storeDirectory('checkpoint-shadow-ttl');
    const key = '1'.repeat(64);
    const first = checkpoint(key, randomUUID(), 10, 'shadow');
    Object.assign(first, {
      nativeModelId: 'gpt-5.6-sol',
      nativeAccountHash: 'a'.repeat(64),
      nativeEndpointHash: 'b'.repeat(64),
      nativeEffort: 'xhigh',
      nativeCompHash: 'family-56',
      sourceSessionHash: 'c'.repeat(64),
      sourceAgentHash: 'd'.repeat(64),
      sourceMessageHashes: ['e'.repeat(16), 'f'.repeat(16)],
    });
    const sibling = checkpoint(key, randomUUID(), 20, 'shadow');
    expect(saveStoredResponsesCheckpoint(directory, first, 16, 256))
      .toEqual({ ok: true, retention: 'shadow', evicted: 0 });
    expect(saveStoredResponsesCheckpoint(directory, sibling, 16, 256))
      .toEqual({ ok: true, retention: 'shadow', evicted: 0 });

    expect(listStoredResponsesCheckpointFiles(directory, 10_000, 1))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ lineageKey: first.lineageKey, retention: 'shadow' }),
        expect.objectContaining({ lineageKey: sibling.lineageKey, retention: 'shadow' }),
      ]));
    expect(loadStoredResponsesCheckpoints(directory, 10_000, 1))
      .toEqual(expect.arrayContaining([first, sibling]));
    expect(loadStoredResponsesCheckpoint(directory, key, first.lineageKey))
      .toEqual(first);
    expect(readdirSync(directory).every(name => name.startsWith('v4-s-'))).toBe(true);

    deleteStoredResponsesCheckpoint(directory, key, first.lineageKey);
    expect(loadStoredResponsesCheckpoint(directory, key, first.lineageKey)).toBeUndefined();
    expect(loadStoredResponsesCheckpoint(directory, key, sibling.lineageKey)).toEqual(sibling);
  });

  it('rejects incomplete, unhashed, or non-shadow producer metadata', () => {
    const directory = storeDirectory('checkpoint-shadow-metadata');
    const metadata = {
      nativeModelId: 'gpt-5.6-sol',
      nativeAccountHash: 'a'.repeat(64),
      nativeEndpointHash: 'b'.repeat(64),
      nativeEffort: 'high',
      nativeCompHash: 'family-56',
      sourceSessionHash: 'c'.repeat(64),
      sourceAgentHash: 'd'.repeat(64),
      sourceMessageHashes: ['e'.repeat(16)],
    };
    const invalid = [
      { ...checkpoint('a'.repeat(64), randomUUID(), 10), ...metadata },
      { ...checkpoint('b'.repeat(64), randomUUID(), 10, 'locked'), ...metadata },
      { ...checkpoint('c'.repeat(64), randomUUID(), 10, 'shadow'), nativeAccountHash: undefined },
      { ...checkpoint('d'.repeat(64), randomUUID(), 10, 'shadow'), ...metadata, nativeAccountHash: 'raw-account' },
      { ...checkpoint('e'.repeat(64), randomUUID(), 10, 'shadow'), ...metadata, nativeEndpointHash: 'https://chatgpt.com' },
      { ...checkpoint('f'.repeat(64), randomUUID(), 10, 'shadow'), ...metadata, sourceSessionHash: 'short' },
      { ...checkpoint('0'.repeat(64), randomUUID(), 10, 'shadow'), ...metadata, sourceMessageHashes: [] },
      { ...checkpoint('1'.repeat(64), randomUUID(), 10, 'shadow'), ...metadata, sourceMessageHashes: ['short'] },
    ];

    for (const value of invalid) {
      expect(saveStoredResponsesCheckpoint(directory, value, 16, 256))
        .toEqual({ ok: false, reason: 'invalid' });
    }
    expect(readdirSync(directory)).toEqual([]);
  });

  it('promotes cache to shadow to lock without leaving weaker duplicates', () => {
    const directory = storeDirectory('checkpoint-shadow-promotion');
    const key = '2'.repeat(64);
    const lineage = randomUUID();
    const cache = checkpoint(key, lineage, 10);
    const shadow = checkpoint(key, lineage, 20, 'shadow');
    const locked = checkpoint(key, lineage, 30, 'locked');

    expect(saveStoredResponsesCheckpoint(directory, cache, 16, 256).ok).toBe(true);
    expect(saveStoredResponsesCheckpoint(directory, shadow, 16, 256).ok).toBe(true);
    expect(readdirSync(directory)).toEqual([`v4-s-${key}-${lineage}.json`]);
    expect(saveStoredResponsesCheckpoint(directory, cache, 16, 256))
      .toEqual({ ok: false, reason: 'retention-conflict' });

    expect(saveStoredResponsesCheckpoint(directory, locked, 16, 256).ok).toBe(true);
    expect(readdirSync(directory)).toEqual([`v4-l-${key}-${lineage}.json`]);
    expect(saveStoredResponsesCheckpoint(directory, shadow, 16, 256))
      .toEqual({ ok: false, reason: 'locked-conflict' });
    expect(loadStoredResponsesCheckpoint(directory, key, lineage)).toEqual(locked);
  });

  it('enforces the locked marker invariant', () => {
    const directory = storeDirectory('checkpoint-marker-invariant');
    const cache = checkpoint('3'.repeat(64));
    const locked = checkpoint('4'.repeat(64), randomUUID(), Date.now(), 'locked');
    const invalid = [
      { ...cache, markerId: randomUUID() },
      { ...checkpoint('5'.repeat(64), randomUUID(), Date.now(), 'shadow'), markerId: randomUUID() },
      { ...locked, markerId: randomUUID() },
      { ...locked, claudeCompactionSummaryHash: undefined },
    ];
    for (const value of invalid) {
      expect(saveStoredResponsesCheckpoint(directory, value, 8, 32))
        .toEqual({ ok: false, reason: 'invalid' });
    }
    expect(readdirSync(directory)).toEqual([]);
  });

  it('caps cache and locked checkpoints separately', () => {
    const directory = storeDirectory('checkpoint-locked-quota');
    const key = 'a'.repeat(64);
    const firstLock = checkpoint(key, randomUUID(), 1, 'locked');
    expect(saveStoredResponsesCheckpoint(directory, firstLock, 2, 2).ok).toBe(true);
    expect(saveStoredResponsesCheckpoint(directory, checkpoint(key, randomUUID(), 2), 2, 2).ok)
      .toBe(true);
    expect(saveStoredResponsesCheckpoint(directory, checkpoint(key, randomUUID(), 3), 2, 2))
      .toEqual({ ok: true, retention: 'cache', evicted: 0 });

    const secondLock = checkpoint(key, randomUUID(), 4, 'locked');
    expect(saveStoredResponsesCheckpoint(directory, secondLock, 2, 2))
      .toEqual({ ok: true, retention: 'locked', evicted: 0 });
    const refused = checkpoint(key, randomUUID(), 5, 'locked');
    expect(saveStoredResponsesCheckpoint(directory, refused, 2, 2))
      .toEqual({ ok: false, reason: 'quota-full' });
    expect(loadStoredResponsesCheckpoint(directory, firstLock.checkpointKey, firstLock.lineageKey))
      .toMatchObject({ markerId: firstLock.markerId });
    expect(loadStoredResponsesCheckpoint(directory, refused.checkpointKey, refused.lineageKey))
      .toBeUndefined();
    expect(listStoredResponsesCheckpointFiles(directory, 6, 1)).toHaveLength(4);
  });

  it('retains every transcript-addressable locked lineage across restart', () => {
    const directory = storeDirectory('checkpoint-locked-lineage');
    const key = '7'.repeat(64);
    const sibling = checkpoint(key, randomUUID(), 1, 'locked');
    const linear = Array.from({ length: 18 }, (_, index) => (
      checkpoint(key, randomUUID(), index + 2, 'locked')
    ));
    expect(saveStoredResponsesCheckpoint(directory, sibling, 16, 256).ok).toBe(true);

    for (const value of linear) {
      expect(saveStoredResponsesCheckpoint(directory, value, 16, 256))
        .toEqual({ ok: true, retention: 'locked', evicted: 0 });
    }

    const restarted = loadStoredResponsesCheckpoints(directory, 21, 1);
    expect(restarted).toHaveLength(19);
    expect(restarted.map(value => value.lineageKey).toSorted()).toEqual([
      sibling.lineageKey,
      ...linear.map(value => value.lineageKey),
    ].toSorted());
  });

  it('refuses the 257th lock without deleting any addressable checkpoint', () => {
    const directory = storeDirectory('checkpoint-locked-capacity');
    const key = '8'.repeat(64);
    const retained = Array.from({ length: 256 }, (_, index) => (
      checkpoint(key, randomUUID(), index + 1, 'locked')
    ));
    for (const value of retained) {
      expect(saveStoredResponsesCheckpoint(directory, value, 16, 256).ok).toBe(true);
    }
    const refused = checkpoint(key, randomUUID(), 257, 'locked');

    expect(saveStoredResponsesCheckpoint(directory, refused, 16, 256))
      .toEqual({ ok: false, reason: 'quota-full' });
    expect(listStoredResponsesCheckpointFiles(directory, 258, 1)).toHaveLength(256);
    expect(loadStoredResponsesCheckpoint(directory, key, retained[0]!.lineageKey))
      .toMatchObject({ markerId: retained[0]!.markerId });
    expect(loadStoredResponsesCheckpoint(directory, key, retained[128]!.lineageKey))
      .toMatchObject({ markerId: retained[128]!.markerId });
    expect(loadStoredResponsesCheckpoint(directory, key, retained[255]!.lineageKey))
      .toMatchObject({ markerId: retained[255]!.markerId });
    expect(loadStoredResponsesCheckpoint(directory, key, refused.lineageKey)).toBeUndefined();
  });

  it('rejects checkpoints whose embedded identity differs from the filename', () => {
    const directory = storeDirectory('checkpoint-renamed');
    const value = checkpoint('6'.repeat(64));
    const copiedKey = '7'.repeat(64);
    const copiedLineage = randomUUID();
    const name = `v4-c-${copiedKey}-${copiedLineage}.json`;
    writeFileSync(join(directory, name), JSON.stringify(value), { mode: 0o600 });

    expect(loadStoredResponsesCheckpoint(directory, copiedKey, copiedLineage)).toBeUndefined();
    expect(readdirSync(directory)).toEqual([]);

    writeFileSync(join(directory, name), JSON.stringify(value), { mode: 0o600 });
    expect(loadStoredResponsesCheckpoints(directory, value.lastUsedAt + 1, 10_000)).toEqual([]);
    expect(readdirSync(directory)).toEqual([]);
  });

  it('rejects symlinked stores without modifying their targets', () => {
    const target = storeDirectory('checkpoint-symlink-target');
    const value = checkpoint('c'.repeat(64));
    saveStoredResponsesCheckpoint(target, value, 8, 32);
    writeFileSync(join(target, 'unrelated.json'), '{"keep":true}', { mode: 0o600 });
    const link = join(process.env.CLODEX_HOME!, 'checkpoint-store-link');
    rmSync(link, { recursive: true, force: true });
    symlinkSync(target, link, 'dir');

    expect(() => loadStoredResponsesCheckpoints(link, value.lastUsedAt + 1, 10_000))
      .toThrow('must be a real directory');
    expect(() => saveStoredResponsesCheckpoint(link, value, 8, 32))
      .toThrow('must be a real directory');
    deleteStoredResponsesCheckpoint(link, value.checkpointKey, value.lineageKey);
    expect(readdirSync(target)).toContain('unrelated.json');
    expect(loadStoredResponsesCheckpoints(target, value.lastUsedAt + 1, 10_000))
      .toEqual([value]);
  });

  it('bounds durable entries per partition and globally', () => {
    const directory = storeDirectory('checkpoint-caps');
    for (let index = 0; index < 6; index += 1) {
      saveStoredResponsesCheckpoint(
        directory,
        checkpoint('d'.repeat(64), randomUUID(), index),
        3,
        5,
      );
    }
    expect(readdirSync(directory)).toHaveLength(3);

    for (const key of ['e', 'f', '0', '1']) {
      saveStoredResponsesCheckpoint(
        directory,
        checkpoint(key.repeat(64)),
        3,
        5,
      );
    }
    expect(readdirSync(directory)).toHaveLength(5);
    for (const name of readdirSync(directory)) {
      expect(readFileSync(join(directory, name), 'utf8')).toContain('"version":4');
    }
  });

  it('bounds shadow branches independently from expiring caches', () => {
    const directory = storeDirectory('checkpoint-shadow-caps');
    const key = '6'.repeat(64);
    for (let index = 0; index < 4; index += 1) {
      saveStoredResponsesCheckpoint(
        directory,
        checkpoint(key, randomUUID(), index + 1, 'shadow'),
        2,
        3,
      );
      saveStoredResponsesCheckpoint(
        directory,
        checkpoint(key, randomUUID(), index + 1, 'cache'),
        2,
        3,
      );
    }

    const files = listStoredResponsesCheckpointFiles(directory, 5, 10_000);
    expect(files.filter(file => file.retention === 'shadow')).toHaveLength(2);
    expect(files.filter(file => file.retention === 'cache')).toHaveLength(2);
  });
});
