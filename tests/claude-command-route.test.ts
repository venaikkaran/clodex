import { describe, expect, it } from 'bun:test';
import { singleModelProxyConfig } from '../src/cli/claude-command.js';
import type { LocalProvider, LocalProviderModel } from '../src/types.js';

function model(overrides: Partial<LocalProviderModel>): LocalProviderModel {
  return {
    id: 'catalog-model',
    name: 'Catalog model',
    family: 'test',
    brand: 'test',
    modelFormat: 'openai',
    upstreamModelId: 'upstream-model',
    ...overrides,
  };
}

function provider(modelEntry: LocalProviderModel, overrides: Partial<LocalProvider> = {}): LocalProvider {
  return {
    id: 'openai-oauth',
    name: 'OpenAI OAuth',
    apiKey: 'secret',
    authType: 'oauth',
    models: [modelEntry],
    ...overrides,
  };
}

describe('singleModelProxyConfig', () => {
  it('preserves OpenAI upstream, compatibility, and capability metadata', () => {
    const selected = model({
      completionsUrl: 'https://example.test/v1/chat/completions',
      npm: '@ai-sdk/openai-compatible',
      apiBaseUrl: 'https://example.test/v1',
      supportedParameters: ['reasoning_effort'],
      reasoning: true,
      interleavedReasoningField: 'reasoning_content',
      useResponsesLite: true,
      compatibility: { supportsStore: false, thinkingFormat: 'qwen' },
      pricingBoundary: 200_000,
    });
    const selectedProvider = provider(selected, {
      authRef: 'keyring:provider:openai-oauth',
      oauthAccountId: 'account-1',
      providerData: { workspace: 'work' },
      headers: { 'x-provider': 'openai' },
    });

    expect(singleModelProxyConfig(selectedProvider, selected, true)).toEqual({
      upstreamUrl: 'https://example.test/v1/chat/completions',
      sdk: {
        npm: '@ai-sdk/openai-compatible',
        baseURL: 'https://example.test/v1',
        upstreamModelId: 'upstream-model',
        providerId: 'openai-oauth',
        authType: 'oauth',
        oauthAccountId: 'account-1',
        providerData: { workspace: 'work' },
        refreshToken: expect.any(Function),
        modelFormat: 'openai',
        supportedParameters: ['reasoning_effort'],
        reasoning: true,
        interleavedReasoningField: 'reasoning_content',
        useResponsesLite: true,
        compatibility: { supportsStore: false, thinkingFormat: 'qwen' },
        anthropicAuthMode: undefined,
        processingMode: 'fast',
        headers: { 'x-provider': 'openai' },
        pricingBoundary: 200_000,
      },
    });
  });

  it('preserves Anthropic upstream, compatibility, and capability metadata', () => {
    const selected = model({
      modelFormat: 'anthropic',
      baseUrl: 'https://api.anthropic.test',
      upstreamModelId: 'claude-upstream',
      supportedParameters: ['thinking'],
      reasoning: true,
      compatibility: { supportsCountTokens: false },
      anthropicAuthMode: 'x-api-key-only',
    });
    const selectedProvider = provider(selected, {
      id: 'anthropic-custom',
      authType: 'api',
      headers: { 'x-provider': 'anthropic' },
    });

    expect(singleModelProxyConfig(selectedProvider, selected, true)).toMatchObject({
      upstreamUrl: 'https://api.anthropic.test',
      sdk: {
        upstreamModelId: 'claude-upstream',
        providerId: 'anthropic-custom',
        modelFormat: 'anthropic',
        supportedParameters: ['thinking'],
        reasoning: true,
        compatibility: { supportsCountTokens: false },
        anthropicAuthMode: 'x-api-key-only',
        processingMode: undefined,
        headers: { 'x-provider': 'anthropic' },
      },
    });
  });
});
