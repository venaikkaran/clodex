import { stripOneMContextSuffix } from './context-model-id.js';

export type CompactionModel =
  | 'sol'
  | 'terra'
  | 'luna'
  | 'fable'
  | 'opus'
  | 'sonnet'
  | 'haiku';

type ReadableCompactionModel = 'fable' | 'opus' | 'sonnet';
export type NativeCompactionModel = 'sol' | 'terra' | 'luna';

export interface CompactionPolicy {
  readable: readonly ReadableCompactionModel[];
  native: readonly NativeCompactionModel[];
}

export const COMPACTION_MODEL_IDS = {
  sol: 'gpt-5.6-sol',
  terra: 'gpt-5.6-terra',
  luna: 'gpt-5.6-luna',
  fable: 'claude-fable-5-1',
  opus: 'claude-opus-5',
  sonnet: 'claude-sonnet-5',
  haiku: 'claude-haiku-4-5-20251001',
} as const satisfies Record<CompactionModel, string>;

const MODEL_BY_ID = new Map<string, CompactionModel>(
  [
    ['sol', 'sol'],
    [COMPACTION_MODEL_IDS.sol, 'sol'],
    ['terra', 'terra'],
    [COMPACTION_MODEL_IDS.terra, 'terra'],
    ['luna', 'luna'],
    [COMPACTION_MODEL_IDS.luna, 'luna'],
    ['fable', 'fable'],
    [COMPACTION_MODEL_IDS.fable, 'fable'],
    ['claude-fable-5', 'fable'],
    ['opus', 'opus'],
    [COMPACTION_MODEL_IDS.opus, 'opus'],
    ['sonnet', 'sonnet'],
    [COMPACTION_MODEL_IDS.sonnet, 'sonnet'],
    ['haiku', 'haiku'],
    [COMPACTION_MODEL_IDS.haiku, 'haiku'],
  ],
);

const COMPACTION_POLICIES = {
  sol: { readable: ['fable', 'opus', 'sonnet'], native: ['sol'] },
  terra: { readable: ['fable', 'opus', 'sonnet'], native: ['terra'] },
  luna: { readable: ['opus', 'sonnet'], native: ['luna'] },
  fable: { readable: ['fable', 'opus', 'sonnet'], native: ['sol', 'terra'] },
  opus: { readable: ['opus', 'sonnet'], native: ['sol', 'terra'] },
  sonnet: { readable: ['sonnet'], native: ['sol', 'terra', 'luna'] },
  haiku: { readable: ['sonnet'], native: ['sol', 'terra', 'luna'] },
} as const satisfies Record<CompactionModel, CompactionPolicy>;

const FALLBACK_ERROR_IDS = new Set([
  'capacity_unavailable',
  'model_not_found',
  'model_not_supported',
  'model_unavailable',
  'overloaded',
  'overloaded_error',
  'unsupported_model',
]);

const TERMINAL_ERROR_IDS = new Set([
  'authentication_error',
  'cancelled',
  'canceled',
  'context_length_exceeded',
  'context_window_exceeded',
  'invalid_api_key',
  'permission_denied',
  'permission_error',
  'prompt_too_long',
  'rate_limit_error',
  'rate_limit_exceeded',
  'request_timeout',
  'request_too_large',
  'timeout',
  'timeout_error',
]);

export function isCompactionFallbackError(
  statusCode: number | undefined,
  identifiers: readonly (string | undefined)[],
): boolean {
  if (
    statusCode === 401
    || statusCode === 403
    || statusCode === 408
    || statusCode === 413
    || statusCode === 422
    || statusCode === 429
    || statusCode === 499
    || statusCode === 504
  ) {
    return false;
  }
  const normalized = identifiers.flatMap(value => value === undefined
    ? []
    : [value.trim().toLowerCase()]);
  if (normalized.some(value => TERMINAL_ERROR_IDS.has(value))) return false;
  return normalized.some(value => FALLBACK_ERROR_IDS.has(value));
}

/** Resolve only the seven explicit chat aliases and their current concrete model ids. */
export function resolveCompactionModel(modelId: string): CompactionModel | undefined {
  return MODEL_BY_ID.get(stripOneMContextSuffix(modelId.trim()).toLowerCase());
}

/** Unknown models have no policy: callers must fail closed rather than guess a route. */
export function resolveCompactionPolicy(modelId: string): CompactionPolicy | undefined {
  const model = resolveCompactionModel(modelId);
  return model === undefined ? undefined : COMPACTION_POLICIES[model];
}

/**
 * Keep a successful native fallback sticky for automatic rolls. If the active
 * model changes to a policy that excludes it, restart at that policy's first choice.
 */
export function orderedNativeCompactionCandidates(
  activeModelId: string,
  stickyModelId?: string,
): readonly NativeCompactionModel[] | undefined {
  const policy = resolveCompactionPolicy(activeModelId);
  if (!policy) return undefined;
  if (stickyModelId === undefined) return policy.native;

  const sticky = resolveCompactionModel(stickyModelId);
  if (sticky === undefined) return undefined;
  const index = policy.native.findIndex(candidate => candidate === sticky);
  return index < 0 ? policy.native : policy.native.slice(index);
}
