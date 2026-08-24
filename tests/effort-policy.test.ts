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

  it('omits effort for a target with no control under every policy', () => {
    const body = { model: 'plain', output_config: { effort: 'high', format: 'json' } };
    for (const policy of UNSUPPORTED_EFFORT_POLICIES) {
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
        model: 'plain', output_config: { format: 'json' },
      });
    }
  });

  it('uses the final target default only when the request omits effort', () => {
    const target = capabilities(['low', 'high'], 'high');
    expect(resolveRequestEffort(undefined, target, 'provider-default', target.defaultLevel)?.resolved)
      .toBe('high');
    expect(resolveRequestEffort('low', target)?.resolved).toBe('low');
  });

  it('translates resolved effort to Anthropic thinking and keeps other output config', () => {
    const body = { model: 'claude', output_config: { effort: 'max', format: 'json' } };
    const resolution = resolveEffort('max', capabilities(['low', 'medium', 'high']), 'down');
    expect(applyAnthropicRequestEffort(
      body,
      resolution,
      '@ai-sdk/anthropic',
      'claude-sonnet-4-6',
    )).toEqual({
      model: 'claude',
      output_config: { format: 'json' },
      thinking: { type: 'adaptive', effort: 'high' },
    });
    expect(body.output_config.effort).toBe('max');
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
