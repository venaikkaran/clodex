export const COMPACTION_MODES = ['hybrid', 'portable', 'openai-locked'] as const;

export type CompactionMode = typeof COMPACTION_MODES[number];

export const DEFAULT_COMPACTION_MODE: CompactionMode = 'hybrid';

export function isCompactionMode(
  value: string | null | undefined,
): value is CompactionMode {
  return value === 'hybrid' || value === 'portable' || value === 'openai-locked';
}

export function resolveCompactionMode(
  requested?: string | null,
  saved?: string | null,
  env: { [name: string]: string | undefined } = process.env,
): CompactionMode {
  if (env.CLODEX_OPENAI_COMPACTION?.trim() === '0') return 'portable';
  if (isCompactionMode(requested)) return requested;
  if (isCompactionMode(saved)) return saved;
  return DEFAULT_COMPACTION_MODE;
}
