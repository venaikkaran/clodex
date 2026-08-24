import { describe, expect, it } from 'bun:test';
import {
  NETWORK_ENV_CONTRACT_VAR,
  networkEnvBaseline,
  recordNetworkEnvMutation,
} from '../src/environment/network-env.js';
import { buildHttpProxyChildEnv } from '../src/environment/child-env.js';

describe('child network environment contract', () => {
  it('restores only values that still equal the Clodex injection', () => {
    const baseline: NodeJS.ProcessEnv = {
      HTTPS_PROXY: 'http://corp:8080',
      NO_PROXY: 'internal.example',
    };
    const injected: NodeJS.ProcessEnv = {
      ...baseline,
      HTTPS_PROXY: 'http://127.0.0.1:17645',
      HTTP_PROXY: 'http://127.0.0.1:17645',
      NO_PROXY: 'localhost',
    };
    recordNetworkEnvMutation(baseline, injected);

    const restored = networkEnvBaseline({
      ...injected,
      NO_PROXY: 'settings.example',
    });

    expect(restored['HTTPS_PROXY']).toBe('http://corp:8080');
    expect(restored['HTTP_PROXY']).toBeUndefined();
    expect(restored['NO_PROXY']).toBe('settings.example');
    expect(restored[NETWORK_ENV_CONTRACT_VAR]).toBeUndefined();
  });

  it('does not re-inject an inherited Clodex proxy as the child baseline', () => {
    const original: NodeJS.ProcessEnv = {
      HTTPS_PROXY: 'http://corp:8080',
      NO_PROXY: 'internal.example',
    };
    const parent = buildHttpProxyChildEnv(18181, '/tmp/parent-ca.pem', original);
    const child = buildHttpProxyChildEnv(19191, '/tmp/child-ca.pem', parent);
    const restored = networkEnvBaseline(child);

    expect(restored['HTTPS_PROXY']).toBe('http://corp:8080');
    expect(restored['HTTP_PROXY']).toBeUndefined();
    expect(restored['NO_PROXY']).toBe('internal.example');
    expect(restored['NODE_EXTRA_CA_CERTS']).toBeUndefined();
  });
});
