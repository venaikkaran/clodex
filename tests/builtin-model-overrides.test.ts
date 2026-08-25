import { describe, expect, it } from 'bun:test';
import {
  applyBuiltinModelOverridesWithProvenance,
  routableBuiltinOverrides,
  SONNET_DEFAULT_PROBE_MARKER_ENV,
  WRAPPER_INJECTED_BUILTINS_ENV,
} from '../src/models/builtin-alias-env.js';

describe('built-in model overrides', () => {
  it('canonicalizes live overrides and preserves stale targets so they fail closed', () => {
    const warnings: string[] = [];
    const result = routableBuiltinOverrides(
      { sonnet: 'FAST', opus: 'missing', fable: 'clodex:test:large' },
      ['fast[1m]', 'clodex:test:large'],
      warning => warnings.push(warning),
      id => id.replace(/\[1m\]$/i, ''),
    );

    expect(result).toEqual({
      sonnet: 'fast[1m]',
      opus: 'missing',
      fable: 'clodex:test:large',
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('opus');
    expect(warnings[0]).toContain('requests will fail');
  });

  it('skips malformed saved overrides at daemon and server startup boundaries', () => {
    expect(routableBuiltinOverrides(
      { sonnet: 42, opus: false, haiku: null },
      ['fast'],
    )).toEqual({});
  });

  it('lets explicit user environment values win', () => {
    const baseEnv = { ANTHROPIC_DEFAULT_OPUS_MODEL: 'user-opus' };
    const env = { ...baseEnv };
    applyBuiltinModelOverridesWithProvenance(
      env,
      { opus: 'saved-opus', haiku: 'saved-haiku' },
      baseEnv,
    );

    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('user-opus');
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('saved-haiku');
    expect(env[WRAPPER_INJECTED_BUILTINS_ENV]).toBe('haiku=saved-haiku');
  });

  it('replaces its own inherited injection with the current snapshot', () => {
    const baseEnv = {
      ANTHROPIC_DEFAULT_FABLE_MODEL: 'old-route',
      [WRAPPER_INJECTED_BUILTINS_ENV]: 'fable=old-route',
    };
    const env = { ...baseEnv };
    applyBuiltinModelOverridesWithProvenance(env, { fable: 'new-route' }, baseEnv);

    expect(env.ANTHROPIC_DEFAULT_FABLE_MODEL).toBe('new-route');
    expect(env[WRAPPER_INJECTED_BUILTINS_ENV]).toBe('fable=new-route');
  });

  it('does not trust malformed provenance or erase a user value', () => {
    const baseEnv = {
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'user-haiku',
      [WRAPPER_INJECTED_BUILTINS_ENV]: 'haiku=%ZZ',
    };
    const env = { ...baseEnv };
    applyBuiltinModelOverridesWithProvenance(env, {}, baseEnv);

    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('user-haiku');
    expect(env[WRAPPER_INJECTED_BUILTINS_ENV]).toBeUndefined();
  });

  it('marks injected Sonnet without claiming a user-set Sonnet', () => {
    const injected: NodeJS.ProcessEnv = {};
    applyBuiltinModelOverridesWithProvenance(injected, { sonnet: 'fast' }, {});
    expect(injected[SONNET_DEFAULT_PROBE_MARKER_ENV]).toBe('fast');

    const explicit = { ANTHROPIC_DEFAULT_SONNET_MODEL: 'user-sonnet' };
    const userEnv = { ...explicit };
    applyBuiltinModelOverridesWithProvenance(userEnv, { sonnet: 'fast' }, explicit);
    expect(userEnv.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('user-sonnet');
    expect(userEnv[SONNET_DEFAULT_PROBE_MARKER_ENV]).toBeUndefined();
  });
});
