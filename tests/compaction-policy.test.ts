import { describe, expect, it } from 'bun:test';
import {
  COMPACTION_MODEL_IDS,
  isCompactionFallbackError,
  orderedNativeCompactionCandidates,
  resolveCompactionModel,
  resolveCompactionPolicy,
} from '../src/models/compaction-policy.js';

describe('compaction policy', () => {
  it('defines the fixed policy for every supported chat model', () => {
    expect(Object.fromEntries(Object.keys(COMPACTION_MODEL_IDS).map(model => [
      model,
      resolveCompactionPolicy(model),
    ]))).toEqual({
      sol: { readable: ['fable', 'opus', 'sonnet'], native: ['sol'] },
      terra: { readable: ['fable', 'opus', 'sonnet'], native: ['terra'] },
      luna: { readable: ['opus', 'sonnet'], native: ['luna'] },
      fable: { readable: ['fable', 'opus', 'sonnet'], native: ['sol', 'terra'] },
      opus: { readable: ['opus', 'sonnet'], native: ['sol', 'terra'] },
      sonnet: { readable: ['sonnet'], native: ['sol', 'terra', 'luna'] },
      haiku: { readable: ['sonnet'], native: ['sol', 'terra', 'luna'] },
    });
  });

  it('accepts exact aliases and concrete ids with safe client normalization', () => {
    for (const [model, modelId] of Object.entries(COMPACTION_MODEL_IDS)) {
      expect(resolveCompactionModel(` ${model.toUpperCase()} `)).toBe(model);
      expect(resolveCompactionModel(`${modelId.toUpperCase()}[1M]`)).toBe(model);
    }
  });

  it('recognizes the former Fable id when resuming an existing session', () => {
    expect(resolveCompactionModel('claude-fable-5[1m]')).toBe('fable');
  });

  it('fails closed for unknown, partial, stale, and provider-qualified ids', () => {
    for (const modelId of [
      '',
      'gpt-5.6',
      'gpt-5.6-sol-preview',
      'claude-opus-4-6-20260101',
      'clodex:openai-oauth:gpt-5.6-sol',
      'models/gpt-5.6-sol',
      'not-a-model',
    ]) {
      expect(resolveCompactionPolicy(modelId)).toBeUndefined();
    }
  });

  it('never selects Haiku as a compaction model', () => {
    for (const model of Object.keys(COMPACTION_MODEL_IDS)) {
      const policy = resolveCompactionPolicy(model)!;
      expect(policy.readable).not.toContain('haiku');
      expect(policy.native).not.toContain('haiku');
    }
  });

  it('keeps a native fallback sticky and restarts when a new policy excludes it', () => {
    expect(orderedNativeCompactionCandidates('sonnet', 'terra'))
      .toEqual(['terra', 'luna']);
    expect(orderedNativeCompactionCandidates('fable', 'terra'))
      .toEqual(['terra']);
    expect(orderedNativeCompactionCandidates('luna', 'terra'))
      .toEqual(['luna']);
    expect(orderedNativeCompactionCandidates('sol', 'terra'))
      .toEqual(['sol']);
    expect(orderedNativeCompactionCandidates('unknown')).toBeUndefined();
    expect(orderedNativeCompactionCandidates('fable', 'unknown')).toBeUndefined();
  });

  it('allows only typed model availability failures and denies contradictory terminal errors', () => {
    expect(isCompactionFallbackError(529, [undefined, 'overloaded_error'])).toBeTrue();
    expect(isCompactionFallbackError(404, ['model_not_found'])).toBeTrue();
    expect(isCompactionFallbackError(401, ['invalid_api_key', 'overloaded_error'])).toBeFalse();
    expect(isCompactionFallbackError(429, ['overloaded_error'])).toBeFalse();
    for (const statusCode of [413, 422, 499, 504]) {
      expect(isCompactionFallbackError(statusCode, ['model_unavailable'])).toBeFalse();
    }
    expect(isCompactionFallbackError(400, ['context_length_exceeded', 'model_unavailable']))
      .toBeFalse();
    expect(isCompactionFallbackError(500, [undefined])).toBeFalse();
  });
});
