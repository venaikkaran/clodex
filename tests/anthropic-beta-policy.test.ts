import { describe, expect, it } from 'bun:test';
import {
  ANTHROPIC_COMPACTION_BETA,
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

  it.each([
    [[null]],
    [{}],
  ])('drops tool-search betas for malformed tools %j without throwing', tools => {
    expect(resolveCapabilityBetaTokens({
      url: 'https://example.test/v1/messages',
      clientBeta: ['advanced-tool-use-2025-11-20'],
      advertisedModelId: 'claude-sonnet-4-6',
      body: {
        model: 'claude-sonnet-4-6',
        messages: [],
        // SAFETY: Malformed wire input deliberately violates the static request type.
        tools: tools as never,
      },
    })).toEqual([]);
  });

  it.each([
    [{ type: 'clear_thinking_20251015', keep: { type: 'thinking_turns', value: 2 } }],
    [{ type: 'clear_thinking_20251015', keep: 'all' }],
    [{
      type: 'clear_tool_uses_20250919',
      trigger: { type: 'input_tokens', value: 100_000 },
      keep: { type: 'tool_uses', value: 3 },
      clear_at_least: { type: 'input_tokens', value: 5_000 },
      clear_tool_inputs: true,
      exclude_tools: ['important'],
    }],
  ])('admits context management for a strictly valid %j edit', edit => {
    expect(resolveCapabilityBetaTokens({
      url: 'https://example.test/v1/messages/count_tokens',
      clientBeta: ['context-management-2025-06-27'],
      advertisedModelId: 'claude-sonnet-4-6',
      body: {
        model: 'claude-sonnet-4-6',
        messages: [],
        context_management: { edits: [edit] },
      },
    })).toEqual(['context-management-2025-06-27']);
  });

  it.each([
    undefined,
    { edits: [] },
    { edits: [{ type: 'compact_20260112' }] },
    { edits: [{ type: 'clear_thinking_20251015' }, { type: 'compact_20260112' }] },
    { edits: [{ type: 'clear_thinking_20251015', keep: { type: 'thinking_turns', value: Infinity } }] },
    { edits: [{ type: 'clear_thinking_20251015', keep: { type: 'thinking_turns', value: 1.5 } }] },
    { edits: [{ type: 'clear_tool_uses_20250919', trigger: { type: 'input_tokens', value: 'many' } }] },
    { edits: [{ type: 'clear_tool_uses_20250919', authorization: 'unexpected' }] },
  ])('drops context management for the unsupported shape %j', contextManagement => {
    expect(resolveCapabilityBetaTokens({
      url: 'https://example.test/v1/messages',
      clientBeta: ['context-management-2025-06-27'],
      advertisedModelId: 'claude-sonnet-4-6',
      body: {
        model: 'claude-sonnet-4-6',
        messages: [],
        context_management: contextManagement,
      },
    })).toEqual([]);
  });

  it('admits server compaction only for its documented edit shape', () => {
    const base = {
      url: 'https://example.test/v1/messages',
      clientBeta: [ANTHROPIC_COMPACTION_BETA],
      advertisedModelId: 'claude-fable-5',
      body: {
        model: 'claude-fable-5',
        messages: [],
        context_management: {
          edits: [{
            type: 'compact_20260112',
            trigger: { type: 'input_tokens', value: 50_000 },
            pause_after_compaction: true,
          }],
        },
      },
    };
    expect(resolveCapabilityBetaTokens(base)).toEqual([ANTHROPIC_COMPACTION_BETA]);
    expect(resolveCapabilityBetaTokens({
      ...base,
      body: {
        model: 'claude-fable-5',
        messages: [{
          role: 'assistant' as const,
          content: [{ type: 'compaction', content: 'durable summary', encrypted_content: 'opaque' }],
        }],
      },
    })).toEqual([ANTHROPIC_COMPACTION_BETA]);
    expect(resolveCapabilityBetaTokens({
      ...base,
      body: {
        model: 'claude-fable-5',
        messages: [{ role: 'assistant' as const, content: [{ type: 'compaction', content: null }] }],
      },
    })).toEqual([]);
    expect(resolveCapabilityBetaTokens({
      ...base,
      body: {
        ...base.body,
        context_management: {
          edits: [{ type: 'compact_20260112', trigger: { type: 'input_tokens', value: 49_999 } }],
        },
      },
    })).toEqual([]);
    expect(resolveCapabilityBetaTokens({
      ...base,
      body: {
        ...base.body,
        context_management: { edits: [{ type: 'compact_20260112', pause_after_compaction: 'yes' }] },
      },
    })).toEqual([]);
    expect(resolveCapabilityBetaTokens({
      ...base,
      body: {
        ...base.body,
        context_management: { edits: [
          { type: 'clear_thinking_20251015', keep: 'all' },
          { type: 'compact_20260112' },
        ] },
      },
    })).toEqual([]);
    expect(resolveCapabilityBetaTokens({
      ...base,
      body: {
        ...base.body,
        messages: [{
          role: 'assistant' as const,
          content: [{ type: 'compaction', content: 'durable summary' }],
        }],
        context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] },
      },
    })).toEqual([]);
  });

  it('admits interleaved thinking only for enabled safe-budget thinking with tools', () => {
    const base = {
      url: 'https://example.test/v1/messages',
      clientBeta: ['interleaved-thinking-2025-05-14'],
      advertisedModelId: 'claude-sonnet-4-6',
      body: {
        model: 'claude-sonnet-4-6',
        messages: [],
        thinking: { type: 'enabled', budget_tokens: 8_000 },
        tools: [{ name: 'Read', input_schema: {} }],
      },
    };
    expect(resolveCapabilityBetaTokens(base)).toEqual(['interleaved-thinking-2025-05-14']);
    expect(resolveCapabilityBetaTokens({
      ...base,
      body: {
        ...base.body,
        // SAFETY: Anthropic server tools use a discriminator instead of a client-tool name.
        tools: [{ type: 'web_search_20250305' }] as never,
      },
    })).toEqual(['interleaved-thinking-2025-05-14']);
    expect(resolveCapabilityBetaTokens({ ...base, body: { ...base.body, tools: [] } })).toEqual([]);
    expect(resolveCapabilityBetaTokens({
      ...base,
      body: { ...base.body, thinking: { type: 'enabled', budget_tokens: 0 } },
    })).toEqual([]);
    expect(resolveCapabilityBetaTokens({
      ...base,
      body: { ...base.body, thinking: { type: 'enabled', budget_tokens: 1_023 } },
    })).toEqual([]);
    expect(resolveCapabilityBetaTokens({
      ...base,
      body: { ...base.body, thinking: { type: 'enabled', budget_tokens: 1_024.5 } },
    })).toEqual([]);
    expect(resolveCapabilityBetaTokens({
      ...base,
      body: { ...base.body, thinking: { type: 'enabled', budget_tokens: Infinity } },
    })).toEqual([]);
    expect(resolveCapabilityBetaTokens({
      ...base,
      body: { ...base.body, thinking: { type: 'disabled', budget_tokens: 8_000 } },
    })).toEqual([]);
    expect(resolveCapabilityBetaTokens({
      ...base,
      clientBeta: ['Interleaved-Thinking-2025-05-14'],
    })).toEqual([]);
    expect(resolveCapabilityBetaTokens({
      ...base,
      body: { ...base.body, tools: /* SAFETY: Malformed wire input violates the static type. */ [null] as never },
    })).toEqual([]);
    for (const tools of [[{}], [{ name: '' }], [{ name: '   ' }]]) {
      expect(resolveCapabilityBetaTokens({
        ...base,
        body: { ...base.body, tools: /* SAFETY: Malformed wire input violates the static type. */ tools as never },
      })).toEqual([]);
    }
  });

  it('keeps the new request betas on Anthropic endpoints only', () => {
    expect(resolveCapabilityBetaTokens({
      url: 'https://example.test/v1/chat/completions',
      clientBeta: [
        'context-management-2025-06-27',
        'interleaved-thinking-2025-05-14',
      ],
      advertisedModelId: 'claude-sonnet-4-6',
      body: {
        model: 'claude-sonnet-4-6',
        messages: [],
        context_management: { edits: [{ type: 'clear_thinking_20251015' }] },
        thinking: { type: 'enabled', budget_tokens: 8_000 },
        tools: [{ name: 'Read', input_schema: {} }],
      },
    })).toEqual([]);
  });

  it.each([
    ['enabled', 8_000],
    ['adaptive', undefined],
  ])('admits thinking token counts for streamed %s thinking', (type, budgetTokens) => {
    expect(resolveCapabilityBetaTokens({
      url: 'https://example.test/v1/messages',
      clientBeta: ['thinking-token-count-2026-05-13'],
      advertisedModelId: 'claude-sonnet-4-6',
      body: {
        model: 'claude-sonnet-4-6',
        messages: [],
        stream: true,
        thinking: { type, display: 'omitted', budget_tokens: budgetTokens },
      },
    })).toEqual(['thinking-token-count-2026-05-13']);
  });

  it.each([
    ['count_tokens endpoint', 'https://example.test/v1/messages/count_tokens', true, 'enabled', 'omitted'],
    ['non-streaming body', 'https://example.test/v1/messages', false, 'enabled', 'omitted'],
    ['disabled thinking', 'https://example.test/v1/messages', true, 'disabled', 'omitted'],
    ['visible thinking', 'https://example.test/v1/messages', true, 'enabled', 'visible'],
  ])('drops thinking token counts for a %s', (_label, url, stream, type, display) => {
    expect(resolveCapabilityBetaTokens({
      url,
      clientBeta: ['thinking-token-count-2026-05-13'],
      advertisedModelId: 'claude-sonnet-4-6',
      body: {
        model: 'claude-sonnet-4-6',
        messages: [],
        stream,
        thinking: { type, display },
      },
    })).toEqual([]);
  });

  it('requires the exact thinking token count beta', () => {
    expect(resolveCapabilityBetaTokens({
      url: 'https://example.test/v1/messages',
      clientBeta: ['Thinking-Token-Count-2026-05-13'],
      advertisedModelId: 'claude-sonnet-4-6',
      body: {
        model: 'claude-sonnet-4-6',
        messages: [],
        stream: true,
        thinking: { type: 'enabled', display: 'omitted', budget_tokens: 8_000 },
      },
    })).toEqual([]);
  });

  it.each([[undefined], [1_023], [1_024.5]])(
    'drops enabled thinking token counts for budget %s',
    budgetTokens => {
      expect(resolveCapabilityBetaTokens({
        url: 'https://example.test/v1/messages',
        clientBeta: ['thinking-token-count-2026-05-13'],
        advertisedModelId: 'claude-sonnet-4-6',
        body: {
          model: 'claude-sonnet-4-6',
          messages: [],
          stream: true,
          thinking: { type: 'enabled', display: 'omitted', budget_tokens: budgetTokens },
        },
      })).toEqual([]);
    },
  );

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
