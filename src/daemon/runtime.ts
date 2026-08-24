import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { getDaemonRuntimePath } from '../config/paths.js';
import type { BuiltinModelOverrides } from '../types.js';
import {
  isBoolean,
  isNumber,
  isObject,
  isString,
} from '../runtime/type-guards.js';

export const DAEMON_PROTOCOL_VERSION = 5;

export interface DaemonRuntimeState {
  protocolVersion: number;
  instanceId: string;
  pid: number;
  bunPath: string;
  cliPath: string;
  startedAt: string;
  ready: boolean;
  mode: 'endpoint' | 'proxy';
  port: number;
  /** Required by proxy-mode daemons so Claude Code can trust the local MITM certificate. */
  caPath?: string;
  controlSocketPath: string;
  version: string;
  builtinModelOverrides?: BuiltinModelOverrides;
}

interface HomeEnv {
  [name: string]: string | undefined;
  HOME?: string;
  CLODEX_HOME?: string;
  USERPROFILE?: string;
}

function parseState(value: Partial<DaemonRuntimeState> | null): DaemonRuntimeState | null {
  if (!isObject(value) || Array.isArray(value)) return null;
  if (
    (value.protocolVersion !== 4 && value.protocolVersion !== DAEMON_PROTOCOL_VERSION)
    || !isString(value.instanceId)
    || value.instanceId.length === 0
    || !isNumber(value.pid)
    || !Number.isInteger(value.pid)
    || value.pid <= 0
    || !isString(value.bunPath)
    || value.bunPath.length === 0
    || !isString(value.cliPath)
    || value.cliPath.length === 0
    || !isString(value.startedAt)
    || !isBoolean(value.ready)
    || !isNumber(value.port)
    || !Number.isInteger(value.port)
    || value.port <= 0
    || value.port > 65_535
    || !isString(value.controlSocketPath)
    || value.controlSocketPath.length === 0
    || !isString(value.version)
    || !validBuiltinModelOverrides(value.builtinModelOverrides)
  ) return null;
  const common = {
    protocolVersion: value.protocolVersion,
    instanceId: value.instanceId,
    pid: value.pid,
    bunPath: value.bunPath,
    cliPath: value.cliPath,
    startedAt: value.startedAt,
    ready: value.ready,
    port: value.port,
    controlSocketPath: value.controlSocketPath,
    version: value.version,
    ...(value.builtinModelOverrides && {
      builtinModelOverrides: value.builtinModelOverrides,
    }),
  };
  if (value.protocolVersion === 4) {
    return { ...common, mode: 'endpoint' };
  }
  if (value.mode !== 'endpoint' && value.mode !== 'proxy') return null;
  if (value.mode === 'proxy' && (!isString(value.caPath) || !value.caPath.trim())) {
    return null;
  }
  if (value.mode === 'endpoint' && value.caPath !== undefined) return null;
  return {
    ...common,
    mode: value.mode,
    ...(value.mode === 'proxy' && { caPath: value.caPath }),
  };
}

function validBuiltinModelOverrides<Value>(value: Value): boolean {
  if (value === undefined) return true;
  if (!isObject(value) || Array.isArray(value)) return false;
  return Object.entries(value).every(([alias, target]) =>
    ['sonnet', 'opus', 'haiku', 'fable'].includes(alias)
    && isString(target)
    && target.trim().length > 0,
  );
}

export function createDaemonRuntimeState(
  values: Omit<DaemonRuntimeState, 'protocolVersion' | 'instanceId' | 'startedAt' | 'mode'>
    & { mode?: DaemonRuntimeState['mode'] },
): DaemonRuntimeState {
  const mode = values.mode ?? 'endpoint';
  if (mode === 'proxy' && !values.caPath?.trim()) {
    throw new Error('Proxy daemon runtime requires caPath');
  }
  if (mode === 'endpoint' && values.caPath !== undefined) {
    throw new Error('Endpoint daemon runtime cannot publish caPath');
  }
  return {
    protocolVersion: DAEMON_PROTOCOL_VERSION,
    instanceId: randomUUID(),
    startedAt: new Date().toISOString(),
    ...values,
    mode,
  };
}

export function readDaemonRuntimeState(env: HomeEnv = process.env): DaemonRuntimeState | null {
  try {
    // SAFETY: parseState validates every field before use.
    const parsed = JSON.parse(
      readFileSync(getDaemonRuntimePath(env), 'utf8'),
    ) as Partial<DaemonRuntimeState> | null;
    return parseState(parsed);
  } catch {
    return null;
  }
}

export function writeDaemonRuntimeState(
  state: DaemonRuntimeState,
  env: HomeEnv = process.env,
): void {
  const path = getDaemonRuntimePath(env);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

export function removeDaemonRuntimeState(
  instanceId?: string,
  env: HomeEnv = process.env,
): void {
  const path = getDaemonRuntimePath(env);
  if (instanceId) {
    const current = readDaemonRuntimeState(env);
    if (current && current.instanceId !== instanceId) return;
  }
  rmSync(path, { force: true });
}
