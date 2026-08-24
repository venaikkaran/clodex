export const DEFAULT_EFFECTIVE_CONTEXT_PERCENT = 95;

export type ContextStop = 'standard' | 'max' | number;

export interface ContextLimits {
  contextWindow: number;
  maxContextWindow?: number;
  effectiveContextPercent?: number;
  pricingBoundary?: number;
  pricingBoundaryNote?: string;
}

export interface ResolvedContextStop {
  stop: ContextStop;
  raw: number;
  effective: number;
  clampedFrom?: number;
  crossesPricingBoundary: boolean;
}

function positiveInteger(value: number | undefined): number | undefined {
  return Number.isSafeInteger(value) && value !== undefined && value > 0
    ? value
    : undefined;
}

export function parseContextStop(value: string): ContextStop | null | { error: string } {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'default' || normalized === 'reset' || normalized === 'unset') return null;
  if (normalized === 'standard' || normalized === 'max') return normalized;
  const shorthand = /^(\d+)k$/.exec(normalized);
  const parsed = positiveInteger(shorthand ? Number(shorthand[1]) * 1_000 : Number(normalized));
  return parsed ?? {
    error: 'Context stop must be standard, max, default, or a token count such as 500k.',
  };
}

export function resolveContextStop(
  limits: ContextLimits,
  stop: ContextStop = 'standard',
): ResolvedContextStop {
  const standard = positiveInteger(limits.contextWindow) ?? 0;
  const ceiling = positiveInteger(limits.maxContextWindow) ?? standard;
  const requested = stop === 'standard' ? standard : stop === 'max' ? ceiling : stop;
  const raw = Math.min(positiveInteger(requested) ?? standard, ceiling);
  const percent = positiveInteger(limits.effectiveContextPercent);
  const effective = Math.floor(raw * (percent !== undefined && percent <= 100 ? percent : 100) / 100);
  const boundary = positiveInteger(limits.pricingBoundary);
  const resolved: ResolvedContextStop = {
    stop,
    raw,
    effective,
    crossesPricingBoundary: boundary !== undefined && effective > boundary,
  };
  if (requested > ceiling) resolved.clampedFrom = requested;
  return resolved;
}

export function contextModeKey(providerId: string, modelId: string): string {
  return `${providerId}:${modelId}`;
}

export function readContextStop(
  modes: Record<string, ContextStop> | undefined,
  providerId: string,
  modelId: string,
): ContextStop | undefined {
  const value = modes?.[contextModeKey(providerId, modelId)];
  if (value === 'standard' || value === 'max') return value;
  return positiveInteger(value);
}

let savedContextStops: Record<string, ContextStop> | undefined;

export function primeSavedContextStops(stops: Record<string, ContextStop> | undefined): void {
  savedContextStops = stops;
}

export function selectedContextStop(providerId: string, modelId: string): ContextStop {
  return readContextStop(savedContextStops, providerId, modelId) ?? 'standard';
}

export function contextLimitsFrom(
  model: Partial<ContextLimits>,
  fallbackContextWindow: number,
): ContextLimits {
  return {
    contextWindow: positiveInteger(model.contextWindow) ?? fallbackContextWindow,
    maxContextWindow: model.maxContextWindow,
    effectiveContextPercent: model.effectiveContextPercent,
    pricingBoundary: model.pricingBoundary,
    pricingBoundaryNote: model.pricingBoundaryNote,
  };
}

export function pricingBoundaryWarning(
  modelLabel: string,
  limits: ContextLimits,
  resolved: ResolvedContextStop,
): string | null {
  const boundary = positiveInteger(limits.pricingBoundary);
  if (boundary === undefined || !resolved.crossesPricingBoundary) return null;
  const note = limits.pricingBoundaryNote?.trim();
  return `${modelLabel}: a ${resolved.effective.toLocaleString('en-US')}-token window can grow past the `
    + `${boundary.toLocaleString('en-US')}-token pricing boundary.`
    + (note ? ` ${note}` : '')
    + ' Use the standard stop to stay under it.';
}
