export interface OpenAiCompactionIdentity {
  accountId: string;
  endpoint: string;
  modelId: string;
  contextWindow?: number;
  resolvedEffort?: string;
  compHash?: string;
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
