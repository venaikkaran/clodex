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

  it('applies managed remaps while an explicit native Anthropic model wins', () => {
    const baseEnv = { ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4-6' };
    const env = { ...baseEnv };
    applyBuiltinModelOverridesWithProvenance(
      env,
      { opus: 'saved-opus', haiku: 'saved-haiku' },
      baseEnv,
    );

    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('claude-opus-4-6');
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
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-4-5',
      [WRAPPER_INJECTED_BUILTINS_ENV]: 'haiku=%ZZ',
    };
    const env = { ...baseEnv };
    applyBuiltinModelOverridesWithProvenance(env, {}, baseEnv);

    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('claude-haiku-4-5');
    expect(env[WRAPPER_INJECTED_BUILTINS_ENV]).toBeUndefined();
  });

  it('rejects a hand-edited environment remap to an OpenAI alias', () => {
    const explicit = { ANTHROPIC_DEFAULT_SONNET_MODEL: 'sol' };
    expect(() => applyBuiltinModelOverridesWithProvenance(
      { ...explicit },
      {},
      explicit,
    )).toThrow(
      'ANTHROPIC_DEFAULT_SONNET_MODEL cannot route sonnet to "sol" in Claudex',
    );
  });

  it('marks a configured Sonnet remap without claiming an explicit native target', () => {
    const injected: NodeJS.ProcessEnv = {};
    applyBuiltinModelOverridesWithProvenance(injected, { sonnet: 'sol' }, {});
    expect(injected.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('sol');
    expect(injected[SONNET_DEFAULT_PROBE_MARKER_ENV]).toBe('sol');

    const explicit = { ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4-6' };
    const userEnv = { ...explicit };
    applyBuiltinModelOverridesWithProvenance(userEnv, { sonnet: 'sol' }, explicit);
    expect(userEnv.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('claude-sonnet-4-6');
    expect(userEnv[SONNET_DEFAULT_PROBE_MARKER_ENV]).toBeUndefined();
  });
});
