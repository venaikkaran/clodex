import { describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createModelSwitchGuard,
  transcriptNativeCompactionCheckpoint,
} from '../src/daemon/model-switch-guard.js';
import { saveStoredResponsesCheckpoint } from '../src/oauth/responses-checkpoint-store.js';
import { responsesCheckpointPartitionKey } from '../src/oauth/responses-websocket/fingerprint.js';
import { syntheticClaudeCompactionSummary } from '../src/oauth/responses-websocket/state.js';
import type { JsonObject } from '../src/oauth/responses-websocket/types.js';
import { claudeSessionPromptCacheKey } from '../src/sdk-adapter.js';
import { startProxyCatalog, type ProxyRoute } from '../src/proxy/index.js';

const SESSION_ID = 'd8ed1ffc-d497-4f76-9d32-46d941e6a22e';
const MARKER_ID = '24cb2fb6-a8a3-42c8-bc57-7bc9e3dd25cb';
const MARKER_RECORD_ID = '6f9b99e3-32c8-4424-a238-ed588ef72f62';
const ENDPOINT = 'wss://chatgpt.com/backend-api/codex/responses';

const request = {
  launchTicket: 'signed-ticket',
  sessionId: SESSION_ID,
  transcriptPath: `/tmp/${SESSION_ID}.jsonl`,
  fromModel: 'fable',
  toModel: 'sol',
};

const sourceIdentity = {
  accountId: 'account-one',
  endpoint: ENDPOINT,
  modelId: 'gpt-5.6-sol',
  resolvedEffort: 'high',
  compHash: 'family-56',
};

function checkpointKey(
  identity = sourceIdentity,
  sessionId = SESSION_ID,
  agentId?: string,
  suffix = '',
): string {
  const payload: JsonObject = {
    model: identity.modelId,
    prompt_cache_key: claudeSessionPromptCacheKey(sessionId),
    ...(identity.resolvedEffort && { reasoning: { effort: identity.resolvedEffort } }),
  };
  return responsesCheckpointPartitionKey(
    `${identity.endpoint}${suffix}`,
    payload,
    {
      providerId: 'openai-oauth',
      accountId: identity.accountId,
      compHash: identity.compHash,
    },
    '',
    { claudeSessionId: sessionId, claudeAgentId: agentId },
  )!;
}

function transcriptRecord(markerId: string, agentId?: string): string {
  return JSON.stringify({
    uuid: MARKER_RECORD_ID,
    parentUuid: null,
    type: 'user',
    isCompactSummary: true,
    sessionId: SESSION_ID,
    session_id: SESSION_ID,
    ...(agentId && { agentId }),
    message: {
      role: 'user',
      content: 'This session is being continued from a previous conversation.\n\n'
        + syntheticClaudeCompactionSummary(markerId),
    },
  });
}

function transcriptNode(uuid: string, parentUuid: string | null, fields: JsonObject = {}): string {
  return JSON.stringify({
    type: 'user',
    uuid,
    parentUuid,
    sessionId: SESSION_ID,
    session_id: SESSION_ID,
    message: { role: 'user', content: 'ordinary turn' },
    ...fields,
  });
}

function lastPrompt(leafUuid: string): string {
  return JSON.stringify({ type: 'last-prompt', leafUuid, sessionId: SESSION_ID });
}

function saveLockedCheckpoint(directory: string, key: string, markerId = MARKER_ID): void {
  const result = saveStoredResponsesCheckpoint(directory, {
    version: 4,
    retention: 'locked',
    markerId,
    checkpointKey: key,
    lineageKey: randomUUID(),
    requestInputHashes: [],
    requestInputKinds: [],
    expectedAssistantHashes: [],
    expectedAssistantKinds: [],
    compactedInput: [
      { type: 'compaction', encrypted_content: 'opaque' },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: syntheticClaudeCompactionSummary(markerId) }],
      },
    ],
    claudeCompactionSummaryHash: 'a'.repeat(64),
    lastUsedAt: Date.now(),
  }, 8, 64);
  expect(result).toMatchObject({ ok: true });
}

function fixture(agentId?: string, workflowId?: string) {
  const root = mkdtempSync(join(tmpdir(), 'clodex-switch-'));
  const config = join(root, 'claude');
  const project = join(config, 'projects', '-tmp-project');
  const checkpoints = join(root, 'checkpoints');
  const transcriptPath = agentId
    ? workflowId
      ? join(project, SESSION_ID, 'subagents', 'workflows', workflowId, `agent-${agentId}.jsonl`)
      : join(project, SESSION_ID, 'subagents', `agent-${agentId}.jsonl`)
    : join(project, `${SESSION_ID}.jsonl`);
  mkdirSync(join(transcriptPath, '..'), { recursive: true });
  return { root, config, checkpoints, transcriptPath };
}

function injectedCheckpoint(key = checkpointKey()) {
  return async () => ({
    markerId: MARKER_ID,
    checkpoint: { markerId: MARKER_ID, checkpointKey: key },
  });
}

function resolveIdentity(modelId: string) {
  return Promise.resolve(modelId === 'fable'
    ? undefined
    : { ...sourceIdentity, modelId: `gpt-5.6-${modelId}` });
}

function openAiOAuthRoute(modelId: string): ProxyRoute {
  return {
    aliasId: `clodex:openai-oauth:${modelId}`,
    realModelId: modelId,
    displayName: modelId,
    upstreamUrl: '',
    apiKey: 'unused',
    modelFormat: 'openai',
    npm: '@ai-sdk/openai',
    providerId: 'openai-oauth',
    authType: 'oauth',
    oauthAccountId: 'account-one',
  };
}

describe('daemon model-switch guard', () => {
  it('accepts a parsed native compact record only when its locked checkpoint exists', async () => {
    const { config, checkpoints, transcriptPath } = fixture();
    writeFileSync(transcriptPath, `${transcriptRecord(MARKER_ID)}\n`);

    expect(await transcriptNativeCompactionCheckpoint({
      sessionId: SESSION_ID,
      transcriptPath,
    }, { claudeConfigDirectory: config, checkpointsDirectory: checkpoints }))
      .toEqual({ markerId: MARKER_ID });

    saveLockedCheckpoint(checkpoints, checkpointKey());
    expect(await transcriptNativeCompactionCheckpoint({
      sessionId: SESSION_ID,
      transcriptPath,
    }, { claudeConfigDirectory: config, checkpointsDirectory: checkpoints }))
      .toEqual({
        markerId: MARKER_ID,
        checkpoint: { markerId: MARKER_ID, checkpointKey: checkpointKey() },
      });
  });

  it('recognizes real subagent and workflow transcript paths', async () => {
    for (const workflowId of [undefined, 'wf_783b9ec4-238']) {
      const agentId = 'af76f8cc775b9c6b5';
      const { config, checkpoints, transcriptPath } = fixture(agentId, workflowId);
      writeFileSync(transcriptPath, `${transcriptRecord(MARKER_ID, agentId)}\n`);
      saveLockedCheckpoint(checkpoints, checkpointKey(sourceIdentity, SESSION_ID, agentId));
      expect(await transcriptNativeCompactionCheckpoint({
        sessionId: SESSION_ID,
        agentId,
        transcriptPath,
      }, { claudeConfigDirectory: config, checkpointsDirectory: checkpoints }))
        .toMatchObject({ markerId: MARKER_ID, checkpoint: { markerId: MARKER_ID } });
    }
  });

  it('ignores a native marker left on an abandoned rewind branch', async () => {
    const { config, checkpoints, transcriptPath } = fixture();
    const rootId = randomUUID();
    const markerRecordId = randomUUID();
    const abandonedLeafId = randomUUID();
    const activeLeafId = randomUUID();
    writeFileSync(transcriptPath, [
      transcriptNode(rootId, null),
      transcriptNode(markerRecordId, rootId, {
        isCompactSummary: true,
        message: {
          role: 'user',
          content: 'This session is being continued from a previous conversation.\n\n'
            + syntheticClaudeCompactionSummary(MARKER_ID),
        },
      }),
      transcriptNode(abandonedLeafId, markerRecordId),
      transcriptNode(activeLeafId, rootId),
      lastPrompt(activeLeafId),
    ].join('\n'));
    saveLockedCheckpoint(checkpoints, checkpointKey());

    expect(await transcriptNativeCompactionCheckpoint({
      sessionId: SESSION_ID,
      transcriptPath,
    }, { claudeConfigDirectory: config, checkpointsDirectory: checkpoints })).toBeUndefined();
  });

  it('finds the nearest native marker on the active rewind branch', async () => {
    const { config, checkpoints, transcriptPath } = fixture();
    const rootId = randomUUID();
    const markerRecordId = randomUUID();
    const activeLeafId = randomUUID();
    const abandonedLeafId = randomUUID();
    writeFileSync(transcriptPath, [
      transcriptNode(rootId, null),
      transcriptNode(markerRecordId, rootId, {
        isCompactSummary: true,
        message: {
          role: 'user',
          content: 'This session is being continued from a previous conversation.\n\n'
            + syntheticClaudeCompactionSummary(MARKER_ID),
        },
      }),
      transcriptNode(activeLeafId, markerRecordId),
      transcriptNode(abandonedLeafId, rootId),
      lastPrompt(activeLeafId),
    ].join('\n'));
    saveLockedCheckpoint(checkpoints, checkpointKey());

    expect(await transcriptNativeCompactionCheckpoint({
      sessionId: SESSION_ID,
      transcriptPath,
    }, { claudeConfigDirectory: config, checkpointsDirectory: checkpoints }))
      .toMatchObject({ markerId: MARKER_ID, checkpoint: { markerId: MARKER_ID } });
  });

  it('fails closed when a branched transcript has no trusted active leaf', async () => {
    const { config, checkpoints, transcriptPath } = fixture();
    const rootId = randomUUID();
    writeFileSync(transcriptPath, [
      transcriptNode(rootId, null),
      transcriptNode(randomUUID(), rootId),
      transcriptNode(randomUUID(), rootId),
    ].join('\n'));

    await expect(transcriptNativeCompactionCheckpoint({
      sessionId: SESSION_ID,
      transcriptPath,
    }, { claudeConfigDirectory: config, checkpointsDirectory: checkpoints }))
      .rejects.toThrow('active branch is ambiguous');
  });

  it('fails closed when the trusted active leaf has a missing ancestor', async () => {
    const { config, checkpoints, transcriptPath } = fixture();
    const leafId = randomUUID();
    writeFileSync(transcriptPath, [
      transcriptNode(leafId, randomUUID()),
      lastPrompt(leafId),
    ].join('\n'));

    await expect(transcriptNativeCompactionCheckpoint({
      sessionId: SESSION_ID,
      transcriptPath,
    }, { claudeConfigDirectory: config, checkpointsDirectory: checkpoints }))
      .rejects.toThrow('active branch is incomplete');
  });

  it('rejects outside, mismatched, symlink, non-file, and oversized transcript paths', async () => {
    const { root, config, checkpoints, transcriptPath } = fixture();
    const outside = join(root, `${SESSION_ID}.jsonl`);
    writeFileSync(outside, `${transcriptRecord(MARKER_ID)}\n`);
    await expect(transcriptNativeCompactionCheckpoint({
      sessionId: SESSION_ID,
      transcriptPath: outside,
    }, { claudeConfigDirectory: config, checkpointsDirectory: checkpoints })).rejects.toThrow();

    const wrongName = join(transcriptPath, '..', `${randomUUID()}.jsonl`);
    writeFileSync(wrongName, `${transcriptRecord(MARKER_ID)}\n`);
    await expect(transcriptNativeCompactionCheckpoint({
      sessionId: SESSION_ID,
      transcriptPath: wrongName,
    }, { claudeConfigDirectory: config, checkpointsDirectory: checkpoints })).rejects.toThrow();

    writeFileSync(transcriptPath, `${transcriptRecord(MARKER_ID)}\n`);
    const link = join(transcriptPath, '..', 'linked.jsonl');
    symlinkSync(transcriptPath, link);
    await expect(transcriptNativeCompactionCheckpoint({
      sessionId: SESSION_ID,
      transcriptPath: link,
    }, { claudeConfigDirectory: config, checkpointsDirectory: checkpoints })).rejects.toThrow();

    const directoryPath = join(transcriptPath, '..', 'directory.jsonl');
    mkdirSync(directoryPath);
    await expect(transcriptNativeCompactionCheckpoint({
      sessionId: SESSION_ID,
      transcriptPath: directoryPath,
    }, { claudeConfigDirectory: config, checkpointsDirectory: checkpoints })).rejects.toThrow();

    truncateSync(transcriptPath, 64 * 1024 * 1024 + 1);
    await expect(transcriptNativeCompactionCheckpoint({
      sessionId: SESSION_ID,
      transcriptPath,
    }, { claudeConfigDirectory: config, checkpointsDirectory: checkpoints })).rejects.toThrow();
  });

  it('does not treat plaintext, tool output, or malformed JSONL as a trusted marker', async () => {
    const { config, checkpoints, transcriptPath } = fixture();
    writeFileSync(transcriptPath, JSON.stringify({
      type: 'user',
      uuid: randomUUID(),
      parentUuid: null,
      sessionId: SESSION_ID,
      session_id: SESSION_ID,
      message: { role: 'user', content: syntheticClaudeCompactionSummary(MARKER_ID) },
    }));
    expect(await transcriptNativeCompactionCheckpoint({
      sessionId: SESSION_ID,
      transcriptPath,
    }, { claudeConfigDirectory: config, checkpointsDirectory: checkpoints })).toBeUndefined();

    for (const content of [
      `This compact summary quotes ${syntheticClaudeCompactionSummary(MARKER_ID)}`,
      'This session is being continued from a previous conversation.\n\n'
        + '<summary>Context compacted natively by OpenAI and retained in Clodex checkpoint test. '
        + 'Continue from the attached native context.</summary>',
    ]) {
      writeFileSync(transcriptPath, JSON.stringify({
        type: 'user',
        uuid: randomUUID(),
        parentUuid: null,
        isCompactSummary: true,
        sessionId: SESSION_ID,
        session_id: SESSION_ID,
        message: { role: 'user', content },
      }));
      expect(await transcriptNativeCompactionCheckpoint({
        sessionId: SESSION_ID,
        transcriptPath,
      }, { claudeConfigDirectory: config, checkpointsDirectory: checkpoints })).toBeUndefined();
    }

    writeFileSync(transcriptPath, `${JSON.stringify({
      type: 'assistant',
      uuid: randomUUID(),
      parentUuid: null,
      isCompactSummary: true,
      sessionId: SESSION_ID,
      session_id: SESSION_ID,
      message: { role: 'assistant', content: syntheticClaudeCompactionSummary(MARKER_ID) },
    })}\nnot-json\n`);
    await expect(transcriptNativeCompactionCheckpoint({
      sessionId: SESSION_ID,
      transcriptPath,
    }, { claudeConfigDirectory: config, checkpointsDirectory: checkpoints })).rejects.toThrow();
  });

  it('allows ordinary portable and completed Hybrid switches', async () => {
    for (const mode of ['portable', 'hybrid'] as const) {
      const guard = createModelSwitchGuard({
        compactionModeForTicket: () => mode,
        resolveNativeCompactionIdentity: resolveIdentity,
        dualStateForSession: () => ({ pending: false }),
      });
      expect(await guard(request)).toEqual({ decision: 'allow' });
    }
  });

  it('blocks a Hybrid switch only while its dual checkpoint is pending', async () => {
    const guard = createModelSwitchGuard({
      compactionModeForTicket: () => 'hybrid',
      resolveNativeCompactionIdentity: resolveIdentity,
      dualStateForSession: () => ({ pending: true }),
    });
    expect(await guard(request)).toMatchObject({
      decision: 'deny',
      reason: expect.stringContaining('still finishing'),
    });
  });

  it('uses the durable checkpoint identity, not the current source route', async () => {
    let native = false;
    const guard = createModelSwitchGuard({
      compactionModeForTicket: () => 'openai-locked',
      resolveNativeCompactionIdentity: resolveIdentity,
      nativeCheckpointForTranscript: async () => native
        ? injectedCheckpoint()()
        : undefined,
    });

    expect(await guard({ ...request, toModel: 'fable' })).toEqual({ decision: 'allow' });
    native = true;
    expect(await guard({ ...request, fromModel: 'fable', toModel: 'sol' }))
      .toEqual({ decision: 'allow' });
    expect(await guard({ ...request, fromModel: 'fable', toModel: 'terra' }))
      .toEqual({ decision: 'allow' });
    expect(await guard({ ...request, fromModel: 'fable', toModel: 'luna' }))
      .toEqual({ decision: 'allow' });
    expect(await guard({ ...request, fromModel: 'sol', toModel: 'fable' }))
      .toMatchObject({ decision: 'deny' });
  });

  it('rejects changed accounts, changed hashes, and one-sided hashes', async () => {
    let targetIdentity = { ...sourceIdentity, modelId: 'gpt-5.6-terra' };
    const guard = createModelSwitchGuard({
      compactionModeForTicket: () => 'openai-locked',
      resolveNativeCompactionIdentity: async () => targetIdentity,
      nativeCheckpointForTranscript: injectedCheckpoint(),
    });

    expect(await guard(request)).toEqual({ decision: 'allow' });
    targetIdentity = { ...targetIdentity, accountId: 'account-two' };
    expect(await guard(request)).toMatchObject({ decision: 'deny' });
    targetIdentity = { ...sourceIdentity, modelId: 'gpt-5.6-terra', compHash: 'family-57' };
    expect(await guard(request)).toMatchObject({ decision: 'deny' });
    targetIdentity = { ...sourceIdentity, compHash: undefined };
    expect(await guard(request)).toMatchObject({ decision: 'deny' });
  });

  it('requires exact model and resolved effort when neither side has a hash', async () => {
    const noHash = { ...sourceIdentity, compHash: undefined };
    let targetIdentity = { ...noHash };
    const guard = createModelSwitchGuard({
      compactionModeForTicket: () => 'openai-locked',
      resolveNativeCompactionIdentity: async () => targetIdentity,
      nativeCheckpointForTranscript: injectedCheckpoint(checkpointKey(noHash)),
    });

    expect(await guard(request)).toEqual({ decision: 'allow' });
    targetIdentity = { ...noHash, resolvedEffort: 'xhigh' };
    expect(await guard(request)).toMatchObject({ decision: 'deny' });
    targetIdentity = { ...noHash, modelId: 'gpt-5.6-terra' };
    expect(await guard(request)).toMatchObject({ decision: 'deny' });
    targetIdentity = { ...sourceIdentity };
    expect(await guard(request)).toMatchObject({ decision: 'deny' });
  });

  it('uses the live production resolver effort but not the changed source catalog', async () => {
    const sol = openAiOAuthRoute('gpt-5.6-sol');
    const terra = openAiOAuthRoute('gpt-5.6-terra');
    const handle = await startProxyCatalog(
      [terra, sol],
      terra.aliasId,
      false,
      undefined,
      undefined,
      undefined,
      [
        { name: 'sol', routeId: terra.aliasId },
        { name: 'work-sol', routeId: sol.aliasId },
      ],
    );
    let effort = 'high';
    const noHash = { ...sourceIdentity, compHash: undefined };
    const guard = createModelSwitchGuard({
      compactionModeForTicket: () => 'openai-locked',
      resolveNativeCompactionIdentity: (modelId, launchTicket) => (
        handle.resolveNativeCompactionIdentity!(modelId, launchTicket, effort)
      ),
      nativeCheckpointForTranscript: injectedCheckpoint(checkpointKey(noHash)),
    });

    try {
      expect(await guard({ ...request, fromModel: 'sol', toModel: 'work-sol' }))
        .toEqual({ decision: 'allow' });
      effort = 'low';
      expect(await guard({ ...request, fromModel: 'sol', toModel: 'work-sol' }))
        .toMatchObject({ decision: 'deny' });
      effort = 'high';
      expect(await guard({ ...request, fromModel: 'sol', toModel: 'sol' }))
        .toMatchObject({ decision: 'deny' });
    } finally {
      await handle.close();
    }
  });

  it('recognizes durable checkpoints made by full Responses feature partitions', async () => {
    const guard = createModelSwitchGuard({
      compactionModeForTicket: () => 'openai-locked',
      resolveNativeCompactionIdentity: async () => sourceIdentity,
      nativeCheckpointForTranscript: injectedCheckpoint(checkpointKey(
        sourceIdentity,
        SESSION_ID,
        undefined,
        '#full-responses-web-search',
      )),
    });
    expect(await guard(request)).toEqual({ decision: 'allow' });
  });

  it('fails closed when the ticket, transcript, checkpoint, or target cannot be verified', async () => {
    const invalidTicket = createModelSwitchGuard({
      compactionModeForTicket: () => undefined,
      resolveNativeCompactionIdentity: resolveIdentity,
    });
    expect(await invalidTicket(request)).toMatchObject({ decision: 'deny' });

    const unreadableTranscript = createModelSwitchGuard({
      compactionModeForTicket: () => 'openai-locked',
      resolveNativeCompactionIdentity: resolveIdentity,
      nativeCheckpointForTranscript: async () => { throw new Error('unreadable'); },
    });
    expect(await unreadableTranscript(request)).toMatchObject({ decision: 'deny' });

    const missingCheckpoint = createModelSwitchGuard({
      compactionModeForTicket: () => 'openai-locked',
      resolveNativeCompactionIdentity: resolveIdentity,
      nativeCheckpointForTranscript: async () => ({ markerId: MARKER_ID }),
    });
    expect(await missingCheckpoint(request)).toMatchObject({ decision: 'deny' });

    const unresolvedRoute = createModelSwitchGuard({
      compactionModeForTicket: () => 'openai-locked',
      resolveNativeCompactionIdentity: async () => { throw new Error('route unavailable'); },
      nativeCheckpointForTranscript: injectedCheckpoint(),
    });
    expect(await unresolvedRoute(request)).toMatchObject({ decision: 'deny' });
  });
});
