import http from 'node:http';
import { listenTcpServer, waitForTcpListener } from '../transport/listener-ready.js';

interface CallbackParams {
  code: string;
  state: string;
  error?: string;
}

export interface CallbackServerOptions {
  ports?: readonly number[];
  path: string;
  redirectHost: 'localhost' | '127.0.0.1';
  expectedState?: string;
}

export interface CallbackServer {
  port: number;
  redirectUri: string;
  waitForCallback(timeoutMs?: number): Promise<CallbackParams>;
  close(): void;
}

const SUCCESS_HTML = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Signed in</title></head>
<body style="font-family:system-ui;display:flex;justify-content:center;align-items:center;height:100vh;margin:0">
<div style="text-align:center;padding:2rem"><h1>Signed in</h1><p>You can close this tab and return to the terminal.</p></div>
</body></html>`;

const FAILURE_HTML = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Sign-in failed</title></head>
<body style="font-family:system-ui;display:flex;justify-content:center;align-items:center;height:100vh;margin:0">
<div style="text-align:center;padding:2rem"><h1>Sign-in failed</h1><p>Return to the terminal for details.</p></div>
</body></html>`;

const LOOPBACK_PROBE_TIMEOUT_MS = 250;

async function isLoopbackPortTaken(port: number): Promise<boolean> {
  const probes = await Promise.all(['127.0.0.1', '::1'].map(host =>
    waitForTcpListener(host, port, LOOPBACK_PROBE_TIMEOUT_MS).catch(() => false),
  ));
  return probes.some(Boolean);
}

export async function startCallbackServer(options: CallbackServerOptions): Promise<CallbackServer> {
  let codeResolve: ((params: CallbackParams) => void) | undefined;
  let codeReject: ((error: Error) => void) | undefined;
  let buffered: CallbackParams | undefined;
  let ignoredStateMismatchCount = 0;

  const { path, redirectHost } = options;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== path) {
      res.writeHead(404);
      res.end();
      return;
    }
    const code = url.searchParams.get('code') ?? '';
    const state = url.searchParams.get('state') ?? '';
    const error = url.searchParams.get('error') ?? '';
    if (options.expectedState !== undefined && state !== options.expectedState) {
      ignoredStateMismatchCount++;
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Invalid OAuth state');
      return;
    }
    const params: CallbackParams = { code, state, error: error || undefined };
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(error || !code ? FAILURE_HTML : SUCCESS_HTML);
    if (codeResolve) codeResolve(params);
    else buffered ??= params;
  });

  const ports = options.ports?.length ? options.ports : [0];
  let address: Awaited<ReturnType<typeof listenTcpServer>> | undefined;
  let lastError: Error | undefined;
  for (const port of ports) {
    if (port !== 0 && redirectHost === 'localhost' && await isLoopbackPortTaken(port)) {
      const busy: NodeJS.ErrnoException = new Error(`listen EADDRINUSE: address already in use localhost:${port}`);
      busy.code = 'EADDRINUSE';
      lastError = busy;
      continue;
    }
    try {
      address = await listenTcpServer(server, port, redirectHost);
      break;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
    }
  }
  if (!address) throw lastError ?? new Error('OAuth callback server could not bind');

  return {
    port: address.port,
    redirectUri: `http://${redirectHost}:${address.port}${path}`,
    waitForCallback(timeoutMs = 300_000) {
      return new Promise<CallbackParams>((resolve, reject) => {
        if (buffered) {
          resolve(buffered);
          buffered = undefined;
          return;
        }
        const timer = setTimeout(() => reject(new Error(
          ignoredStateMismatchCount > 0
            ? `OAuth timeout - ignored ${ignoredStateMismatchCount} callback(s) carrying a different sign-in state; `
              + 'you probably completed an older browser tab. Run the command again and use the newest tab.'
            : 'OAuth timeout - browser closed without completing sign-in',
        )), timeoutMs);
        codeResolve = params => {
          clearTimeout(timer);
          resolve(params);
        };
        codeReject = error => {
          clearTimeout(timer);
          reject(error);
        };
      });
    },
    close() {
      server.close();
      codeReject?.(new Error('Server closed'));
    },
  };
}
