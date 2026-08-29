import type { ReasoningCapabilities } from '../provider-factory.js';

export const CANONICAL_EFFORT_LEVELS = [
  'off',
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export type CanonicalEffortLevel = (typeof CANONICAL_EFFORT_LEVELS)[number];

export const UNSUPPORTED_EFFORT_POLICIES = [
  'provider-default',
  'up',
  'down',
  'exact',
] as const;

export type UnsupportedEffortPolicy = (typeof UNSUPPORTED_EFFORT_POLICIES)[number];
export const DEFAULT_UNSUPPORTED_EFFORT_POLICY: UnsupportedEffortPolicy = 'down';
export const EFFORT_RESOLUTION_HEADER = 'x-clodex-effort-resolution';
export const MAX_EFFORT_RESOLUTION_WARNINGS = 32;
const MAX_EFFORT_DIAGNOSTIC_LENGTH = 256;

type EffortResolutionOutcome =
  | 'exact'
  | 'rounded-up'
  | 'rounded-down'
  | 'provider-default'
  | 'no-effort-control';

export interface EffortResolution {
  requested: CanonicalEffortLevel;
  resolved?: CanonicalEffortLevel;
  outcome: EffortResolutionOutcome;
  saturated?: boolean;
}

export class EffortResolutionError extends Error {
  readonly statusCode: 400 | 500;

  constructor(message: string, statusCode: 400 | 500 = 400) {
    super(message);
    this.name = 'EffortResolutionError';
    this.statusCode = statusCode;
  }
}

const EFFORT_LEVEL_SET: ReadonlySet<string> = new Set(CANONICAL_EFFORT_LEVELS);
const EFFORT_POLICY_SET: ReadonlySet<string> = new Set(UNSUPPORTED_EFFORT_POLICIES);
const EFFORT_RANK = {
  off: 0,
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
} satisfies Readonly<Record<CanonicalEffortLevel, number>>;

export function isCanonicalEffortLevel(value: string): value is CanonicalEffortLevel {
  return EFFORT_LEVEL_SET.has(value);
}

export function isUnsupportedEffortPolicy(value: string): value is UnsupportedEffortPolicy {
  return EFFORT_POLICY_SET.has(value);
}

function canonicalLevels(capabilities: ReasoningCapabilities): CanonicalEffortLevel[] {
  if (capabilities.levels.some(level => !isCanonicalEffortLevel(level))) {
    throw new EffortResolutionError(
      'Model effort capabilities contain a non-canonical level.',
      500,
    );
  }
  const supported = new Set(capabilities.levels);
  return CANONICAL_EFFORT_LEVELS.filter(level => supported.has(level));
}

function equivalentLevel(
  requested: CanonicalEffortLevel,
  levels: readonly CanonicalEffortLevel[],
): CanonicalEffortLevel | undefined {
  if (levels.includes(requested)) return requested;
  if (requested === 'off' && levels.includes('none')) return 'none';
  if (requested === 'none' && levels.includes('off')) return 'off';
  return undefined;
}

function edgeLevel(
  levels: readonly CanonicalEffortLevel[],
  edge: 'lowest' | 'highest',
): CanonicalEffortLevel {
  const ranks = levels.map(level => EFFORT_RANK[level]);
  const rank = edge === 'lowest' ? Math.min(...ranks) : Math.max(...ranks);
  return levels.find(level => EFFORT_RANK[level] === rank)!;
}

export function resolveEffort(
  requestedEffort: string,
  capabilities: ReasoningCapabilities,
  policy: UnsupportedEffortPolicy = DEFAULT_UNSUPPORTED_EFFORT_POLICY,
): EffortResolution {
  if (!isCanonicalEffortLevel(requestedEffort)) {
    throw new EffortResolutionError(
      `Unknown effort level. Expected one of: ${CANONICAL_EFFORT_LEVELS.join(', ')}.`,
    );
  }
  if (!isUnsupportedEffortPolicy(policy)) {
    throw new EffortResolutionError('Configured effort policy is invalid.', 500);
  }
  const requested = requestedEffort;
  const levels = canonicalLevels(capabilities);
  if (levels.length === 0) {
    if (policy === 'exact') {
      throw new EffortResolutionError(
        `Effort "${requested}" is not supported. Supported levels: none.`,
      );
    }
    return { requested, outcome: 'no-effort-control' };
  }

  const supported = equivalentLevel(requested, levels);
  if (supported) return { requested, resolved: supported, outcome: 'exact' };
  if (policy === 'exact') {
    throw new EffortResolutionError(
      `Effort "${requested}" is not supported. Supported levels: ${levels.join(', ')}.`,
    );
  }
  if (policy === 'provider-default') return { requested, outcome: 'provider-default' };

  const requestedRank = EFFORT_RANK[requested];
  const directional = levels.filter(level => policy === 'up'
    ? EFFORT_RANK[level] >= requestedRank
    : EFFORT_RANK[level] <= requestedRank);
  const saturated = directional.length === 0;
  const pool = saturated ? levels : directional;
  return {
    requested,
    resolved: edgeLevel(pool, policy === 'up' ? (saturated ? 'highest' : 'lowest') : (saturated ? 'lowest' : 'highest')),
    outcome: policy === 'up' ? 'rounded-up' : 'rounded-down',
    saturated,
  };
}

export function resolveRequestEffort(
  requestedEffort: string | undefined,
  capabilities: ReasoningCapabilities,
  policy: UnsupportedEffortPolicy = DEFAULT_UNSUPPORTED_EFFORT_POLICY,
  defaultEffort?: string,
): EffortResolution | undefined {
  const requested = requestedEffort ?? defaultEffort;
  return requested === undefined ? undefined : resolveEffort(requested, capabilities, policy);
}

/** Privacy-safe and bounded because every component comes from a closed vocabulary. */
export function effortResolutionDiagnostic(
  resolution: EffortResolution | undefined,
  capabilities: ReasoningCapabilities,
): string | undefined {
  if (!resolution || resolution.outcome === 'exact') return undefined;
  const supported = canonicalLevels(capabilities).join('|') || 'none';
  return `requested=${resolution.requested} resolved=${resolution.resolved ?? 'provider-default'} `
    + `outcome=${resolution.outcome}`
    + (resolution.saturated ? ' saturated=true' : '')
    + ` supported=${supported}`;
}

/** Deduplicate local warnings while returning a diagnostic for every response. */
export function createEffortDiagnosticReporter(
  onWarning?: (diagnostic: string) => void,
): (diagnostic: string | undefined) => string | undefined {
  const reported = new Set<string>();
  return diagnostic => {
    if (!diagnostic) return undefined;
    const safeDiagnostic = diagnostic
      .replace(/[^a-z0-9=| -]/gi, '?')
      .slice(0, MAX_EFFORT_DIAGNOSTIC_LENGTH);
    if (!reported.has(safeDiagnostic) && reported.size < MAX_EFFORT_RESOLUTION_WARNINGS) {
      reported.add(safeDiagnostic);
      onWarning?.(safeDiagnostic);
      process.stderr.write(`[clodex] effort adjusted: ${safeDiagnostic}\n`);
    }
    return safeDiagnostic;
  };
}
