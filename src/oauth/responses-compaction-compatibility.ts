import { claudeSessionPromptCacheKey } from '../sdk-adapter.js';
import { responsesCheckpointPartitionKey } from './responses-websocket/fingerprint.js';
import type { JsonObject } from './responses-websocket/types.js';

export interface OpenAiCompactionIdentity {
  accountId: string;
  endpoint: string;
  modelId: string;
  contextWindow?: number;
  resolvedEffort?: string;
  compHash?: string;
}

const CHECKPOINT_PARTITION_SUFFIXES = [
  '',
  '#full-responses-web-search',
  '#full-responses-parallel-tools',
] as const;

/** Exact durable partitions for one resolved OpenAI route and Claude branch. */
export function openAiCompactionCheckpointKeys(
  identity: OpenAiCompactionIdentity,
  sessionId: string,
  agentId?: string,
): string[] {
  const payload: JsonObject = {
    model: identity.modelId,
    prompt_cache_key: claudeSessionPromptCacheKey(sessionId),
    ...(identity.resolvedEffort && { reasoning: { effort: identity.resolvedEffort } }),
  };
  return CHECKPOINT_PARTITION_SUFFIXES.flatMap(suffix => {
    const key = responsesCheckpointPartitionKey(
      `${identity.endpoint}${suffix}`,
      payload,
      {
        providerId: 'openai-oauth',
        accountId: identity.accountId,
        compHash: identity.compHash,
      },
      '',
      { claudeSessionId: sessionId, claudeAgentId: agentId },
    );
    return key ? [key] : [];
  });
}

/** Whether OpenAI native compacted state can move between two resolved routes. */
export function isOpenAiCompactionCompatible(
  source: OpenAiCompactionIdentity,
  target: OpenAiCompactionIdentity,
): boolean {
  if (!source.accountId || source.accountId !== target.accountId) return false;
  if (!source.endpoint || source.endpoint !== target.endpoint) return false;
  if (source.compHash && target.compHash) return source.compHash === target.compHash;
  if (source.compHash || target.compHash) return false;
  return source.modelId === target.modelId
    && source.resolvedEffort === target.resolvedEffort;
}
