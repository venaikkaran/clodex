import { beforeEach, describe, expect, it } from 'bun:test';
import {
  reportPricingBoundaryCrossing,
  resetPricingBoundaryWarnings,
} from '../src/models/pricing-boundary.js';
import { generateAnthropicResponse, writeAnthropicStream } from '../src/sdk-adapter.js';

beforeEach(() => resetPricingBoundaryWarnings());

async function* providerUsageParts() {
  yield { type: 'start' };
  yield {
    type: 'finish',
    finishReason: 'stop',
    totalUsage: {
      inputTokens: 300_000,
      outputTokens: 1,
      totalTokens: 300_001,
      inputTokenDetails: { noCacheTokens: 300_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
      outputTokenDetails: { textTokens: 1, reasoningTokens: 0 },
    },
  };
}

describe('pricing boundary warning', () => {
  it('uses provider prompt usage and warns only once per model', async () => {
    const messages: string[] = [];
    const observation = (inputTokens: number) => reportPricingBoundaryCrossing({
      modelKey: 'openai-oauth:gpt-5.6-sol',
      modelLabel: 'GPT-5.6 Sol',
      pricingBoundary: 272_000,
      inputTokens,
    }, message => messages.push(message));

    // SAFETY: The generator defines the stream-part fields used by the adapter.
    await writeAnthropicStream(
      providerUsageParts() as never,
      'gpt-5.6-sol',
      () => {},
      undefined,
      { onPromptTokens: observation },
    );
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('300,000 input tokens');
    expect(messages[0]).toContain('Set this model to the standard context stop');
    expect(observation(310_000)).toBe(false);
  });

  it('reports the full non-streaming prompt total before cache splitting', async () => {
    const seen: number[] = [];
    // SAFETY: The test injects both the language model and SDK call implementation.
    const response = await generateAnthropicResponse(
      {} as never,
      { messages: [] },
      'gpt-5.6-sol',
      {
        onPromptTokens: total => seen.push(total),
        // SAFETY: The fixture returns the generateText result fields read by the adapter.
        generateText: (async () => ({
          text: 'done',
          toolCalls: [],
          finishReason: 'stop',
          usage: {
            inputTokens: 284_102,
            inputTokenDetails: {
              noCacheTokens: 3_102,
              cacheReadTokens: 280_000,
              cacheWriteTokens: 1_000,
            },
            outputTokens: 1,
            outputTokenDetails: { textTokens: 1, reasoningTokens: 0 },
            totalTokens: 284_103,
          },
          finalStep: { providerMetadata: undefined },
        })) as never,
      },
    );

    expect(seen).toEqual([284_102]);
    expect(response.usage.input_tokens).toBe(3_102);
  });
});
