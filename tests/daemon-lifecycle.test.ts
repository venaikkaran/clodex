import { describe, expect, it, vi } from 'bun:test';
import { VERSION } from '../src/constants.js';
import {
  restartDaemonIfRunning,
  type RestartDaemonDependencies,
} from '../src/daemon/index.js';
import { createDaemonRuntimeState } from '../src/daemon/runtime.js';

const cliPath = '/tmp/clodex/cli.js';

function runtime(instanceId: string, pid: number) {
  return {
    ...createDaemonRuntimeState({
      pid,
      bunPath: process.execPath,
      cliPath,
      ready: true,
      port: 17647,
      controlSocketPath: '/tmp/clodex.sock',
      version: VERSION,
    }),
    instanceId,
  };
}

describe('daemon lifecycle', () => {
  it('does not restart a stopped daemon', async () => {
    const request = vi.fn(async () => {});
    const dependencies: RestartDaemonDependencies = {
      readRuntime: () => runtime('stopped', 41),
      isAlive: () => false,
      request,
    };

    expect(await restartDaemonIfRunning(cliPath, 0, dependencies)).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it('rejects a fallback that returns the same daemon instance', async () => {
    const previous = runtime('same', 42);
    await expect(restartDaemonIfRunning(cliPath, 0, {
      readRuntime: () => previous,
      isAlive: () => true,
      request: async () => {},
      ensureRunning: async () => previous,
    })).rejects.toThrow('restart did not replace instance same');
  });

  it('rejects a stopped replacement returned by fallback startup', async () => {
    const previous = runtime('old', 43);
    const stopped = runtime('stopped-replacement', 44);
    await expect(restartDaemonIfRunning(cliPath, 0, {
      readRuntime: () => previous,
      isAlive: pid => pid === previous.pid,
      request: async () => {},
      ensureRunning: async () => stopped,
    })).rejects.toThrow('restart did not replace instance old');
  });

  it('accepts a live replacement instance after fallback startup', async () => {
    const previous = runtime('old', 45);
    const replacement = runtime('new', 46);
    expect(await restartDaemonIfRunning(cliPath, 0, {
      readRuntime: () => previous,
      isAlive: () => true,
      request: async () => {},
      ensureRunning: async () => replacement,
    })).toBe(true);
  });
});
