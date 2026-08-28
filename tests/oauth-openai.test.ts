import { describe, it, expect, vi, beforeEach, afterEach } from 'bun:test';
import { createHash } from 'node:crypto';
import http from 'node:http';
import {
  buildOpenAiAuthorizeUrl,
  extractOpenAiAccountId,
  refreshOpenAiAccessToken,
  runOpenAiBrowserFlow,
  runOpenAiDeviceCodeFlow,
} from '../src/oauth/openai.js';
import { startCallbackServer } from '../src/oauth/callback-server.js';
import { asMocked, requireTcpAddress, type JsonObject } from './test-helpers.js';

function buildJwt(claims: JsonObject): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

function hitCallback(authorizeUrl: string, query: (state: string) => string): Promise<number> {
  const authorize = new URL(authorizeUrl);
  const redirect = new URL(authorize.searchParams.get('redirect_uri')!);
  const state = authorize.searchParams.get('state')!;
  return new Promise((resolve, reject) => {
    const request = http.get(
      `${redirect.origin}${redirect.pathname}?${query(state)}`,
      response => {
        const status = response.statusCode ?? 0;
        response.resume();
        response.once('end', () => resolve(status));
      },
    );
    request.once('error', reject);
  });
}

function getStatus(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = http.get(url, response => {
      const status = response.statusCode ?? 0;
      response.resume();
      response.once('end', () => resolve(status));
    });
    request.once('error', reject);
  });
}

describe('oauth/openai', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    global.fetch = vi.fn();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe('extractOpenAiAccountId', () => {
    it('returns undefined if no token provided', () => {
      expect(extractOpenAiAccountId({})).toBeUndefined();
    });

    it('extracts from chatgpt_account_id', () => {
      const token = buildJwt({ chatgpt_account_id: 'acc_123' });
      expect(extractOpenAiAccountId({ id_token: token, access_token: '' })).toBe('acc_123');
    });

    it('extracts from api.openai.com/auth', () => {
      const token = buildJwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acc_456' } });
      expect(extractOpenAiAccountId({ access_token: token })).toBe('acc_456');
    });

    it('extracts from organizations array', () => {
      const token = buildJwt({ organizations: [{ id: 'org_789' }] });
      expect(extractOpenAiAccountId({ id_token: token, access_token: '' })).toBe('org_789');
    });

    it('returns undefined for invalid JWT', () => {
      expect(extractOpenAiAccountId({ id_token: 'invalid.jwt.token' })).toBeUndefined();
      expect(extractOpenAiAccountId({ id_token: 'not-even-three-parts' })).toBeUndefined();
    });
  });

  describe('refreshOpenAiAccessToken', () => {
    it('returns tokens on success', async () => {
      // SAFETY: The test fixture defines the asserted runtime shape.
      asMocked(global.fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ access_token: 'new_token' }),
      } as Response);

      const res = await refreshOpenAiAccessToken('refresh_123');
      expect(res.access_token).toBe('new_token');
      expect(global.fetch).toHaveBeenCalledWith(
        'https://auth.openai.com/oauth/token',
        expect.objectContaining({ method: 'POST' }),
      );
    });

    it('throws on non-ok response', async () => {
      // SAFETY: The test fixture defines the asserted runtime shape.
      asMocked(global.fetch).mockResolvedValueOnce({
        ok: false,
        status: 401,
      } as Response);

      await expect(refreshOpenAiAccessToken('refresh_123')).rejects.toThrow(/OpenAI token refresh failed \(401\)/);
    });
  });

  describe('browser OAuth', () => {
    it('builds the registered PKCE authorize URL', () => {
      const url = new URL(buildOpenAiAuthorizeUrl('http://localhost:1455/auth/callback', 'challenge', 'state'));
      expect(url.origin).toBe('https://auth.openai.com');
      expect(url.searchParams.get('client_id')).toBe('app_EMoamEEZ73f0CkXaXp7hrann');
      expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:1455/auth/callback');
      expect(url.searchParams.get('code_challenge_method')).toBe('S256');
      expect(url.searchParams.get('state')).toBe('state');
    });

    it('rejects forged state, then exchanges the valid callback code', async () => {
      // SAFETY: The browser token exchange only reads the mocked response fields.
      asMocked(global.fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ access_token: 'browser_access' }),
      } as Response);

      let forgedStatus = 0;
      let seenAuthorizeUrl = '';
      const result = await runOpenAiBrowserFlow(({ url }) => {
        seenAuthorizeUrl = url;
        void hitCallback(url, () => 'code=forged&state=forged').then(status => {
          forgedStatus = status;
          return hitCallback(url, state => `code=valid&state=${encodeURIComponent(state)}`);
        });
      }, { ports: [0], timeoutMs: 2_000 });

      expect(forgedStatus).toBe(400);
      expect(result.tokens.access_token).toBe('browser_access');
      const [exchangeUrl, exchangeInit] = asMocked(global.fetch).mock.calls[0]!;
      expect(exchangeUrl).toBe('https://auth.openai.com/oauth/token');
      // SAFETY: fetch mock calls preserve the RequestInit passed by the token exchange.
      const body = new URLSearchParams(String((exchangeInit as RequestInit).body));
      expect(body.get('code')).toBe('valid');
      const verifier = body.get('code_verifier')!;
      expect(createHash('sha256').update(verifier).digest('base64url'))
        .toBe(new URL(seenAuthorizeUrl).searchParams.get('code_challenge'));
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('uses the next callback port and ignores requests to other paths', async () => {
      const occupied = http.createServer((_req, response) => response.end());
      await new Promise<void>(resolve => occupied.listen(0, '127.0.0.1', resolve));
      const occupiedPort = requireTcpAddress(occupied.address(), 'missing occupied address').port;
      const callback = await startCallbackServer({
        ports: [occupiedPort, 0],
        path: '/auth/callback',
        redirectHost: 'localhost',
        expectedState: 'expected',
      });

      try {
        expect(callback.port).not.toBe(occupiedPort);
        expect(await getStatus(`http://localhost:${callback.port}/wrong?code=ignored&state=expected`)).toBe(404);
        const completed = callback.waitForCallback(2_000);
        expect(await getStatus(`${callback.redirectUri}?code=valid&state=expected`)).toBe(200);
        expect(await completed).toEqual({ code: 'valid', state: 'expected' });
      } finally {
        callback.close();
        await new Promise<void>((resolve, reject) => occupied.close(error => error ? reject(error) : resolve()));
      }
    });

    it('reports that all callback ports are busy without assuming another sign-in caused it', async () => {
      const blockers = [http.createServer(), http.createServer()];
      try {
        await Promise.all(blockers.map(server => new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(0, '127.0.0.1', resolve);
        })));
        const ports = blockers.map(server => requireTcpAddress(
          server.address(),
          'missing blocker address',
        ).port);

        await expect(runOpenAiBrowserFlow(vi.fn(), { ports, timeoutMs: 200 }))
          .rejects.toThrowError(new Error(
            `Ports ${ports[0]} and ${ports[1]} are in use - browser sign-in needs one free. `
            + 'Check for another OpenAI sign-in (for example, `codex login`), or any other process '
            + 'holding them, then try again.',
          ));
      } finally {
        await Promise.all(blockers.map(server => new Promise<void>(resolve => {
          if (!server.listening) return resolve();
          server.close(() => resolve());
        })));
      }
    });

    it('reports provider denial and does not attempt a token exchange', async () => {
      await expect(runOpenAiBrowserFlow(({ url }) => {
        void hitCallback(url, state => `error=access_denied&state=${encodeURIComponent(state)}`);
      }, { ports: [0], timeoutMs: 2_000 })).rejects.toThrow(
        'OpenAI sign-in failed: access_denied',
      );
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('does not misreport a non-port listener failure as busy ports', async () => {
      await expect(runOpenAiBrowserFlow(vi.fn(), { ports: [-1], timeoutMs: 200 }))
        .rejects.toThrow(/Could not start the OAuth callback listener/);
    });

    it('times out if the browser never completes sign-in', async () => {
      await expect(runOpenAiBrowserFlow(vi.fn(), { ports: [0], timeoutMs: 20 }))
        .rejects.toThrow(/OAuth timeout/);
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('explains a timeout after ignoring a stale browser callback', async () => {
      let resolveCallback!: (status: number) => void;
      let rejectCallback!: (error: Error) => void;
      const callback = new Promise<number>((resolve, reject) => {
        resolveCallback = resolve;
        rejectCallback = reject;
      });
      const flow = runOpenAiBrowserFlow(({ url }) => {
        void hitCallback(url, () => 'code=stale&state=stale')
          .then(resolveCallback, rejectCallback);
      }, { ports: [0], timeoutMs: 50 });

      await expect(callback).resolves.toBe(400);
      await expect(flow).rejects.toThrow(/completed an older browser tab/);
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });

  describe('runOpenAiDeviceCodeFlow', () => {
    it('handles successful polling loop', async () => {
      // 1. Device initiation response
      // SAFETY: The test fixture defines the asserted runtime shape.
      asMocked(global.fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          device_auth_id: 'auth_id',
          user_code: 'user_code',
          interval: '1',
          expires_in: 60,
        }),
      } as Response);

      // 2. First polling attempt: authorization pending (403)
      // SAFETY: The test fixture defines the asserted runtime shape.
      asMocked(global.fetch).mockResolvedValueOnce({
        ok: false,
        status: 403,
      } as Response);

      // 3. Second polling attempt: user authorized (200 OK)
      // SAFETY: The test fixture defines the asserted runtime shape.
      asMocked(global.fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ authorization_code: 'auth_code', code_verifier: 'verifier' }),
      } as Response);

      // 4. Token exchange response
      // SAFETY: The test fixture defines the asserted runtime shape.
      asMocked(global.fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ access_token: 'final_access_token' }),
      } as Response);

      const onDeviceCode = vi.fn();
      const sleep = vi.fn().mockResolvedValue(undefined);
      let time = 1000;
      const now = vi.fn(() => time);

      const promise = runOpenAiDeviceCodeFlow(onDeviceCode, { sleep, now });
      
      // Advance time for the loop
      time = 2000;
      
      const result = await promise;

      expect(onDeviceCode).toHaveBeenCalledWith({
        url: 'https://auth.openai.com/codex/device',
        userCode: 'user_code',
      });
      expect(sleep).toHaveBeenCalledWith(expect.any(Number)); // Called after the 403
      expect(result.tokens.access_token).toBe('final_access_token');
    });

    it('throws if device initiation fails', async () => {
      // SAFETY: The test fixture defines the asserted runtime shape.
      asMocked(global.fetch).mockResolvedValueOnce({
        ok: false,
        status: 500,
      } as Response);

      await expect(runOpenAiDeviceCodeFlow(vi.fn())).rejects.toThrow('Failed to initiate OpenAI device authorization');
    });

    it('throws if polling hits an unexpected error (e.g. 500)', async () => {
      // 1. Device initiation
      // SAFETY: The test fixture defines the asserted runtime shape.
      asMocked(global.fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ device_auth_id: 'auth_id', user_code: 'user_code', interval: '1', expires_in: 60 }),
      } as Response);

      // 2. Polling fails with 500
      // SAFETY: The test fixture defines the asserted runtime shape.
      asMocked(global.fetch).mockResolvedValueOnce({
        ok: false,
        status: 500,
      } as Response);

      await expect(runOpenAiDeviceCodeFlow(vi.fn())).rejects.toThrow('OpenAI device authorization failed (500)');
    });

    it('throws if device authorization times out', async () => {
      // 1. Device initiation (succeeds)
      // SAFETY: The test fixture defines the asserted runtime shape.
      asMocked(global.fetch).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ device_auth_id: 'auth_id', user_code: 'user_code', interval: '1', expires_in: 0 }),
      } as Response);
      
      // 2. Polling loop (fails with 403 authorization pending, but we time out)
      // SAFETY: The test fixture defines the asserted runtime shape.
      asMocked(global.fetch).mockResolvedValue({
        ok: false,
        status: 403,
      } as Response);

      let time = 1000;
      const now = vi.fn(() => time);
      const sleep = vi.fn(async (ms) => {
        time += ms;
      });

      await expect(runOpenAiDeviceCodeFlow(vi.fn(), { sleep, now })).rejects.toThrow('OpenAI device authorization timed out');
    });
  });
});
