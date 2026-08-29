import { describe, expect, it } from 'bun:test';
import { isOpenAiCompactionCompatible } from '../src/oauth/responses-compaction-compatibility.js';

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
});
