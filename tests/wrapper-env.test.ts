import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  computeWrapperEnv,
  addGatewayNoProxyBypass,
  applyClaudeStreamIdleTimeout,
  CLAUDE_STREAM_IDLE_TIMEOUT_MS,
  LAUNCH_TICKET_HEADER,
  NATIVE_CONTEXT_HEADER,
  setAnthropicCustomHeader,
  wrapperRequiresServer,
} from '../src/runtime/wrapper-env.js';
import {
  readLiveServerRuntimeState,
  registerServerRuntimeState,
  type ServerRuntimeState,
} from '../src/runtime/server-runtime.js';
import { UPSTREAM_MAX_RETRIES_HEADER } from '../src/transport/upstream-retry.js';

const baseEnv: NodeJS.ProcessEnv = {
  PATH: '/usr/bin',
  ANTHROPIC_BASE_URL: 'https://corp.example/anthropic',
  HTTPS_PROXY: 'http://corp-proxy:8080',
  https_proxy: 'http://corp-proxy:8080',
  HOME: '/Users/someone',
};

describe('computeWrapperEnv', () => {
  it('proxy-mode server: injects proxy vars + CA and removes ANTHROPIC_BASE_URL', () => {
    const state: ServerRuntimeState = {
      mode: 'proxy',
      port: 17645,
      pid: process.pid,
      caPath: '/home/u/.clodex/http-proxy/clodex-ca.pem',
      startedAt: '2026-07-20T00:00:00.000Z',
    };

    const env = computeWrapperEnv({
      ...baseEnv,
      CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
    }, state);

    expect(env['ANTHROPIC_BASE_URL']).toBeUndefined();
    for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) {
      expect(env[name]).toBe('http://127.0.0.1:17645');
    }
    expect(env['NODE_EXTRA_CA_CERTS']).toBe('/home/u/.clodex/http-proxy/clodex-ca.pem');
    expect(env['PATH']).toBe('/usr/bin');
    expect(env['CLAUDE_STREAM_IDLE_TIMEOUT_MS']).toBe(String(CLAUDE_STREAM_IDLE_TIMEOUT_MS));
    expect(env['CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK']).toBe('1');
    expect(env['CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS']).toBeUndefined();
    expect(env['CLODEX_CLAUDE_FAST_MODE']).toBe('1');
    expect(env['CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK']).toBe('1');
    expect(env['ANTHROPIC_DEFAULT_FABLE_MODEL']).toBeUndefined();
  });

  it('proxy-mode server removes Anthropic bypasses while preserving unrelated hosts', () => {
    const state: ServerRuntimeState = {
      mode: 'proxy',
      port: 17645,
      pid: process.pid,
      caPath: '/home/u/.clodex/http-proxy/clodex-ca.pem',
      startedAt: '2026-07-20T00:00:00.000Z',
    };
    const env = computeWrapperEnv({
      ...baseEnv,
      NO_PROXY: 'localhost,api.anthropic.com,.anthropic.com,.internal.example,*',
    }, state);

    expect(env['NO_PROXY']).toBe('localhost,.internal.example');
    expect(env['no_proxy']).toBe('localhost,.internal.example');
  });

  it('merges uppercase and lowercase bypass lists before filtering', () => {
    const state: ServerRuntimeState = {
      mode: 'proxy',
      port: 17645,
      pid: process.pid,
      caPath: '/home/u/.clodex/http-proxy/clodex-ca.pem',
      startedAt: '2026-07-20T00:00:00.000Z',
    };
    const env = computeWrapperEnv({
      ...baseEnv,
      NO_PROXY: 'localhost,api.anthropic.com',
      no_proxy: 'corp.internal,.anthropic.com',
    }, state);

    expect(env['NO_PROXY']).toBe('localhost,corp.internal');
    expect(env['no_proxy']).toBe('localhost,corp.internal');
  });

  it('endpoint-mode server preserves corporate proxy traffic but bypasses its local gateway', () => {
    const state: ServerRuntimeState = {
      mode: 'endpoint',
      port: 4242,
      pid: process.pid,
      startedAt: '2026-07-20T00:00:00.000Z',
    };

    const env = computeWrapperEnv(baseEnv, state);

    expect(env['ANTHROPIC_BASE_URL']).toBe('http://127.0.0.1:4242');
    expect(env['ANTHROPIC_API_KEY']).toBeUndefined();
    expect(env['CLAUDE_STREAM_IDLE_TIMEOUT_MS']).toBe(String(CLAUDE_STREAM_IDLE_TIMEOUT_MS));
    expect(env['CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK']).toBe('1');
    expect(env['CLODEX_CLAUDE_FAST_MODE']).toBe('1');
    expect(env['CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK']).toBe('1');
    expect(env['HTTPS_PROXY']).toBe('http://corp-proxy:8080');
    expect(env['https_proxy']).toBe('http://corp-proxy:8080');
    expect(env['NO_PROXY']?.split(',')).toEqual(expect.arrayContaining(['localhost', '127.0.0.1', '::1']));
    expect(env['no_proxy']).toBe(env['NO_PROXY']);
    expect(env['ANTHROPIC_DEFAULT_FABLE_MODEL']).toBe('claude-fable-5-1[1m]');
  });

  it('applies the server remap snapshot while an explicit native Claude target wins', () => {
    const state: ServerRuntimeState = {
      mode: 'endpoint',
      port: 4242,
      pid: process.pid,
      builtinModelOverrides: { sonnet: 'saved-fast', fable: 'saved-large' },
      startedAt: '2026-07-20T00:00:00.000Z',
    };
    const env = computeWrapperEnv({
      ...baseEnv,
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4-6',
    }, state);

    expect(env['ANTHROPIC_DEFAULT_SONNET_MODEL']).toBe('claude-sonnet-4-6');
    expect(env['ANTHROPIC_DEFAULT_FABLE_MODEL']).toBe('saved-large');
    expect(env['CLODEX_INJECTED_BUILTINS']).toBe('fable=saved-large');
  });

  it('keeps an explicit endpoint Fable target authoritative', () => {
    const env = computeWrapperEnv({
      ...baseEnv,
      ANTHROPIC_DEFAULT_FABLE_MODEL: 'claude-fable-5',
    }, {
      mode: 'endpoint',
      port: 4242,
      pid: process.pid,
      startedAt: '2026-07-20T00:00:00.000Z',
    });

    expect(env['ANTHROPIC_DEFAULT_FABLE_MODEL']).toBe('claude-fable-5');
    expect(env['CLODEX_INJECTED_BUILTINS']).toBeUndefined();
  });

  it('clears its stale inherited remaps when no server is live', () => {
    const env = computeWrapperEnv({
      ...baseEnv,
      ANTHROPIC_DEFAULT_FABLE_MODEL: 'old-route',
      CLODEX_INJECTED_BUILTINS: 'fable=old-route',
    }, null);
    expect(env['ANTHROPIC_DEFAULT_FABLE_MODEL']).toBeUndefined();
    expect(env['CLODEX_INJECTED_BUILTINS']).toBeUndefined();
  });

  it('sets or clears native context ownership from server discovery', () => {
    const owned = computeWrapperEnv(baseEnv, {
      mode: 'endpoint',
      port: 4242,
      pid: process.pid,
      nativeContextOwner: true,
      nativeContextToken: 'native-context-token-1234567890abcdef',
      startedAt: '2026-07-20T00:00:00.000Z',
    });
    const unowned = computeWrapperEnv({
      ...baseEnv,
      CLODEX_NATIVE_CONTEXT_OWNER: '1',
    }, {
      mode: 'proxy',
      port: 17645,
      pid: process.pid,
      caPath: '/home/u/.clodex/http-proxy/clodex-ca.pem',
      nativeContextOwner: false,
      startedAt: '2026-07-20T00:00:00.000Z',
    });

    expect(owned['CLODEX_NATIVE_CONTEXT_OWNER']).toBe('1');
    expect(owned['ANTHROPIC_CUSTOM_HEADERS']).toBe(
      `${NATIVE_CONTEXT_HEADER}: native-context-token-1234567890abcdef`,
    );
    expect(unowned['CLODEX_NATIVE_CONTEXT_OWNER']).toBeUndefined();
  });

  it('carries native ownership from the validated session mode into subagents', () => {
    const state: ServerRuntimeState = {
      mode: 'proxy',
      port: 17645,
      pid: process.pid,
      caPath: '/home/u/.clodex/http-proxy/clodex-ca.pem',
      startedAt: '2026-07-20T00:00:00.000Z',
    };
    for (const mode of ['portable', 'hybrid', 'openai-locked'] as const) {
      const env = computeWrapperEnv({
        ...baseEnv,
        CLODEX_COMPACTION_MODE: mode,
        CLODEX_NATIVE_CONTEXT_OWNER: 'stale',
      }, state);
      expect(env['CLODEX_NATIVE_CONTEXT_OWNER']).toBe(
        mode === 'openai-locked' ? '1' : undefined,
      );
    }
  });

  it('treats a legacy runtime record without ownership as unowned', () => {
    const env = computeWrapperEnv({
      ...baseEnv,
      CLODEX_NATIVE_CONTEXT_OWNER: '1',
    }, {
      mode: 'endpoint',
      port: 4242,
      pid: process.pid,
      startedAt: '2026-07-20T00:00:00.000Z',
    });

    expect(env['CLODEX_NATIVE_CONTEXT_OWNER']).toBeUndefined();
  });

  it('preserves a larger Claude stream idle timeout', () => {
    const state: ServerRuntimeState = {
      mode: 'endpoint',
      port: 4242,
      pid: process.pid,
      startedAt: '2026-07-20T00:00:00.000Z',
    };
    const env = computeWrapperEnv({
      ...baseEnv,
      CLAUDE_STREAM_IDLE_TIMEOUT_MS: String(20 * 60_000),
    }, state);

    expect(env['CLAUDE_STREAM_IDLE_TIMEOUT_MS']).toBe(String(20 * 60_000));
  });

  it('raises a shorter Claude stream idle timeout to fifteen minutes', () => {
    const state: ServerRuntimeState = {
      mode: 'endpoint',
      port: 4242,
      pid: process.pid,
      startedAt: '2026-07-20T00:00:00.000Z',
    };
    const env = computeWrapperEnv({
      ...baseEnv,
      CLAUDE_STREAM_IDLE_TIMEOUT_MS: String(5 * 60_000),
    }, state);

    expect(env['CLAUDE_STREAM_IDLE_TIMEOUT_MS']).toBe(String(15 * 60_000));
  });

  it('endpoint-mode daemon preserves Claude credentials and carries the account ticket separately', () => {
    const state: ServerRuntimeState = {
      mode: 'endpoint',
      port: 17647,
      pid: process.pid,
      startedAt: '2026-07-20T00:00:00.000Z',
    };

    const env = computeWrapperEnv({
      ...baseEnv,
      ANTHROPIC_API_KEY: 'user-anthropic-key',
      ANTHROPIC_AUTH_TOKEN: 'user-anthropic-oauth',
      ANTHROPIC_CUSTOM_HEADERS: [
        'x-existing: retained',
        `${LAUNCH_TICKET_HEADER}: stale-ticket`,
      ].join('\n'),
    }, state, 'new-ticket.part-two');

    expect(env['ANTHROPIC_API_KEY']).toBe('user-anthropic-key');
    expect(env['ANTHROPIC_AUTH_TOKEN']).toBe('user-anthropic-oauth');
    expect(env['CLODEX_LAUNCH_TICKET']).toBe('new-ticket.part-two');
    expect(env['ANTHROPIC_CUSTOM_HEADERS']).toBe([
      'x-existing: retained',
      `${LAUNCH_TICKET_HEADER}: new-ticket.part-two`,
    ].join('\n'));
  });

  it('removes a stale launch-ticket header when endpoint mode has no ticket', () => {
    const state: ServerRuntimeState = {
      mode: 'endpoint',
      port: 4242,
      pid: process.pid,
      startedAt: '2026-07-20T00:00:00.000Z',
    };

    const env = computeWrapperEnv({
      ...baseEnv,
      ANTHROPIC_CUSTOM_HEADERS: `${LAUNCH_TICKET_HEADER}: stale-ticket`,
    }, state);

    expect(env['ANTHROPIC_CUSTOM_HEADERS']).toBeUndefined();
  });

  it('carries each launch retry opt-out to the daemon and removes a stale value otherwise', () => {
    const state: ServerRuntimeState = {
      mode: 'proxy',
      port: 17645,
      pid: process.pid,
      caPath: '/home/u/.clodex/http-proxy/clodex-ca.pem',
      startedAt: '2026-07-20T00:00:00.000Z',
    };
    for (const name of ['CLAUDE_CODE_MAX_RETRIES', 'CLODEX_UPSTREAM_MAX_RETRIES']) {
      const env = computeWrapperEnv({
        ...baseEnv,
        [name]: ' 0 ',
        ANTHROPIC_CUSTOM_HEADERS: `x-existing: retained\n${UPSTREAM_MAX_RETRIES_HEADER}: stale`,
      }, state);
      expect(env['ANTHROPIC_CUSTOM_HEADERS']).toBe(
        `x-existing: retained\n${UPSTREAM_MAX_RETRIES_HEADER}: 0`,
      );
    }

    const enabled = computeWrapperEnv({
      ...baseEnv,
      CLAUDE_CODE_MAX_RETRIES: '1',
      CLODEX_UPSTREAM_MAX_RETRIES: '2',
      ANTHROPIC_CUSTOM_HEADERS: `x-existing: retained\n${UPSTREAM_MAX_RETRIES_HEADER}: 0`,
    }, state);
    expect(enabled['ANTHROPIC_CUSTOM_HEADERS']).toBe('x-existing: retained');
  });

  it('rejects newline injection in custom header values', () => {
    const env = { ...baseEnv };
    expect(() => setAnthropicCustomHeader(
      env,
      LAUNCH_TICKET_HEADER,
      'ticket\nx-injected: unsafe',
    )).toThrow(`Invalid ${LAUNCH_TICKET_HEADER} header value`);
  });

  it('no live server: returns the env untouched without mutating the input', () => {
    const env = computeWrapperEnv(baseEnv, null);

    expect(env).toEqual(baseEnv);
    expect(env).not.toBe(baseEnv);
  });

  it('stale-pid server state resolves to null and leaves the env untouched', () => {
    const tempHome = mkdtempSync(join(tmpdir(), 'clodex-wrapper-test-'));
    try {
      const homeEnv = { CLODEX_HOME: join(tempHome, 'app-home') };
      registerServerRuntimeState({
        mode: 'proxy',
        port: 17645,
        pid: 999999,
        caPath: '/tmp/ca.pem',
        startedAt: '2026-07-20T00:00:00.000Z',
      }, homeEnv, { isAlive: () => true });

      const state = readLiveServerRuntimeState(homeEnv, { isAlive: () => false });
      const env = computeWrapperEnv(baseEnv, state);

      expect(state).toBeNull();
      expect(env).toEqual(baseEnv);
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it('requires a live server only when explicitly enabled', () => {
    expect(wrapperRequiresServer({})).toBe(false);
    expect(wrapperRequiresServer({ CLODEX_REQUIRE_SERVER: '0' })).toBe(false);
    expect(wrapperRequiresServer({ CLODEX_REQUIRE_SERVER: '1' })).toBe(true);
  });
});

describe('addGatewayNoProxyBypass', () => {
  it('preserves effective entries, supports all loopback addresses, and sets both casings', () => {
    const env: NodeJS.ProcessEnv = {
      HTTP_PROXY: 'http://corp:3128',
      NO_PROXY: 'ignored.upper',
      no_proxy: 'internal.corp,*',
    };
    addGatewayNoProxyBypass(env, 'http://127.1.2.3:17645');
    expect(env['NO_PROXY']?.split(',')).toEqual(expect.arrayContaining([
      'internal.corp', '*', 'localhost', '127.0.0.1', '::1', '127.1.2.3',
    ]));
    expect(env['NO_PROXY']).not.toContain('ignored.upper');
    expect(env['no_proxy']).toBe(env['NO_PROXY']);
  });

  it('does not bypass remote gateways and preserves a sole wildcard', () => {
    const remote: NodeJS.ProcessEnv = { HTTPS_PROXY: 'http://corp:3128' };
    addGatewayNoProxyBypass(remote, 'https://api.anthropic.com');
    expect(remote['NO_PROXY']).toBeUndefined();
    const wildcard: NodeJS.ProcessEnv = { HTTPS_PROXY: 'http://corp:3128', NO_PROXY: '*' };
    addGatewayNoProxyBypass(wildcard, 'http://localhost:17645');
    expect(wildcard['NO_PROXY']).toBe('*');
  });
});

describe('applyClaudeStreamIdleTimeout', () => {
  it('changes only Claude Code stream-idle behavior', () => {
    const env: NodeJS.ProcessEnv = {
      MODEL_STREAM_IDLE_TIMEOUT_MS: 'custom-provider-value',
      CLAUDE_CODE_USER_DIALOG_TIMEOUT_MS: 'custom-dialog-value',
    };

    applyClaudeStreamIdleTimeout(env);

    expect(env).toEqual({
      MODEL_STREAM_IDLE_TIMEOUT_MS: 'custom-provider-value',
      CLAUDE_CODE_USER_DIALOG_TIMEOUT_MS: 'custom-dialog-value',
      CLAUDE_STREAM_IDLE_TIMEOUT_MS: String(15 * 60_000),
    });
  });
});
