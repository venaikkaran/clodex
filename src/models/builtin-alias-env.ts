import type { BuiltinAliasName, BuiltinModelOverrides } from '../types.js';
import type { JsonObject } from '../oauth/responses-websocket/types.js';
import { isObject, isString } from '../runtime/type-guards.js';
import { isNativeClaudeModelName } from './aliases.js';

const BUILTIN_ALIASES = ['sonnet', 'opus', 'haiku', 'fable'] as const;

const BUILTIN_ALIAS_ENV = {
  sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
  haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  fable: 'ANTHROPIC_DEFAULT_FABLE_MODEL',
} as const satisfies Record<BuiltinAliasName, string>;

export const WRAPPER_INJECTED_BUILTINS_ENV = 'CLODEX_INJECTED_BUILTINS';
export const SONNET_DEFAULT_PROBE_MARKER_ENV = 'CLAUDE_CODE_3P_PROBE_WROTE_SONNET_DEFAULT';

function applyBuiltinModelOverrides(
  env: NodeJS.ProcessEnv,
  overrides: BuiltinModelOverrides | undefined,
  explicit: NodeJS.ProcessEnv,
): void {
  for (const alias of BUILTIN_ALIASES) {
    const envName = BUILTIN_ALIAS_ENV[alias];
    const value = explicit[envName] ?? overrides?.[alias];
    if (isString(value) && value.trim()) env[envName] = value.trim();
  }
}

function isRecord<Value>(value: Value): value is Value & JsonObject {
  return isObject(value) && !Array.isArray(value);
}

export function routableBuiltinOverrides<Value>(
  overrides: Value,
  routableNames: Iterable<string>,
  warn?: (message: string) => void,
  normalizeId: (id: string) => string = id => id,
): BuiltinModelOverrides {
  const routable = new Map<string, string>();
  for (const name of routableNames) {
    const trimmed = name.trim();
    if (trimmed) routable.set(normalizeId(trimmed).toLowerCase(), trimmed);
  }

  const result: BuiltinModelOverrides = {};
  for (const alias of BUILTIN_ALIASES) {
    const target = isRecord(overrides) ? overrides[alias] : undefined;
    const trimmed = isString(target) ? target.trim() : '';
    const canonical = trimmed ? routable.get(normalizeId(trimmed).toLowerCase()) : undefined;
    if (canonical !== undefined) result[alias] = canonical;
    else if (trimmed) {
      result[alias] = trimmed;
      warn?.(
        `Built-in remap ${alias} -> ${trimmed} is not routable by this server; requests will fail until the route is restored or the remap is removed.`,
      );
    }
  }
  return result;
}

function inheritedInjections(baseEnv: NodeJS.ProcessEnv): Map<string, string | null> {
  const result = new Map<string, string | null>();
  for (const entry of (baseEnv[WRAPPER_INJECTED_BUILTINS_ENV] ?? '').split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const separator = trimmed.indexOf('=');
    if (separator === -1) {
      result.set(trimmed, null);
      continue;
    }
    try {
      result.set(trimmed.slice(0, separator), decodeURIComponent(trimmed.slice(separator + 1)));
    } catch {
      // A malformed provenance entry owns nothing.
    }
  }
  return result;
}

function isBuiltinAliasName(value: string): value is BuiltinAliasName {
  return value === 'sonnet' || value === 'opus' || value === 'haiku' || value === 'fable';
}

function stillOurs(baseEnv: NodeJS.ProcessEnv, envName: string, recorded: string | null): boolean {
  return recorded === null || baseEnv[envName] === recorded;
}

export function clearInheritedBuiltinOverrides(
  env: NodeJS.ProcessEnv,
  baseEnv: NodeJS.ProcessEnv,
): void {
  for (const [alias, recorded] of inheritedInjections(baseEnv)) {
    if (!isBuiltinAliasName(alias)) continue;
    const envName = BUILTIN_ALIAS_ENV[alias];
    if (alias === 'sonnet') {
      const marker = baseEnv[SONNET_DEFAULT_PROBE_MARKER_ENV];
      const markerIsOurs = recorded === null
        ? marker !== undefined && marker === baseEnv[envName]
        : marker === recorded;
      if (markerIsOurs) delete env[SONNET_DEFAULT_PROBE_MARKER_ENV];
    }
    if (stillOurs(baseEnv, envName, recorded)) delete env[envName];
  }
  delete env[WRAPPER_INJECTED_BUILTINS_ENV];
}

export function applyBuiltinModelOverridesWithProvenance(
  env: NodeJS.ProcessEnv,
  overrides: BuiltinModelOverrides | undefined,
  baseEnv: NodeJS.ProcessEnv,
): void {
  const explicit = { ...baseEnv };
  for (const [alias, recorded] of inheritedInjections(baseEnv)) {
    if (!isBuiltinAliasName(alias)) continue;
    const envName = BUILTIN_ALIAS_ENV[alias];
    if (stillOurs(baseEnv, envName, recorded)) delete explicit[envName];
  }

  clearInheritedBuiltinOverrides(env, baseEnv);
  for (const alias of BUILTIN_ALIASES) {
    const envName = BUILTIN_ALIAS_ENV[alias];
    const target = explicit[envName]?.trim();
    if (target && !isNativeClaudeModelName(target)) {
      throw new Error(
        `${envName} cannot route ${alias} to ${JSON.stringify(target)} in Claudex. `
        + 'Only a built-in remap saved by Clodex may target a Clodex route; configure it with `clodex models`.',
      );
    }
  }

  applyBuiltinModelOverrides(env, overrides, explicit);
  const injectedAliases = BUILTIN_ALIASES.filter(alias => {
    const envName = BUILTIN_ALIAS_ENV[alias];
    return explicit[envName] === undefined
      && env[envName] !== undefined
      && overrides?.[alias]?.trim();
  });
  const injected = injectedAliases.map(alias => {
    const envName = BUILTIN_ALIAS_ENV[alias];
    return `${alias}=${encodeURIComponent(env[envName] ?? '')}`;
  });
  if (injected.length) env[WRAPPER_INJECTED_BUILTINS_ENV] = injected.join(',');
  else delete env[WRAPPER_INJECTED_BUILTINS_ENV];

  if (injectedAliases.includes('sonnet')) {
    env[SONNET_DEFAULT_PROBE_MARKER_ENV] = env[BUILTIN_ALIAS_ENV.sonnet];
  }
}
