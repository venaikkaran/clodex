import { describe, expect, it } from 'bun:test';
import {
  isOpenAiCompactionCompatible,
  openAiCompactionCheckpointKeys,
} from '../src/oauth/responses-compaction-compatibility.js';

describe('isOpenAiCompactionCompatible', () => {
  const source = {
    accountId: 'account-a',
    endpoint: 'https://chatgpt.com/backend-api/codex',
    modelId: 'gpt-5.6-sol',
    resolvedEffort: 'high',
  };

  it('always requires the same account', () => {
    expect(isOpenAiCompactionCompatible(
      { ...source, compHash: 'family-56' },
      { ...source, accountId: 'account-b', compHash: 'family-56' },
    )).toBe(false);
    expect(isOpenAiCompactionCompatible(
      { ...source, accountId: '' },
      { ...source, accountId: '' },
    )).toBe(false);
  });

  it('always requires the same endpoint', () => {
    expect(isOpenAiCompactionCompatible(
      { ...source, compHash: 'family-56' },
      { ...source, endpoint: 'https://api.openai.com/v1', compHash: 'family-56' },
    )).toBe(false);
  });

  it('uses trusted hashes when both routes provide them', () => {
    expect(isOpenAiCompactionCompatible(
      { ...source, compHash: 'family-56' },
      { ...source, modelId: 'gpt-5.6-terra', resolvedEffort: 'xhigh', compHash: 'family-56' },
    )).toBe(true);
    expect(isOpenAiCompactionCompatible(
      { ...source, compHash: 'family-56' },
      { ...source, compHash: 'family-55' },
    )).toBe(false);
  });

  it('falls back to exact model and resolved effort', () => {
    expect(isOpenAiCompactionCompatible(source, { ...source })).toBe(true);
    expect(isOpenAiCompactionCompatible(source, { ...source, resolvedEffort: 'xhigh' })).toBe(false);
    expect(isOpenAiCompactionCompatible(
      { ...source, compHash: 'family-56' },
      { ...source },
    )).toBe(false);
  });

  it('builds every durable partition from the resolved route and Claude branch', () => {
    const keys = openAiCompactionCheckpointKeys(
      { ...source, compHash: 'family-56' },
      '11111111-1111-4111-8111-111111111111',
      'worker-1',
    );
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(3);
    expect(keys.every(key => /^[a-f0-9]{64}$/.test(key))).toBe(true);
    expect(openAiCompactionCheckpointKeys(
      { ...source, accountId: 'account-b', compHash: 'family-56' },
      '11111111-1111-4111-8111-111111111111',
      'worker-1',
    )).not.toEqual(keys);
  });
});
