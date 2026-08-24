import { parseContextStop, type ContextStop } from './context-modes.js';
import { canonicalModelAliasName, normalizeModelAliases } from './aliases.js';
import type { ModelAlias } from '../types.js';
import { isObject } from '../runtime/type-guards.js';

export interface ContextStopAssignment {
  providerId: string;
  modelId: string;
  label: string;
  stop: ContextStop | null;
}

export function parseContextStopAssignment(
  value: string,
  aliases: ModelAlias[] | undefined,
): ContextStopAssignment | { error: string } {
  const separator = value.indexOf('=');
  if (separator < 1 || separator === value.length - 1) {
    return { error: 'Context stop must use <model>=standard|max|default|<tokens>.' };
  }
  const label = value.slice(0, separator).trim();
  const target = label.startsWith('clodex:') ? label.slice('clodex:'.length) : label;
  const targetSeparator = target.indexOf(':');
  let providerId: string;
  let modelId: string;
  if (targetSeparator > 0 && targetSeparator < target.length - 1) {
    providerId = target.slice(0, targetSeparator).trim();
    modelId = target.slice(targetSeparator + 1).trim();
  } else {
    const alias = normalizeModelAliases(aliases).aliases
      .find(candidate => candidate.name === canonicalModelAliasName(label));
    if (!alias) {
      return { error: `No saved model alias named ${JSON.stringify(label)}.` };
    }
    ({ providerId, modelId } = alias);
  }
  const stop = parseContextStop(value.slice(separator + 1));
  if (isObject(stop)) return stop;
  return { providerId, modelId, label, stop };
}
