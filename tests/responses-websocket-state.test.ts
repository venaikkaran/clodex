import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import {
  checkpointEntries,
  hydrateCompactionCheckpoint,
  loadCompactionCheckpointStore,
  persistCompactionCheckpoint,
  resetResponsesWebSocketConnectionsForTests,
} from '../src/oauth/responses-websocket/state.js';
import type { HydratedCompactionCheckpoint } from '../src/oauth/responses-websocket/types.js';
import { cleanupExpiredConnections } from '../src/oauth/responses-websocket/transport.js';

const stores: string[] = [];

function storeDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'clodex-checkpoint-state-'));
  stores.push(directory);
  return directory;
}

function checkpoint(
  directory: string,
  key: string,
  lastUsedAt: number,
): HydratedCompactionCheckpoint {
  return {
    connectionId: 0,
    lineageId: lastUsedAt,
    lineageKey: randomUUID(),
    key,
    requestInputHashes: [lastUsedAt.toString(16).padStart(16, '0')],
    requestInputKinds: ['user'],
    expectedAssistantHashes: [(lastUsedAt + 1).toString(16).padStart(16, '0')],
    expectedAssistantKinds: ['assistant'],
    compactedInput: [{ type: 'compaction', encrypted_content: `state-${lastUsedAt}` }],
    lastUsedAt,
    ttlMs: 60_000,
    checkpointStoreDir: directory,
    retention: 'cache',
  };
}

afterEach(() => {
  resetResponsesWebSocketConnectionsForTests();
  for (const directory of stores.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('Responses WebSocket checkpoint state', () => {
  it('bounds hot durable payloads while retaining all lineage metadata', () => {
    const directory = storeDirectory();
    const key = 'a'.repeat(64);
    for (let index = 1; index <= 10; index += 1) {
      expect(persistCompactionCheckpoint(checkpoint(directory, key, index), () => {}))
        .toMatchObject({ ok: true, retention: 'cache' });
    }

    const entries = checkpointEntries(key);
    expect(entries).toHaveLength(10);
    expect(entries.filter(entry => entry.compactedInput !== undefined)).toHaveLength(8);
    const cold = entries.find(entry => entry.compactedInput === undefined);
    expect(cold).toBeDefined();
    expect(hydrateCompactionCheckpoint(cold!, 11)?.compactedInput).toEqual([
      expect.objectContaining({ encrypted_content: expect.stringContaining('state-') }),
    ]);
    expect(checkpointEntries(key).find(entry => entry.lineageKey === cold!.lineageKey)?.compactedInput)
      .toBeDefined();
  });

  it('indexes all durable lineages without retaining payloads and hydrates only a requested partition', () => {
    const directory = storeDirectory();
    const requestedKey = 'b'.repeat(64);
    const otherKey = 'c'.repeat(64);
    persistCompactionCheckpoint(checkpoint(directory, requestedKey, 10), () => {});
    persistCompactionCheckpoint(checkpoint(directory, otherKey, 20), () => {});
    resetResponsesWebSocketConnectionsForTests();

    loadCompactionCheckpointStore(directory, 30);
    expect(checkpointEntries()).toHaveLength(2);
    expect(checkpointEntries().every(entry => entry.compactedInput === undefined)).toBe(true);
    expect(checkpointEntries().every(entry => entry.requestInputHashes.length === 0)).toBe(true);

    loadCompactionCheckpointStore(directory, 31, requestedKey);
    expect(checkpointEntries(requestedKey)[0]?.requestInputHashes).toEqual(['000000000000000a']);
    expect(checkpointEntries(requestedKey)[0]?.compactedInput).toBeUndefined();
    expect(checkpointEntries(otherKey)[0]?.requestInputHashes).toEqual([]);
    expect(hydrateCompactionCheckpoint(checkpointEntries(requestedKey)[0]!, 31)?.compactedInput)
      .toEqual([{ type: 'compaction', encrypted_content: 'state-10' }]);
    expect(checkpointEntries(requestedKey)[0]?.compactedInput).toBeDefined();
  });

  it('never expires or unloads a locked checkpoint', () => {
    const directory = storeDirectory();
    const key = 'd'.repeat(64);
    const markerId = randomUUID();
    const marker = `Context compacted natively by OpenAI and retained in Clodex checkpoint ${markerId}. Continue from the attached native context.`;
    const locked: HydratedCompactionCheckpoint = {
      ...checkpoint(directory, key, 1),
      retention: 'locked',
      markerId,
      claudeCompactionSummaryHash: 'e'.repeat(64),
      compactedInput: [
        { type: 'compaction', encrypted_content: 'locked-state' },
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: marker }],
        },
      ],
    };
    expect(persistCompactionCheckpoint(locked, () => {}))
      .toMatchObject({ ok: true, retention: 'locked' });
    cleanupExpiredConnections(1_000_000);
    expect(checkpointEntries(key)).toHaveLength(1);
    expect(checkpointEntries(key)[0]).toMatchObject({
      retention: 'locked',
      markerId,
      compactedInput: expect.any(Array),
    });
  });

  it('restores bounded shadow lineages without applying the cache TTL', () => {
    const directory = storeDirectory();
    const key = 'f'.repeat(64);
    const shadows = Array.from({ length: 18 }, (_, index) => ({
      ...checkpoint(directory, key, index + 1),
      retention: 'shadow' as const,
      nativeModelId: 'gpt-5.6-sol',
      nativeAccountHash: 'a'.repeat(64),
      nativeEndpointHash: 'b'.repeat(64),
      nativeEffort: 'high',
      nativeCompHash: 'family-56',
      sourceSessionHash: 'c'.repeat(64),
      sourceAgentHash: 'd'.repeat(64),
      sourceMessageHashes: [index.toString(16).padStart(16, '0')],
    }));
    for (const shadow of shadows) {
      expect(persistCompactionCheckpoint(shadow, () => {}))
        .toMatchObject({ ok: true, retention: 'shadow' });
      expect(shadow.ttlMs).toBe(Number.POSITIVE_INFINITY);
    }
    expect(checkpointEntries(key)).toHaveLength(16);

    resetResponsesWebSocketConnectionsForTests();
    loadCompactionCheckpointStore(directory, 1_000_000, key);
    const restored = checkpointEntries(key);
    expect(restored).toHaveLength(16);
    expect(restored.every(entry => (
      entry.retention === 'shadow'
      && entry.markerId === undefined
      && entry.ttlMs === Number.POSITIVE_INFINITY
      && entry.nativeModelId === 'gpt-5.6-sol'
      && entry.nativeAccountHash === 'a'.repeat(64)
      && entry.nativeEndpointHash === 'b'.repeat(64)
      && entry.sourceSessionHash === 'c'.repeat(64)
      && entry.sourceAgentHash === 'd'.repeat(64)
      && entry.sourceMessageHashes?.length === 1
    ))).toBe(true);
    expect(hydrateCompactionCheckpoint(restored[0]!, 1_000_001)?.compactedInput)
      .toEqual([expect.objectContaining({ encrypted_content: expect.stringContaining('state-') })]);

    cleanupExpiredConnections(Number.MAX_SAFE_INTEGER);
    expect(checkpointEntries(key)).toHaveLength(16);
  });

  it('serves restored shadow metadata without rereading its opaque payload', () => {
    const directory = storeDirectory();
    const key = '9'.repeat(64);
    const shadow = {
      ...checkpoint(directory, key, 10),
      retention: 'shadow' as const,
      nativeModelId: 'gpt-5.6-terra',
      nativeAccountHash: 'a'.repeat(64),
      nativeEndpointHash: 'b'.repeat(64),
      nativeEffort: 'high',
      nativeCompHash: 'family-56',
      sourceSessionHash: 'c'.repeat(64),
      sourceMessageHashes: ['d'.repeat(16)],
    };
    expect(persistCompactionCheckpoint(shadow, () => {})).toMatchObject({ ok: true });

    resetResponsesWebSocketConnectionsForTests();
    loadCompactionCheckpointStore(directory, 20, key);
    expect(checkpointEntries(key)[0]).toMatchObject({
      nativeModelId: 'gpt-5.6-terra',
      sourceMessageHashes: ['d'.repeat(16)],
    });

    const payload = readdirSync(directory).find(name => name.includes(key));
    expect(payload).toBeDefined();
    writeFileSync(join(directory, payload!), '{corrupt-after-first-read');
    loadCompactionCheckpointStore(directory, 21, key);
    expect(checkpointEntries(key)[0]).toMatchObject({
      nativeModelId: 'gpt-5.6-terra',
      sourceMessageHashes: ['d'.repeat(16)],
    });
  });
});
