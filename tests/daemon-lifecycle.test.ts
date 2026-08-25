import { describe, expect, it, vi } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VERSION } from '../src/constants.js';
import {
  ensureDaemonRunning,
  restartDaemonIfRunning,
  type RestartDaemonDependencies,
} from '../src/daemon/index.js';
import {
  createDaemonRuntimeState,
  writeDaemonRuntimeState,
} from '../src/daemon/runtime.js';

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
  it('starts exactly one daemon for concurrent cold-start callers', async () => {
    const root = mkdtempSync(join(tmpdir(), 'clodex-daemon-lock-'));
    const previousHome = process.env['CLODEX_HOME'];
    process.env['CLODEX_HOME'] = root;
    const socketPath = join(root, 'clodex.sock');
    let launches = 0;
    let server: ReturnType<typeof Bun.serve> | undefined;

    try {
      const startDaemon = async () => {
        launches += 1;
        await Bun.sleep(25);
        server = Bun.serve({
          unix: socketPath,
          fetch() {
            return Response.json({ ready: true });
          },
        });
        writeDaemonRuntimeState(createDaemonRuntimeState({
          pid: process.pid,
          bunPath: process.execPath,
          cliPath,
          ready: true,
          port: 17647,
          controlSocketPath: socketPath,
          version: VERSION,
        }));
      };

      const [first, second] = await Promise.all([
        ensureDaemonRunning(cliPath, 500, { startDaemon }),
        ensureDaemonRunning(cliPath, 500, { startDaemon }),
      ]);
      expect(launches).toBe(1);
      expect(first.instanceId).toBe(second.instanceId);
    } finally {
      server?.stop(true);
      if (previousHome === undefined) delete process.env['CLODEX_HOME'];
      else process.env['CLODEX_HOME'] = previousHome;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('joins an in-progress daemon cold start instead of stopping it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'clodex-daemon-start-'));
    const previousHome = process.env['CLODEX_HOME'];
    process.env['CLODEX_HOME'] = root;
    const socketPath = join(root, 'control.sock');
    const starting = createDaemonRuntimeState({
      pid: process.pid,
      bunPath: process.execPath,
      cliPath,
      ready: false,
      port: 17647,
      controlSocketPath: socketPath,
      version: VERSION,
    });
    writeDaemonRuntimeState(starting);

    let healthRequests = 0;
    let stopRequests = 0;
    const server = Bun.serve({
      unix: socketPath,
      fetch(request) {
        const pathname = new URL(request.url).pathname;
        if (pathname === '/v1/health') {
          healthRequests += 1;
          writeDaemonRuntimeState({ ...starting, ready: true });
          return Response.json({ ready: true });
        }
        if (pathname === '/v1/service/stop') stopRequests += 1;
        return Response.json({});
      },
    });

    try {
      const [first, second] = await Promise.all([
        ensureDaemonRunning(cliPath, 500),
        ensureDaemonRunning(cliPath, 500),
      ]);
      expect(first.ready).toBe(true);
      expect(second.ready).toBe(true);
      expect(healthRequests).toBe(2);
      expect(stopRequests).toBe(0);
    } finally {
      server.stop(true);
      if (previousHome === undefined) delete process.env['CLODEX_HOME'];
      else process.env['CLODEX_HOME'] = previousHome;
      rmSync(root, { recursive: true, force: true });
    }
  });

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

  it('keeps waiting for the supervised replacement after the old pid exits', async () => {
    const previous = runtime('old', 47);
    const replacement = runtime('new', 48);
    let healthRequests = 0;
    let oldAliveChecks = 0;
    const ensureRunning = vi.fn(async () => replacement);

    expect(await restartDaemonIfRunning(cliPath, 500, {
      readRuntime: () => healthRequests > 1 ? replacement : previous,
      isAlive: pid => pid === replacement.pid || oldAliveChecks++ === 0,
      request: async path => {
        if (path !== '/v1/health') return;
        healthRequests += 1;
        if (healthRequests === 1) throw new Error('replacement is still starting');
      },
      ensureRunning,
    })).toBe(true);
    expect(healthRequests).toBe(2);
    expect(ensureRunning).not.toHaveBeenCalled();
  });
});
