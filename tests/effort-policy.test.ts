import { describe, expect, it, vi } from 'bun:test';
import {
  CANONICAL_EFFORT_LEVELS,
  DEFAULT_UNSUPPORTED_EFFORT_POLICY,
  EFFORT_RESOLUTION_HEADER,
  EffortResolutionError,
  MAX_EFFORT_RESOLUTION_WARNINGS,
  UNSUPPORTED_EFFORT_POLICIES,
  createEffortDiagnosticReporter,
  effortResolutionDiagnostic,
  resolveEffort,
  resolveRequestEffort,
} from '../src/models/effort-policy.js';
import { applyAnthropicRequestEffort } from '../src/models/anthropic-effort.js';
import type { ReasoningCapabilities } from '../src/provider-factory.js';
import type { UnsupportedEffortPolicy } from '../src/models/effort-policy.js';

function capabilities(levels: string[], defaultLevel = ''): ReasoningCapabilities {
  return {
    levels,
    defaultLevel,
    supportsSummaries: false,
    mode: levels.length > 0 ? 'controllable' : 'none',
    source: 'provider-rule',
    confidence: 'documented',
  };
}

const sparse = capabilities(['high', 'max']);

describe('effort policy', () => {
  it('uses the reviewed global vocabulary and policies', () => {
    expect(CANONICAL_EFFORT_LEVELS).toEqual([
      'off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max',
    ]);
    expect(UNSUPPORTED_EFFORT_POLICIES).toEqual(['provider-default', 'up', 'down', 'exact']);
    expect(DEFAULT_UNSUPPORTED_EFFORT_POLICY).toBe('provider-default');
  });

  it('rejects unknown effort without reflecting untrusted input', () => {
    const unsafe = 'private\r\nheader:' + 'x'.repeat(256);
    expect(() => resolveEffort(unsafe, sparse)).toThrow(
      `Unknown effort level. Expected one of: ${CANONICAL_EFFORT_LEVELS.join(', ')}.`,
    );
    try {
      resolveEffort(unsafe, sparse);
    } catch (error) {
      expect(String(error)).not.toContain('private');
    }
  });

  it('rejects malformed runtime policy and capability levels', () => {
    // SAFETY: Exercise runtime validation that callers can bypass after TypeScript erasure.
    const invalidPolicy = 'nearest' as UnsupportedEffortPolicy;
    try {
      resolveEffort('high', sparse, invalidPolicy);
      throw new Error('Expected invalid policy to be rejected');
    } catch (error) {
      if (!(error instanceof EffortResolutionError)) throw error;
      expect(error.statusCode).toBe(500);
      expect(error.message).toBe('Configured effort policy is invalid.');
      expect(error.message).not.toContain('nearest');
    }

    const levels = ['low', 'turbo'];
    try {
      resolveEffort('low', capabilities(levels), 'provider-default');
      throw new Error('Expected malformed capabilities to be rejected');
    } catch (error) {
      if (!(error instanceof EffortResolutionError)) throw error;
      expect(error.statusCode).toBe(500);
      expect(error.message).toBe(
        'Model effort capabilities contain a non-canonical level.',
      );
      expect(error.message).not.toContain('turbo');
    }
    expect(levels).toEqual(['low', 'turbo']);
  });

  it('omits, rounds, saturates, or rejects an unsupported level', () => {
    expect(resolveEffort('low', sparse, 'provider-default')).toEqual({
      requested: 'low',
      outcome: 'provider-default',
    });
    expect(resolveEffort('low', sparse, 'up')).toEqual({
      requested: 'low', resolved: 'high', outcome: 'rounded-up', saturated: false,
    });
    expect(resolveEffort('low', sparse, 'down')).toEqual({
      requested: 'low', resolved: 'high', outcome: 'rounded-down', saturated: true,
    });
    expect(() => resolveEffort('low', sparse, 'exact')).toThrow(EffortResolutionError);
    try {
      resolveEffort('low', sparse, 'exact');
    } catch (error) {
      // SAFETY: The assertion above verifies this branch is EffortResolutionError.
      expect((error as EffortResolutionError).statusCode).toBe(400);
    }
  });

  it('treats off and none as exact equivalents', () => {
    expect(resolveEffort('off', capabilities(['none', 'low']), 'exact')).toEqual({
      requested: 'off', resolved: 'none', outcome: 'exact',
    });
    expect(resolveEffort('none', capabilities(['off', 'low']), 'exact')).toEqual({
      requested: 'none', resolved: 'off', outcome: 'exact',
    });
  });

  it('omits effort for a target with no control under non-exact policies', () => {
    const body = {
      model: 'plain',
      output_config: { effort: 'high', format: 'json' },
      thinking: { type: 'enabled', budget_tokens: 2048 },
    };
    for (const policy of ['provider-default', 'up', 'down'] as const) {
      const resolution = resolveEffort('high', capabilities([]), policy);
      expect(resolution).toEqual({
        requested: 'high', outcome: 'no-effort-control',
      });
      expect(applyAnthropicRequestEffort(
        body,
        resolution,
        '@ai-sdk/anthropic',
        'plain',
      )).toEqual({
        model: 'plain',
        output_config: { format: 'json' },
        thinking: { type: 'enabled', budget_tokens: 2048 },
      });
    }
  });

  it('rejects a requested effort under exact when no supported levels are known', () => {
    expect(resolveRequestEffort(undefined, capabilities([]), 'exact')).toBeUndefined();
    expect(() => resolveEffort('high', capabilities([]), 'exact')).toThrow(
      'Effort "high" is not supported. Supported levels: none.',
    );
    try {
      resolveEffort('high', capabilities([]), 'exact');
    } catch (error) {
      if (!(error instanceof EffortResolutionError)) throw error;
      expect(error.statusCode).toBe(400);
    }
  });

  it('uses the final target default only when the request omits effort', () => {
    const target = capabilities(['low', 'high'], 'high');
    expect(resolveRequestEffort(undefined, target, 'provider-default', target.defaultLevel)?.resolved)
      .toBe('high');
    expect(resolveRequestEffort('low', target)?.resolved).toBe('low');
  });

  it('translates resolved effort to Anthropic thinking and keeps other output config', () => {
    const body = {
      model: 'claude',
      output_config: { effort: 'max', format: 'json' },
      thinking: { type: 'enabled', budget_tokens: 1024, display: 'omitted' as const },
    };
    const resolution = resolveEffort('max', capabilities(['low', 'medium', 'high']), 'down');
    expect(applyAnthropicRequestEffort(
      body,
      resolution,
      '@ai-sdk/anthropic',
      'claude-sonnet-4-6',
    )).toEqual({
      model: 'claude',
      output_config: { format: 'json', effort: 'high' },
      thinking: { type: 'adaptive', display: 'omitted' },
    });
    expect(body.output_config.effort).toBe('max');
  });

  it('preserves Claude Code thinking display updates when rewriting effort', () => {
    const body = {
      model: 'claude-sonnet-4-6',
      output_config: { effort: 'xhigh' },
      thinking: {
        type: 'adaptive',
        display: 'updates' as const,
        private_beta_field: { enabled: true },
      },
    };
    const resolution = resolveEffort('xhigh', capabilities(['low', 'medium', 'high']), 'down');
    expect(applyAnthropicRequestEffort(
      body,
      resolution,
      '@ai-sdk/anthropic',
      body.model,
    )).toEqual({
      model: body.model,
      output_config: { effort: 'high' },
      thinking: {
        type: 'adaptive',
        display: 'updates',
        private_beta_field: { enabled: true },
      },
    });
    expect(body.thinking.display).toBe('updates');
  });

  it('leaves an exact native effort request byte-shape unchanged', () => {
    const body = {
      model: 'claude-sonnet-4-6',
      output_config: { effort: 'high' },
      thinking: {
        type: 'adaptive',
        display: 'future-private-mode',
        private_beta_field: 17,
      },
    };
    expect(applyAnthropicRequestEffort(
      body,
      resolveEffort('high', capabilities(['low', 'medium', 'high'])),
      '@ai-sdk/anthropic',
      body.model,
    )).toBe(body);
  });

  it('removes only effort when provider-default handles off', () => {
    const resolution = resolveEffort(
      'off',
      capabilities(['low', 'medium', 'high']),
      'provider-default',
    );
    expect(applyAnthropicRequestEffort(
      {
        model: 'claude',
        output_config: { effort: 'off', format: 'json' },
        thinking: { type: 'enabled', budget_tokens: 1024 },
      },
      resolution,
      '@ai-sdk/anthropic',
      'claude-sonnet-4-6',
    )).toEqual({
      model: 'claude',
      output_config: { format: 'json' },
      thinking: { type: 'enabled', budget_tokens: 1024 },
    });
  });

  it('sends Opus 4.5 effort without changing manual thinking', () => {
    const body = {
      model: 'claude-opus-4-5',
      output_config: { effort: 'high', format: 'json' },
      thinking: { type: 'enabled', budget_tokens: 2048 },
    };
    expect(applyAnthropicRequestEffort(
      body,
      resolveEffort('high', capabilities(['low', 'medium', 'high'])),
      '@ai-sdk/anthropic',
      'claude-opus-4-5',
    )).toEqual(body);
  });

  it('keeps diagnostics short and limited to closed policy values', () => {
    const resolution = resolveEffort('low', sparse, 'up');
    const diagnostic = effortResolutionDiagnostic(resolution, sparse)!;
    expect(diagnostic).toBe(
      'requested=low resolved=high outcome=rounded-up supported=high|max',
    );
    expect(diagnostic.length).toBeLessThan(128);
  });

  it('caps local warnings while returning a bounded response diagnostic', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const warnings: string[] = [];
    const report = createEffortDiagnosticReporter(diagnostic => warnings.push(diagnostic));
    for (let index = 0; index <= MAX_EFFORT_RESOLUTION_WARNINGS; index += 1) {
      report(`requested=low resolved=high outcome=rounded-up supported=high|max-${index}`);
    }
    expect(warnings).toHaveLength(MAX_EFFORT_RESOLUTION_WARNINGS);
    expect(report('requested=low resolved=high outcome=rounded-up supported=high|max-final'))
      .toContain('resolved=high');
    expect(EFFORT_RESOLUTION_HEADER).toBe('x-clodex-effort-resolution');
    expect(stderr).toHaveBeenCalledTimes(MAX_EFFORT_RESOLUTION_WARNINGS);
    stderr.mockRestore();
  });
});
