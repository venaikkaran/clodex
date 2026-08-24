export interface OpenAiCompactionIdentity {
  accountId: string;
  modelId: string;
  resolvedEffort?: string;
  compHash?: string;
}

/** Whether OpenAI native compacted state can move between two resolved routes. */
export function isOpenAiCompactionCompatible(
  source: OpenAiCompactionIdentity,
  target: OpenAiCompactionIdentity,
): boolean {
  if (!source.accountId || source.accountId !== target.accountId) return false;
  if (source.compHash && target.compHash) return source.compHash === target.compHash;
  return source.modelId === target.modelId
    && source.resolvedEffort === target.resolvedEffort;
}
