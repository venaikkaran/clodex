import { describe, expect, it } from 'bun:test';
import {
  extractBearerToken,
  isAllowedGatewayHost,
  isAuthorized,
  isDisallowedGatewayOrigin,
  isLoopbackBind,
  sanitizeCredential,
} from '../src/server/auth.js';

function request(headers: Record<string, string> = {}): Request {
  return new Request('http://localhost/test', { headers });
}

describe('server auth', () => {
  it('accepts every request when serverPassword is null', () => {
    expect(isAuthorized(request(), null)).toBe(true);
    expect(isAuthorized(request({ authorization: 'Bearer wrong' }), null)).toBe(true);
  });

  it('accepts a matching bearer token', () => {
    expect(isAuthorized(request({ authorization: 'Bearer secret' }), 'secret')).toBe(true);
  });

  it('accepts a matching x-api-key header', () => {
    expect(isAuthorized(request({ 'x-api-key': 'secret' }), 'secret')).toBe(true);
  });

  it('rejects missing and wrong passwords', () => {
    expect(isAuthorized(request(), 'secret')).toBe(false);
    expect(isAuthorized(request({ authorization: 'Bearer wrong' }), 'secret')).toBe(false);
    expect(isAuthorized(request({ 'x-api-key': 'wrong' }), 'secret')).toBe(false);
  });

  it('ignores pasted notes after a newline in gateway credentials', () => {
    expect(sanitizeCredential('secret\n\ncc-claw:notes')).toBe('secret');
    expect(extractBearerToken('Bearer secret\n\nFor laptop:notes')).toBe('secret');
    // Request() rejects multiline header values — router sanitizes before Headers; test logic via extractBearerToken.
    expect(isAuthorized(request({ authorization: 'Bearer secret' }), 'secret')).toBe(true);
  });
});

describe('loopback gateway guards', () => {
  it('recognizes loopback binds and Host headers', () => {
    expect(isLoopbackBind('127.0.0.1')).toBe(true);
    expect(isLoopbackBind('::1')).toBe(true);
    expect(isLoopbackBind('0.0.0.0')).toBe(false);
    for (const host of ['localhost', 'LocalHost:17645', '127.0.0.1:17645', '[::1]:17645']) {
      expect(isAllowedGatewayHost(host), host).toBe(true);
    }
    for (const host of ['attacker.example', '127.0.0.1.nip.io', 'evil@localhost', 'localhost/path']) {
      expect(isAllowedGatewayHost(host), host).toBe(false);
    }
  });

  it('allows only absent, loopback, or native app origins', () => {
    for (const origin of [undefined, 'http://localhost:17645', 'https://127.0.0.1', 'http://[::1]:17645', 'app://claude-desktop']) {
      expect(isDisallowedGatewayOrigin(origin), String(origin)).toBe(false);
    }
    for (const origin of ['', 'null', 'not a url', 'https://evil.example', 'chrome-extension://attack', 'http://evil@localhost', 'app://claude-desktop/path']) {
      expect(isDisallowedGatewayOrigin(origin), origin).toBe(true);
    }
  });
});
