import { describe, expect, it } from 'bun:test';
import {
  classifyAnthropicCapabilityEndpoint,
  classifyAnthropicDestination,
  normalizeBetaTokens,
  resolveCapabilityBetaTokens,
  resolveNativeIdentitySuppression,
  resolveOutboundBeta,
} from '../src/anthropic-beta-policy.js';

describe('negative-only Anthropic policy', () => {
  it('never turns destination or generic OAuth-like labels into native identity', () => {
    expect(resolveNativeIdentitySuppression('https://api.anthropic.com')).toEqual({
      reason: 'no-supported-native-credential-producer',
    });
    expect(resolveNativeIdentitySuppression('https://proxy.example')).toEqual({
      reason: 'destination-not-canonical-native',
    });
  });

  it.each([
    ['http://api.anthropic.com', 'non-https'],
    ['https://user@api.anthropic.com', 'userinfo'],
    ['https://api.anthropic.com.example', 'host-mismatch'],
    ['https://api.anthropic.com:8443', 'non-default-port'],
    ['https://api.anthropic.com/v1', 'non-root-path'],
    ['https://api.anthropic.com?x=1', 'query'],
    ['https://api.anthropic.com#x', 'fragment'],
  ])('classifies %s as a negative destination', (url, rejection) => {
    expect(classifyAnthropicDestination(url)).toEqual({ kind: 'other', rejection });
  });

  it('normalizes configured beta tokens without changing token bytes', () => {
    expect(normalizeBetaTokens(['Cfg-A, Cfg-B', 'Cfg-A', ''])).toEqual(['Cfg-A', 'Cfg-B']);
    expect(resolveOutboundBeta({
      'Anthropic-Beta': 'Cfg-A',
      'anthropic-beta': 'Cfg-B,Cfg-A',
    })).toEqual({ source: 'configured', value: 'Cfg-A,Cfg-B' });
  });

  it('recognizes only exact Anthropic Messages wire endpoints', () => {
    expect(classifyAnthropicCapabilityEndpoint('https://example.test/prefix/v1/messages')).toBe('messages');
    expect(classifyAnthropicCapabilityEndpoint('https://example.test/v1/messages/count_tokens')).toBe('count_tokens');
    expect(classifyAnthropicCapabilityEndpoint('https://example.test/v1/messages/extra')).toBeUndefined();
  });

  it('admits 1M only for the exact client token and an advertised 1M route', () => {
    const base = {
      url: 'https://example.test/v1/messages',
      body: { model: 'claude-sonnet-4-6', messages: [] },
      clientBeta: ['context-1m-2025-08-07'],
      requestedModelId: 'claude-sonnet-4-6[1m]',
      advertisedModelId: 'claude-sonnet-4-6[1m]',
      advertisedContextWindow: 1_000_000,
    };
    expect(resolveCapabilityBetaTokens(base)).toEqual(['context-1m-2025-08-07']);
    expect(resolveCapabilityBetaTokens({ ...base, requestedModelId: 'claude-sonnet-4-6' })).toEqual([]);
    expect(resolveCapabilityBetaTokens({ ...base, advertisedContextWindow: 200_000 })).toEqual([]);
    expect(resolveCapabilityBetaTokens({ ...base, clientBeta: ['Context-1m-2025-08-07'] })).toEqual([]);
  });

  it('admits tool-search betas only when the exact forwarded body proves use', () => {
    const base = {
      url: 'https://example.test/v1/messages/count_tokens',
      clientBeta: ['advanced-tool-use-2025-11-20', 'tool-search-tool-2025-10-19'],
      advertisedModelId: 'claude-sonnet-4-6',
    };
    expect(resolveCapabilityBetaTokens({
      ...base,
      body: { model: 'claude-sonnet-4-6', messages: [], tools: [{ type: 'tool_search_tool_regex_20251119', name: 'search' }] },
    })).toEqual(['advanced-tool-use-2025-11-20', 'tool-search-tool-2025-10-19']);
    expect(resolveCapabilityBetaTokens({
      ...base,
      body: { model: 'claude-sonnet-4-6', messages: [], tools: [{ name: 'ordinary', input_schema: {} }] },
    })).toEqual([]);
    expect(resolveCapabilityBetaTokens({
      ...base,
      url: 'https://example.test/v1/chat/completions',
      body: { model: 'claude-sonnet-4-6', messages: [], tools: [{ name: 'later', defer_loading: true }] },
    })).toEqual([]);
  });

  it('keeps configured tokens first and appends only proven capability tokens', () => {
    expect(resolveOutboundBeta(
      { 'anthropic-beta': 'configured-beta' },
      {
        url: 'https://example.test/v1/messages',
        body: { model: 'claude-sonnet-4-6', messages: [], tools: [{ name: 'later', defer_loading: true }] },
        clientBeta: ['advanced-tool-use-2025-11-20', 'untrusted-beta'],
        advertisedModelId: 'claude-sonnet-4-6',
      },
    )).toEqual({
      source: 'configured+capability',
      value: 'configured-beta,advanced-tool-use-2025-11-20',
    });
  });
});
