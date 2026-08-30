import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  beginDualCompaction,
  cancelDualCompaction,
  dualCompactionPairAsCheckpoint,
  dualCompactionCursorDigest,
  dualCompactionCursorFromAnthropicRequest,
  dualCompactionStateForSession,
  loadStoredDualCompactionPairs,
  readableSummaryFromAnthropicResponse,
  runDualCompaction,
  type DualCompactionNativeHalf,
} from '../src/oauth/dual-compaction.js';
import {
  conversationItemHash,
  conversationItemKind,
} from '../src/oauth/responses-websocket/continuation.js';
import {
  checkpointEntries,
  hydrateCompactionCheckpoint,
  loadCompactionCheckpointStore,
  resetResponsesWebSocketConnectionsForTests,
} from '../src/oauth/responses-websocket/state.js';
import { planResponsesSessionHead } from '../src/oauth/responses-websocket/session-planner.js';

const directories: string[] = [];

afterEach(() => {
  resetResponsesWebSocketConnectionsForTests();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function temporaryDirectory(): string {
  const value = mkdtempSync(join(tmpdir(), 'clodex-dual-compaction-'));
  directories.push(value);
  return value;
}

function nativeHalf(checkpointKey: string, opaque: string): DualCompactionNativeHalf {
  const request = { role: 'user', content: [{ type: 'input_text', text: 'compact me' }] };
  const assistant = {
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text: 'temporary Sol summary' }],
  };
  return {
    accountId: 'acct-one',
    endpoint: 'wss://chatgpt.com/backend-api/codex/responses',
    modelId: 'gpt-5.6-sol',
    effort: 'high',
    compHash: 'live-hash',
    checkpoint: {
      connectionId: 1,
      lineageId: 1,
      lineageKey: '11111111-1111-4111-8111-111111111111',
      key: checkpointKey,
      requestInput: [request],
      expectedAssistant: [assistant],
      requestInputHashes: [conversationItemHash(request)],
      requestInputKinds: [conversationItemKind(request)],
      expectedAssistantHashes: [conversationItemHash(assistant)],
      expectedAssistantKinds: [conversationItemKind(assistant)],
      compactedInput: [
        { type: 'compaction', encrypted_content: opaque },
        { role: 'user', content: [{ type: 'input_text', text: 'write the summary' }] },
        assistant,
      ],
      lastUsedAt: 10,
      ttlMs: 1_000,
      retention: 'cache',
    },
  };
}

const summaryOne = '<summary>The original task, completed work, current files, important decisions, '
  + 'test evidence, unresolved risk, and exact next action are all preserved here.</summary>';
const summaryTwo = '<summary>The second checkpoint preserves the first checkpoint, the new visible tail, '
  + 'new decisions, completed verification, remaining work, and the exact next action.</summary>';
const summaryThree = '<summary>The third checkpoint preserves its exact parent branch, the newest visible '
  + 'tail, completed verification, remaining work, and the exact next action.</summary>';

describe('dual compaction store', () => {
  it('extracts real JSON and SSE summaries and excludes the compact instruction cursor', () => {
    const request = {
      model: 'fable',
      system: 'system',
      tools: [],
      messages: [
        { role: 'user' as const, content: 'old fact' },
        { role: 'user' as const, content: 'compact instruction' },
      ],
    };
    expect(JSON.stringify(dualCompactionCursorFromAnthropicRequest(request))).toContain('old fact');
    expect(JSON.stringify(dualCompactionCursorFromAnthropicRequest(request)))
      .not.toContain('compact instruction');
    expect(readableSummaryFromAnthropicResponse(JSON.stringify({
      type: 'message',
      content: [{ type: 'text', text: summaryOne }],
    }))).toBe(summaryOne);
    const split = Math.floor(summaryTwo.length / 2);
    const sse = `event: message_start\ndata: ${JSON.stringify({
      type: 'message_start',
      message: { type: 'message', content: [] },
    })}\n\n${[summaryTwo.slice(0, split), summaryTwo.slice(split)]
      .map(text => `event: content_block_delta\ndata: ${JSON.stringify({
        type: 'content_block_delta',
        delta: { type: 'text_delta', text },
      })}\n\n`)
      .join('')}event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`;
    expect(readableSummaryFromAnthropicResponse(sse)).toBe(summaryTwo);

    const failedSse = sse.replace(/event: message_stop[\s\S]*$/, '')
      + `event: error\ndata: ${JSON.stringify({
        type: 'error',
        error: { type: 'overloaded_error', message: 'stream failed' },
      })}\n\n`;
    expect(() => readableSummaryFromAnthropicResponse(failedSse)).toThrow('stream failed');
  });

  it('atomically stores linked readable and native checkpoints with private permissions', async () => {
    const store = temporaryDirectory();
    const checkpointKey = 'a'.repeat(64);
    const cursorOne = [{ role: 'user', content: [{ type: 'input_text', text: 'first' }] }];
    const first = await runDualCompaction({
      directory: store,
      checkpointKey,
      sessionId: 'session-one',
      cursorInput: cursorOne,
      createReadable: async () => ({ summary: summaryOne, value: 'readable-one' }),
      createNative: async () => nativeHalf(checkpointKey, 'opaque-one'),
      now: () => 100,
    });

    expect(first.readable).toBe('readable-one');
    expect(first.pair).toMatchObject({
      version: 5,
      sequence: 1,
      cursorDigest: dualCompactionCursorDigest(cursorOne),
      readableSummary: summaryOne,
      nativeEndpointHash: expect.any(String),
      nativeModelId: 'gpt-5.6-sol',
      nativeEffort: 'high',
      nativeCompHash: 'live-hash',
    });
    expect(JSON.stringify(first.pair.compactedInput)).toContain('opaque-one');
    expect(JSON.stringify(first.pair.compactedInput)).toContain(summaryOne);
    expect(JSON.stringify(first.pair.compactedInput)).not.toContain('temporary Sol summary');

    const cursorTwo = [
      { role: 'user', content: [{ type: 'input_text', text: summaryOne }] },
      { role: 'user', content: [{ type: 'input_text', text: 'tail' }] },
    ];
    const second = await runDualCompaction({
      directory: store,
      checkpointKey,
      sessionId: 'session-one',
      cursorInput: cursorTwo,
      createReadable: async () => ({ summary: summaryTwo, value: 'readable-two' }),
      createNative: async () => nativeHalf(checkpointKey, 'opaque-two'),
      now: () => 200,
    });
    expect(second.pair).toMatchObject({
      sequence: 2,
      parentPairId: first.pair.pairId,
      cursorDigest: dualCompactionCursorDigest(cursorTwo),
    });

    const loaded = loadStoredDualCompactionPairs(store, checkpointKey, 201);
    expect(loaded.map(pair => pair.sequence)).toEqual([2, 1]);
    expect(dualCompactionPairAsCheckpoint(loaded[0]!, store)).toMatchObject({
      lineageKey: second.pair.pairId,
      claudeCompactionSummaryHash: second.pair.readableSummaryHash,
      compactedInput: second.pair.compactedInput,
    });
    loadCompactionCheckpointStore(store, 201, checkpointKey);
    expect(checkpointEntries(checkpointKey)[0]).toMatchObject({
      lineageKey: second.pair.pairId,
      compactedInput: second.pair.compactedInput,
      retention: 'cache',
    });
    expect(readdirSync(store).every(name => !name.startsWith('v5-j-'))).toBe(true);
    for (const name of readdirSync(store)) {
      expect(statSync(join(store, name)).mode & 0o777).toBe(0o600);
    }
  });

  it('keeps previous compatible pairs for rewind when a new pair fails', async () => {
    const store = temporaryDirectory();
    const checkpointKey = 'b'.repeat(64);
    const cursor = [{ role: 'user', content: [{ type: 'input_text', text: 'first' }] }];
    await runDualCompaction({
      directory: store,
      checkpointKey,
      sessionId: 'session-two',
      cursorInput: cursor,
      createReadable: async () => ({ summary: summaryOne, value: undefined }),
      createNative: async () => nativeHalf(checkpointKey, 'opaque-one'),
      now: () => 100,
    });

    await expect(runDualCompaction({
      directory: store,
      checkpointKey,
      sessionId: 'session-two',
      cursorInput: [...cursor, { role: 'user', content: [] }],
      createReadable: async () => { throw new Error('readable failed'); },
      createNative: async () => nativeHalf(checkpointKey, 'orphan-native'),
      now: () => 200,
    })).rejects.toThrow('readable failed');
    await expect(runDualCompaction({
      directory: store,
      checkpointKey,
      sessionId: 'session-two',
      cursorInput: [...cursor, { role: 'user', content: [] }],
      createReadable: async () => ({ summary: summaryTwo, value: undefined }),
      createNative: async () => { throw new Error('native failed'); },
      now: () => 300,
    })).rejects.toThrow('native failed');

    expect(loadStoredDualCompactionPairs(store, checkpointKey, 301).map(pair => pair.sequence))
      .toEqual([1]);
    expect(readdirSync(store).every(name => !name.startsWith('v5-j-'))).toBe(true);
  });

  it('links only the exact summary ancestor in the same session and agent', async () => {
    const store = temporaryDirectory();
    const checkpointKey = '8'.repeat(64);
    const first = await runDualCompaction({
      directory: store,
      checkpointKey,
      sessionId: 'session-branch',
      agentId: 'agent-one',
      cursorInput: [{ role: 'user', content: 'root' }],
      createReadable: async () => ({ summary: summaryOne, value: undefined }),
      createNative: async () => nativeHalf(checkpointKey, 'opaque-root'),
      now: () => 100,
    });
    const unrelated = await runDualCompaction({
      directory: store,
      checkpointKey,
      sessionId: 'session-other',
      agentId: 'agent-one',
      cursorInput: [{ role: 'user', content: summaryOne }],
      createReadable: async () => ({ summary: summaryTwo, value: undefined }),
      createNative: async () => nativeHalf(checkpointKey, 'opaque-unrelated'),
      now: () => 200,
    });
    const otherAgent = await runDualCompaction({
      directory: store,
      checkpointKey,
      sessionId: 'session-branch',
      agentId: 'agent-two',
      cursorInput: [{ role: 'user', content: summaryOne }],
      createReadable: async () => ({ summary: summaryTwo, value: undefined }),
      createNative: async () => nativeHalf(checkpointKey, 'opaque-other-agent'),
      now: () => 250,
    });
    const branchOne = await runDualCompaction({
      directory: store,
      checkpointKey,
      sessionId: 'session-branch',
      agentId: 'agent-one',
      cursorInput: [{
        role: 'user',
        content: [{
          type: 'text',
          text: `This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\n${summaryOne}\n\nContinue the conversation from where it left off without asking the user any further questions. Resume directly — do not acknowledge the summary, do not recap what was happening, do not preface with "I'll continue" or similar. Pick up the last task as if the break never happened.`,
        }],
      }],
      createReadable: async () => ({ summary: summaryTwo, value: undefined }),
      createNative: async () => nativeHalf(checkpointKey, 'opaque-branch-one'),
      now: () => 300,
    });
    const branchTwo = await runDualCompaction({
      directory: store,
      checkpointKey,
      sessionId: 'session-branch',
      agentId: 'agent-one',
      cursorInput: [{ role: 'user', content: summaryOne }, { role: 'user', content: 'sibling' }],
      createReadable: async () => ({ summary: summaryThree, value: undefined }),
      createNative: async () => nativeHalf(checkpointKey, 'opaque-branch-two'),
      now: () => 400,
    });

    expect(unrelated.pair).toMatchObject({ sequence: 2, parentPairId: undefined });
    expect(otherAgent.pair).toMatchObject({ sequence: 3, parentPairId: undefined });
    expect(branchOne.pair).toMatchObject({ sequence: 4, parentPairId: first.pair.pairId });
    expect(branchTwo.pair).toMatchObject({ sequence: 5, parentPairId: first.pair.pairId });
  });

  it('evicts within one session and agent without deleting another conversation', async () => {
    const store = temporaryDirectory();
    const checkpointKey = '7'.repeat(64);
    const protectedPair = await runDualCompaction({
      directory: store,
      checkpointKey,
      sessionId: 'session-protected',
      cursorInput: [{ role: 'user', content: 'protected' }],
      createReadable: async () => ({ summary: summaryOne, value: undefined }),
      createNative: async () => nativeHalf(checkpointKey, 'opaque-protected'),
      now: () => 100,
    });
    for (let index = 0; index <= 16; index += 1) {
      await runDualCompaction({
        directory: store,
        checkpointKey,
        sessionId: 'session-busy',
        cursorInput: [{ role: 'user', content: `busy-${index}` }],
        createReadable: async () => ({
          summary: `<summary>Busy checkpoint ${index} preserves its visible work, decisions, tests, risks, and next action.</summary>`,
          value: undefined,
        }),
        createNative: async () => nativeHalf(checkpointKey, `opaque-busy-${index}`),
        now: () => 200 + index,
      });
    }

    const loaded = loadStoredDualCompactionPairs(store, checkpointKey, 300);
    expect(loaded.filter(pair => pair.sessionHash === protectedPair.pair.sessionHash))
      .toEqual([protectedPair.pair]);
    expect(loaded).toHaveLength(17);
  });

  it('rejects a mismatched native tail instead of silently truncating it', async () => {
    const store = temporaryDirectory();
    const checkpointKey = '9'.repeat(64);
    const native = nativeHalf(checkpointKey, 'opaque-mismatch');
    native.checkpoint.compactedInput[native.checkpoint.compactedInput.length - 1] = {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'different native tail' }],
    };

    await expect(runDualCompaction({
      directory: store,
      checkpointKey,
      sessionId: 'session-mismatched-tail',
      cursorInput: [{ role: 'user', content: [{ type: 'input_text', text: 'first' }] }],
      createReadable: async () => ({ summary: summaryOne, value: undefined }),
      createNative: async () => native,
      now: () => 100,
    })).rejects.toThrow('Native compaction assistant tail does not match its checkpoint');
    expect(loadStoredDualCompactionPairs(store, checkpointKey, 101)).toEqual([]);
    expect(readdirSync(store).every(name => !name.startsWith('v5-j-'))).toBe(true);
  });

  it('restores an older matching pair after restart and ignores incomplete pairs', async () => {
    const store = temporaryDirectory();
    const checkpointKey = 'f'.repeat(64);
    const request = { role: 'user', content: [{ type: 'input_text', text: 'compact me' }] };
    const first = await runDualCompaction({
      directory: store,
      checkpointKey,
      sessionId: 'session-rewind',
      cursorInput: [request],
      createReadable: async () => ({ summary: summaryOne, value: undefined }),
      createNative: async () => nativeHalf(checkpointKey, 'opaque-old'),
      now: () => 100,
    });
    await runDualCompaction({
      directory: store,
      checkpointKey,
      sessionId: 'session-rewind',
      cursorInput: [request, { role: 'user', content: [{ type: 'input_text', text: 'new branch' }] }],
      createReadable: async () => ({ summary: summaryTwo, value: undefined }),
      createNative: async () => nativeHalf(checkpointKey, 'opaque-new'),
      now: () => 200,
    });
    writeFileSync(
      join(store, `v5-p-${checkpointKey}-3-22222222-2222-4222-8222-222222222222.json`),
      '{incomplete',
    );

    resetResponsesWebSocketConnectionsForTests();
    loadCompactionCheckpointStore(store, 201, checkpointKey);
    const restored = checkpointEntries(checkpointKey);
    expect(restored).toHaveLength(2);

    const next = { role: 'user', content: [{ type: 'input_text', text: 'continue old branch' }] };
    const plan = planResponsesSessionHead({
      payload: { input: [request, first.pair.compactedInput.at(-1)!, next] },
      candidates: [],
      checkpoints: restored,
      now: 202,
      forceCompaction: false,
      hydrateCheckpoint: hydrateCompactionCheckpoint,
    });
    expect(plan.selectedCheckpoint?.lineageKey).toBe(first.pair.pairId);
    expect(plan.checkpointMatch).toEqual({ delta: [next], mode: 'exact' });
    expect(readdirSync(store).some(name => name.includes('-3-'))).toBe(false);
  });

  it('reports a private pending journal until the pair is published', async () => {
    const store = temporaryDirectory();
    const checkpointKey = 'c'.repeat(64);
    const cursor = [{ role: 'user', content: [{ type: 'input_text', text: 'pending' }] }];
    let releaseReadable!: () => void;
    const readableGate = new Promise<void>(resolve => { releaseReadable = resolve; });
    let readableStarted!: () => void;
    const started = new Promise<void>(resolve => { readableStarted = resolve; });
    const running = runDualCompaction({
      directory: store,
      checkpointKey,
      sessionId: 'session-pending',
      cursorInput: cursor,
      createReadable: async () => {
        readableStarted();
        await readableGate;
        return { summary: summaryOne, value: undefined };
      },
      createNative: async () => nativeHalf(checkpointKey, 'opaque-pending'),
      now: () => 100,
    });
    await started;

    const pendingFiles = readdirSync(store).filter(name => name.startsWith('v5-j-'));
    expect(pendingFiles).toHaveLength(1);
    expect(statSync(join(store, pendingFiles[0]!)).mode & 0o777).toBe(0o600);
    expect(dualCompactionStateForSession(store, 'session-pending', undefined, 100))
      .toEqual({ pending: true, latest: undefined });

    releaseReadable();
    const result = await running;
    expect(dualCompactionStateForSession(store, 'session-pending', undefined, 101))
      .toEqual({ pending: false, latest: result.pair });
  });

  it('reserves the exact session cursor before either provider starts', async () => {
    const store = temporaryDirectory();
    const checkpointKey = 'e'.repeat(64);
    const cursor = [{ role: 'user', content: [{ type: 'input_text', text: 'reserved' }] }];
    const reservation = beginDualCompaction({
      directory: store,
      sessionId: 'session-reserved',
      cursorInput: cursor,
      now: () => 100,
    });

    expect(dualCompactionStateForSession(store, 'session-reserved', undefined, 100))
      .toEqual({ pending: true, latest: undefined });
    expect(readdirSync(store).filter(name => name.startsWith('v5-j-'))).toHaveLength(1);

    const result = await runDualCompaction({
      directory: store,
      checkpointKey,
      sessionId: 'session-reserved',
      cursorInput: cursor,
      reservation,
      createReadable: async () => ({ summary: summaryOne, value: undefined }),
      createNative: async () => nativeHalf(checkpointKey, 'opaque-reserved'),
      now: () => 100,
    });

    expect(dualCompactionStateForSession(store, 'session-reserved', undefined, 101))
      .toEqual({ pending: false, latest: result.pair });
  });

  it('cancels a pre-provider reservation without publishing a partial pair', () => {
    const store = temporaryDirectory();
    const cursor = [{ role: 'user', content: [{ type: 'input_text', text: 'cancelled' }] }];
    const reservation = beginDualCompaction({
      directory: store,
      sessionId: 'session-cancelled',
      cursorInput: cursor,
    });

    cancelDualCompaction(reservation);

    expect(dualCompactionStateForSession(store, 'session-cancelled'))
      .toEqual({ pending: false, latest: undefined });
    expect(readdirSync(store)).toEqual([]);
  });

  it('discards an unfinished journal left by a stopped process', () => {
    const store = temporaryDirectory();
    const checkpointKey = 'd'.repeat(64);
    const journal = join(
      store,
      `v5-j-${checkpointKey}-11111111-1111-4111-8111-111111111111.json`,
    );
    writeFileSync(journal, '{}', { mode: 0o600 });

    expect(dualCompactionStateForSession(store, 'session-after-restart', undefined, 100))
      .toEqual({ pending: false, latest: undefined });
    expect(readdirSync(store)).toEqual([]);
  });
});
