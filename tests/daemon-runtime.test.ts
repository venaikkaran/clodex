import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import {
  createDaemonRuntimeState,
  readDaemonRuntimeState,
  removeDaemonRuntimeState,
  writeDaemonRuntimeState,
} from '../src/daemon/runtime.js';
import { getDaemonRuntimePath } from '../src/config/paths.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('daemon runtime state', () => {
  it('round-trips an owner-only versioned readiness record', () => {
    const root = mkdtempSync(join(tmpdir(), 'clodex-daemon-runtime-'));
    roots.push(root);
    const env = { CLODEX_HOME: root };
    const state = createDaemonRuntimeState({
      pid: process.pid,
      bunPath: process.execPath,
      cliPath: '/tmp/clodex/cli.js',
      ready: true,
      port: 12346,
      controlSocketPath: '/tmp/clodex.sock',
      version: 'test',
      builtinModelOverrides: { sonnet: 'fast', fable: 'large' },
    });
    writeDaemonRuntimeState(state, env);
    expect(readDaemonRuntimeState(env)).toEqual(state);
    expect(state).toMatchObject({ protocolVersion: 5, mode: 'endpoint' });
    expect(statSync(getDaemonRuntimePath(env)).mode & 0o777).toBe(0o600);
    removeDaemonRuntimeState(state.instanceId, env);
    expect(readDaemonRuntimeState(env)).toBeNull();
  });

  it('reads protocol v4 as a legacy endpoint so the daemon can replace it', () => {
    const root = mkdtempSync(join(tmpdir(), 'clodex-daemon-runtime-v4-'));
    roots.push(root);
    const env = { CLODEX_HOME: root };
    const state = createDaemonRuntimeState({
      pid: process.pid,
      bunPath: process.execPath,
      cliPath: '/tmp/clodex/cli.js',
      ready: true,
      port: 12346,
      controlSocketPath: '/tmp/clodex.sock',
      version: 'test',
    });
    writeFileSync(getDaemonRuntimePath(env), JSON.stringify({
      ...state,
      protocolVersion: 4,
      mode: undefined,
    }));

    expect(readDaemonRuntimeState(env)).toMatchObject({
      protocolVersion: 4,
      mode: 'endpoint',
    });
  });

  it('requires a CA path for a protocol v5 proxy runtime', () => {
    expect(() => createDaemonRuntimeState({
      pid: process.pid,
      bunPath: process.execPath,
      cliPath: '/tmp/clodex/cli.js',
      ready: true,
      mode: 'proxy',
      port: 12346,
      controlSocketPath: '/tmp/clodex.sock',
      version: 'test',
    })).toThrow('Proxy daemon runtime requires caPath');
  });

  it('round-trips the protocol v5 proxy mode and CA path', () => {
    const root = mkdtempSync(join(tmpdir(), 'clodex-daemon-runtime-proxy-'));
    roots.push(root);
    const env = { CLODEX_HOME: root };
    const state = createDaemonRuntimeState({
      pid: process.pid,
      bunPath: process.execPath,
      cliPath: '/tmp/clodex/cli.js',
      ready: true,
      mode: 'proxy',
      caPath: '/tmp/clodex-ca.pem',
      port: 12346,
      controlSocketPath: '/tmp/clodex.sock',
      version: 'test',
    });

    writeDaemonRuntimeState(state, env);
    expect(readDaemonRuntimeState(env)).toEqual(state);
  });
});
