import type { DiagnosticRecord, DiagnosticValue } from '../observability/trace-log.js';
import { isObject, isString } from '../runtime/type-guards.js';

export const PROXY_ENV_VARS = [
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'https_proxy',
  'http_proxy',
] as const;

export const CHILD_NETWORK_ENV_VARS = [
  ...PROXY_ENV_VARS,
  'NO_PROXY',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
] as const;

export const NETWORK_ENV_CONTRACT_VAR = 'CLAUDE_CODE_CLODEX_NETWORK_ENV';

type ChildNetworkEnvVar = typeof CHILD_NETWORK_ENV_VARS[number];
type NetworkEnvValue = string | null;

interface NetworkEnvContract {
  version: 1;
  original: Partial<Record<ChildNetworkEnvVar, NetworkEnvValue>>;
  injected: Partial<Record<ChildNetworkEnvVar, NetworkEnvValue>>;
}

function networkEnvValue(env: NodeJS.ProcessEnv, name: ChildNetworkEnvVar): NetworkEnvValue {
  return env[name] ?? null;
}

function toDiagnosticRecord(value: DiagnosticValue): DiagnosticRecord | undefined {
  if (!value || !isObject(value) || Array.isArray(value)) return undefined;
  return Object.fromEntries(Object.entries(value));
}

function parseNetworkValueRecord(value: DiagnosticValue): Partial<Record<ChildNetworkEnvVar, NetworkEnvValue>> | undefined {
  const record = toDiagnosticRecord(value);
  if (!record) return undefined;
  const parsed: Partial<Record<ChildNetworkEnvVar, NetworkEnvValue>> = {};
  for (const [key, entry] of Object.entries(record)) {
    const allowed = CHILD_NETWORK_ENV_VARS.find(name => name === key);
    if (!allowed || (!isString(entry) && entry !== null)) return undefined;
    parsed[allowed] = entry;
  }
  return parsed;
}

function parseNetworkEnvContract(value: string | undefined): NetworkEnvContract | undefined {
  if (value === undefined) return undefined;
  try {
    const parsed: DiagnosticValue = JSON.parse(value);
    const candidate = toDiagnosticRecord(parsed);
    if (!candidate) return undefined;
    const original = parseNetworkValueRecord(candidate.original);
    const injected = parseNetworkValueRecord(candidate.injected);
    if (candidate.version !== 1
      || !original
      || !injected
      || !Object.keys(original).every(key => key in injected)
      || !Object.keys(injected).every(key => key in original)) {
      return undefined;
    }
    return { version: 1, original, injected };
  } catch {
    return undefined;
  }
}

export function networkEnvBaseline(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  // Bun's process.env proxy may omit variables assigned after startup from enumeration.
  for (const name of CHILD_NETWORK_ENV_VARS) {
    if (baseEnv[name] !== undefined) env[name] = baseEnv[name];
  }
  const contract = parseNetworkEnvContract(baseEnv[NETWORK_ENV_CONTRACT_VAR]);
  delete env[NETWORK_ENV_CONTRACT_VAR];
  if (!contract) return env;

  for (const name of CHILD_NETWORK_ENV_VARS) {
    if (!(name in contract.original) || !(name in contract.injected)) continue;
    if (networkEnvValue(baseEnv, name) !== contract.injected[name]) continue;
    const original = contract.original[name] ?? null;
    if (original === null) delete env[name];
    else env[name] = original;
  }
  return env;
}

export function recordNetworkEnvMutation(
  baseline: NodeJS.ProcessEnv,
  injectedEnv: NodeJS.ProcessEnv,
): void {
  const original: NetworkEnvContract['original'] = {};
  const injected: NetworkEnvContract['injected'] = {};
  for (const name of CHILD_NETWORK_ENV_VARS) {
    const before = networkEnvValue(baseline, name);
    const after = networkEnvValue(injectedEnv, name);
    if (before === after) continue;
    original[name] = before;
    injected[name] = after;
  }
  if (Object.keys(original).length === 0) {
    delete injectedEnv[NETWORK_ENV_CONTRACT_VAR];
    return;
  }
  injectedEnv[NETWORK_ENV_CONTRACT_VAR] = JSON.stringify({
    version: 1,
    original,
    injected,
  } satisfies NetworkEnvContract);
}
