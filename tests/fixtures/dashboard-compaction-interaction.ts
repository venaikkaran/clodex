import type { CompactionMode } from '../../src/compaction-mode.js';
import { mock } from 'bun:test';

Object.defineProperty(process.stdin, 'isTTY', { value: true });
Object.defineProperty(process.stdin, 'setRawMode', { value: () => undefined });
Object.defineProperty(process.stdout, 'isTTY', { value: true });

let mode: CompactionMode = 'hybrid';
const saves: CompactionMode[] = [];
const scenario = process.argv[2] ?? 'success';
const failSaves = scenario === 'failure';
let reloads = 0;
let logins = 0;

if (scenario === 'login') {
  mock.module(import.meta.resolve('../../src/daemon/account-command.js'), () => ({
    loginProviderAccount: async () => {
      logins += 1;
      return { id: 'account-1', email: 'dashboard@example.com', providerId: 'openai-oauth' };
    },
    logoutProviderAccount: async () => 'dashboard@example.com',
  }));
}

globalThis.fetch = async (input, init) => {
  // daemonControlRequest always calls fetch with an absolute URL string.
  const path = new URL(String(input)).pathname;
  const method = init?.method ?? 'GET';
  if (path === '/v1/compaction' && method === 'POST') {
    // SAFETY: This fixture only receives typed compaction requests from the dashboard.
    const next = JSON.parse(String(init?.body)) as { mode: CompactionMode };
    saves.push(next.mode);
    if (failSaves) return Response.json({ error: 'Test save failed' }, { status: 500 });
    mode = next.mode;
    return Response.json({ mode });
  }
  if (path === '/v1/compaction') return Response.json({ mode });
  if (path === '/v1/status') {
    return Response.json({
      running: true,
      ready: true,
      version: 'test',
      pid: 123,
      uptimeSeconds: 60,
      port: 17_647,
      websocket: {
        total: 0,
        open: 0,
        inFlight: 0,
        established: 0,
        nursery: 0,
        isolated: 0,
        partitions: 0,
        checkpoints: 0,
      },
      activeSessions: 0,
      sessions: [],
    });
  }
  if (path === '/v1/accounts') {
    return Response.json({ accounts: scenario === 'login' && reloads > 0 ? [{
      id: 'account-1',
      providerId: 'openai-oauth',
      name: 'OpenAI',
      email: 'dashboard@example.com',
      selected: true,
    }] : [] });
  }
  if (path === '/v1/diagnostics') return Response.json({ diagnostics: [], mode: 'error' });
  if (path === '/v1/secondwind') return Response.json({});
  if (path === '/v1/claude/models') {
    return Response.json({ models: [], effortPolicy: 'downgrade' });
  }
  return Response.json({ error: `Unexpected dashboard request: ${path}` }, { status: 500 });
};

const { runDashboard } = await import('../../src/ui/dashboard.js');
const exitCode = await runDashboard(async () => {
  reloads += 1;
  return true;
});
const result = scenario === 'login' ? { mode, saves, reloads, logins } : { mode, saves };
process.stderr.write(`DASHBOARD_RESULT ${JSON.stringify(result)}\n`);
process.exitCode = exitCode;
