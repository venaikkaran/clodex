import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { CompactionMode } from '../compaction-mode.js';
import { getResponsesCheckpointsPath } from '../config/paths.js';
import {
  dualCompactionStateForSession,
  type DualCompactionSessionState,
} from '../oauth/dual-compaction.js';
import {
  loadStoredResponsesCheckpoints,
  type StoredResponsesCheckpoint,
} from '../oauth/responses-checkpoint-store.js';
import type { OpenAiCompactionIdentity } from '../oauth/responses-compaction-compatibility.js';
import { responsesCheckpointPartitionKey } from '../oauth/responses-websocket/fingerprint.js';
import {
  clodexNativeCompactionMarkerId,
  clodexNativeCompactionMarkerIdInEnvelope,
} from '../oauth/responses-websocket/continuation.js';
import type { JsonObject, JsonValue } from '../oauth/responses-websocket/types.js';
import type {
  ModelSwitchCheckDecision,
  ModelSwitchCheckRequest,
} from '../runtime/model-switch-hook.js';
import { isObject, isString } from '../runtime/type-guards.js';
import { claudeSessionPromptCacheKey } from '../sdk-adapter.js';

const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
const CLAUDE_TRANSCRIPT_COMPACTION_PREFIX =
  'This session is being continued from a previous conversation.\n\n';
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const AGENT_ID_PATTERN = /^[a-zA-Z0-9_-]{1,256}$/;
const WORKFLOW_ID_PATTERN = /^[a-zA-Z0-9_-]{1,256}$/;
const CHECKPOINT_PARTITION_SUFFIXES = [
  '',
  '#full-responses-web-search',
  '#full-responses-parallel-tools',
] as const;

interface DurableNativeCheckpoint {
  checkpointKey: string;
  markerId: string;
}

interface TranscriptNativeCheckpoint {
  markerId: string;
  checkpoint?: DurableNativeCheckpoint;
}

interface TranscriptCheckpointRequest {
  sessionId: string;
  agentId?: string;
  transcriptPath: string;
}

interface TranscriptNode {
  record: JsonObject;
  parentUuid: string | null;
}

interface ModelSwitchGuardOptions {
  compactionModeForTicket: (ticket: string) => CompactionMode | undefined;
  resolveNativeCompactionIdentity: (
    modelId: string,
    launchTicket: string,
  ) => Promise<OpenAiCompactionIdentity | undefined>;
  checkpointsDirectory?: string;
  claudeConfigDirectory?: string;
  dualStateForSession?: (
    directory: string,
    sessionId: string,
    agentId?: string,
  ) => DualCompactionSessionState;
  nativeCheckpointForTranscript?: (
    request: TranscriptCheckpointRequest,
  ) => Promise<TranscriptNativeCheckpoint | undefined>;
}

type GuardRequest = ModelSwitchCheckRequest & { launchTicket: string };

function isJsonObject(value: JsonValue): value is JsonObject {
  return isObject(value) && !Array.isArray(value);
}

function isJsonString(value: JsonValue | undefined): value is string {
  return isString(value);
}

function transcriptPathMatchesRequest(
  path: string,
  projectsRoot: string,
  sessionId: string,
  agentId?: string,
): boolean {
  const pathFromRoot = relative(projectsRoot, path);
  if (!pathFromRoot || pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot)) {
    return false;
  }
  const parts = pathFromRoot.split(sep);
  if (!parts[0] || !SESSION_ID_PATTERN.test(sessionId)) return false;
  if (!agentId) return parts.length === 2 && parts[1] === `${sessionId}.jsonl`;
  if (!AGENT_ID_PATTERN.test(agentId)) return false;
  const filename = `agent-${agentId}.jsonl`;
  if (parts.length === 4) {
    return parts[1] === sessionId && parts[2] === 'subagents' && parts[3] === filename;
  }
  return parts.length === 6
    && parts[1] === sessionId
    && parts[2] === 'subagents'
    && parts[3] === 'workflows'
    && WORKFLOW_ID_PATTERN.test(parts[4] ?? '')
    && parts[5] === filename;
}

function compactionMarkerId(
  record: JsonObject,
  sessionId: string,
  agentId?: string,
): string | undefined {
  if (record.type !== 'user' || record.isCompactSummary !== true) return undefined;
  if (record.sessionId !== sessionId || record.session_id !== sessionId) return undefined;
  if (agentId ? record.agentId !== agentId : record.agentId !== undefined) return undefined;
  const message = isJsonObject(record.message) ? record.message : undefined;
  const content = message?.content;
  if (message?.role !== 'user' || !isJsonString(content)) return undefined;
  return clodexNativeCompactionMarkerId(content)
    ?? clodexNativeCompactionMarkerIdInEnvelope(content)
    ?? (content.startsWith(CLAUDE_TRANSCRIPT_COMPACTION_PREFIX)
      ? clodexNativeCompactionMarkerId(
          content.slice(CLAUDE_TRANSCRIPT_COMPACTION_PREFIX.length),
        )
      : undefined);
}

/** Read only Claude's real transcript path and bind a native marker to its durable checkpoint. */
export async function transcriptNativeCompactionCheckpoint(
  request: TranscriptCheckpointRequest,
  options: {
    claudeConfigDirectory?: string;
    checkpointsDirectory?: string;
  } = {},
): Promise<TranscriptNativeCheckpoint | undefined> {
  const configuredDirectory = options.claudeConfigDirectory
    ?? process.env['CLAUDE_CONFIG_DIR']?.trim();
  if (!configuredDirectory || !isAbsolute(request.transcriptPath)) {
    throw new Error('Claudex transcript root is unavailable');
  }
  const projectsRoot = await realpath(resolve(configuredDirectory, 'projects'));
  const sourceStat = await lstat(request.transcriptPath);
  if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) {
    throw new Error('Claude transcript must be a regular non-symlink file');
  }
  const transcriptPath = await realpath(request.transcriptPath);
  if (!transcriptPathMatchesRequest(
    transcriptPath,
    projectsRoot,
    request.sessionId,
    request.agentId,
  )) {
    throw new Error('Claude transcript path does not match this session');
  }

  const handle = await open(transcriptPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  let serialized: string;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_TRANSCRIPT_BYTES) {
      throw new Error('Claude transcript is not a bounded regular file');
    }
    serialized = await handle.readFile({ encoding: 'utf8' });
  } finally {
    await handle.close();
  }

  const nodes = new Map<string, TranscriptNode>();
  let activeLeafUuid: string | undefined;
  for (const line of serialized.split('\n')) {
    if (!line.trim()) continue;
    let parsed: JsonValue;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error('Claude transcript contains malformed JSONL');
    }
    if (!isJsonObject(parsed)) throw new Error('Claude transcript contains an invalid record');
    if (parsed.type === 'last-prompt') {
      if (parsed.sessionId !== request.sessionId
        || !isJsonString(parsed.leafUuid)
        || !SESSION_ID_PATTERN.test(parsed.leafUuid)) {
        throw new Error('Claude transcript has an invalid active leaf');
      }
      activeLeafUuid = parsed.leafUuid;
    }
    if (parsed.uuid === undefined) continue;
    if (!isJsonString(parsed.uuid)
      || !SESSION_ID_PATTERN.test(parsed.uuid)
      || (parsed.parentUuid !== null && (
        !isJsonString(parsed.parentUuid) || !SESSION_ID_PATTERN.test(parsed.parentUuid)
      ))
      || nodes.has(parsed.uuid)) {
      throw new Error('Claude transcript contains an invalid conversation tree');
    }
    nodes.set(parsed.uuid, { record: parsed, parentUuid: parsed.parentUuid });
  }

  if (!activeLeafUuid) {
    const parents = new Set([...nodes.values()].flatMap(node => (
      node.parentUuid ? [node.parentUuid] : []
    )));
    const leaves = [...nodes.keys()].filter(uuid => !parents.has(uuid));
    if (leaves.length !== 1) throw new Error('Claude transcript active branch is ambiguous');
    activeLeafUuid = leaves[0]!;
  }

  let markerId: string | undefined;
  const visited = new Set<string>();
  for (let uuid: string | null = activeLeafUuid; uuid !== null;) {
    if (visited.has(uuid)) throw new Error('Claude transcript conversation tree contains a cycle');
    visited.add(uuid);
    const node = nodes.get(uuid);
    if (!node) throw new Error('Claude transcript active branch is incomplete');
    markerId = compactionMarkerId(node.record, request.sessionId, request.agentId);
    if (markerId) break;
    uuid = node.parentUuid;
  }
  if (!markerId) return undefined;

  const checkpointsDirectory = options.checkpointsDirectory ?? getResponsesCheckpointsPath();
  const checkpoint = loadStoredResponsesCheckpoints(
    checkpointsDirectory,
    Date.now(),
    Number.POSITIVE_INFINITY,
  ).find(candidate => candidate.retention === 'locked' && candidate.markerId === markerId);
  return checkpoint
    ? { markerId, checkpoint: { checkpointKey: checkpoint.checkpointKey, markerId } }
    : { markerId };
}

function checkpointMatchesTarget(
  checkpoint: Pick<StoredResponsesCheckpoint, 'checkpointKey'>,
  target: OpenAiCompactionIdentity,
  sessionId: string,
  agentId?: string,
): boolean {
  const payload: JsonObject = {
    model: target.modelId,
    prompt_cache_key: claudeSessionPromptCacheKey(sessionId),
    ...(target.resolvedEffort && { reasoning: { effort: target.resolvedEffort } }),
  };
  return CHECKPOINT_PARTITION_SUFFIXES.some(suffix => (
    responsesCheckpointPartitionKey(
      `${target.endpoint}${suffix}`,
      payload,
      {
        providerId: 'openai-oauth',
        accountId: target.accountId,
        compHash: target.compHash,
      },
      '',
      { claudeSessionId: sessionId, claudeAgentId: agentId },
    ) === checkpoint.checkpointKey
  ));
}

/** Build the user-facing switch check; inference routing remains the final security boundary. */
export function createModelSwitchGuard(
  options: ModelSwitchGuardOptions,
): (request: GuardRequest) => Promise<ModelSwitchCheckDecision> {
  const checkpointsDirectory = options.checkpointsDirectory ?? getResponsesCheckpointsPath();
  const dualStateForSession = options.dualStateForSession ?? dualCompactionStateForSession;
  const checkpointForTranscript = options.nativeCheckpointForTranscript
    ?? (request => transcriptNativeCompactionCheckpoint(request, {
      claudeConfigDirectory: options.claudeConfigDirectory,
      checkpointsDirectory,
    }));

  return async request => {
    const mode = options.compactionModeForTicket(request.launchTicket);
    if (!mode) {
      return {
        decision: 'deny',
        reason: 'Claudex could not verify this session. Relaunch Claudex before switching models.',
      };
    }

    if (mode === 'hybrid') {
      try {
        if (dualStateForSession(
          checkpointsDirectory,
          request.sessionId,
          request.agentId,
        ).pending) {
          return {
            decision: 'deny',
            reason: 'Compaction is still finishing. Retry the model switch in a moment.',
          };
        }
      } catch {
        return {
          decision: 'deny',
          reason: 'Claudex could not verify the Hybrid checkpoint. The model was not changed.',
        };
      }
    }

    if (mode === 'openai-locked') {
      let native: TranscriptNativeCheckpoint | undefined;
      try {
        native = await checkpointForTranscript(request);
      } catch {
        return {
          decision: 'deny',
          reason: 'Claudex could not verify the saved OpenAI context. The model was not changed.',
        };
      }
      if (native) {
        if (!native.checkpoint) {
          return {
            decision: 'deny',
            reason: 'Claudex could not find the saved OpenAI checkpoint. The model was not changed.',
          };
        }
        try {
          const target = await options.resolveNativeCompactionIdentity(
            request.toModel,
            request.launchTicket,
          );
          if (!target || !checkpointMatchesTarget(
            native.checkpoint,
            target,
            request.sessionId,
            request.agentId,
          )) {
            return {
              decision: 'deny',
              reason: 'This session has used OpenAI native compaction. It can only continue on the same OpenAI account and a compatible model.',
            };
          }
        } catch {
          return {
            decision: 'deny',
            reason: 'Claudex could not verify the target model against the saved OpenAI context. The model was not changed.',
          };
        }
      }
    }

    return { decision: 'allow' };
  };
}
