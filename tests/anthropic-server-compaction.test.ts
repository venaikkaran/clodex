import { describe, expect, it } from 'bun:test';
import {
  ANTHROPIC_SERVER_COMPACTION_BETA,
  anthropicCompactionUsage,
  claudeCodeCompactionResponseBody,
  claudeCodeCompactionSummaryResponse,
  hydrateAnthropicCompactionRequest,
  parseAnthropicServerCompactionResponse,
  prepareAnthropicServerCompactionRequest,
  stripThinkingAfterPortableCompaction,
  summaryFromAnthropicServerCompactionResponse,
} from '../src/server/anthropic-compaction.js';
import { compactionSummaryHash } from '../src/oauth/responses-websocket/continuation.js';

const summary = `<summary>${'Preserve the task, completed work, important decisions, tests, risks, and next action. '.repeat(2)}</summary>`;

describe('Anthropic server compaction', () => {
  it('prepares a standalone paused 50k compaction request without a forced tool choice', () => {
    const request = {
      model: 'claude-fable-5',
      messages: [{ role: 'user' as const, content: 'compact this' }],
      tools: [{ name: 'Read', input_schema: { type: 'object' } }],
      tool_choice: { type: 'any' as const },
      context_management: { edits: [
        { type: 'clear_thinking_20251015' },
        { type: 'clear_tool_uses_20250919' },
      ] },
    };
    const prepared = prepareAnthropicServerCompactionRequest(request);

    expect(ANTHROPIC_SERVER_COMPACTION_BETA).toBe('compact-2026-01-12');
    expect(prepared).toMatchObject({
      model: request.model,
      messages: request.messages,
      context_management: {
        edits: [
          {
            type: 'compact_20260112',
            trigger: { type: 'input_tokens', value: 50_000 },
            pause_after_compaction: true,
            instructions: 'compact this',
          },
        ],
      },
    });
    expect(prepared).not.toHaveProperty('tool_choice');
    expect(request).toHaveProperty('tool_choice');
    expect(request.context_management.edits).toHaveLength(2);
  });

  it('reads the exact JSON compaction block and falls back to ordinary text', () => {
    const block = { type: 'compaction', content: summary, encrypted_content: 'opaque' };
    expect(parseAnthropicServerCompactionResponse(JSON.stringify({
      type: 'message',
      content: [
        block,
        { type: 'text', text: '<summary>ignore this ordinary text</summary>' },
      ],
    }), 'application/json')).toEqual({ summary, block });
    expect(summaryFromAnthropicServerCompactionResponse(JSON.stringify({
      type: 'message', content: [{ type: 'text', text: summary }],
    }))).toBe(summary);
  });

  it('reads streamed compaction blocks and ordinary streamed text', () => {
    const compactionSse = [
      'event: message_start',
      'data: {"type":"message_start"}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"compaction","encrypted_content":"opaque"}}',
      '',
      'event: content_block_delta',
      `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'compaction_delta', content: summary.slice(0, 80) } })}`,
      '',
      'event: content_block_delta',
      `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'compaction_delta', content: summary.slice(80) } })}`,
      '',
      'event: content_block_stop',
      'data: {"type":"content_block_stop","index":0}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
    ].join('\n');
    expect(parseAnthropicServerCompactionResponse(compactionSse, 'text/event-stream')).toEqual({
      summary,
      block: { type: 'compaction', content: summary, encrypted_content: 'opaque' },
    });

    const textSse = compactionSse
      .replace('{"type":"compaction","encrypted_content":"opaque"}', '{"type":"text"}')
      .replaceAll('compaction_delta', 'text_delta')
      .replaceAll('"content":', '"text":');
    expect(summaryFromAnthropicServerCompactionResponse(textSse, 'text/event-stream')).toBe(summary);
  });

  it.each([
    JSON.stringify({ type: 'message', content: [{ type: 'compaction', content: null }] }),
    JSON.stringify({ type: 'message', content: [{ type: 'compaction', content: 42 }] }),
    'event: message_start\ndata: {"type":"message_start"}\n\n',
  ])('rejects null, malformed, and incomplete compaction responses', response => {
    expect(() => summaryFromAnthropicServerCompactionResponse(response)).toThrow();
  });

  it("converts the validated summary into Claude Code's normal summary response", () => {
    expect(claudeCodeCompactionSummaryResponse(summary, 'claude-fable-5', 'msg_test')).toEqual({
      id: 'msg_test',
      type: 'message',
      role: 'assistant',
      model: 'claude-fable-5',
      content: [{ type: 'text', text: summary }],
      stop_reason: 'end_turn',
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    });
  });

  it('rewrites native JSON and SSE responses without exposing the private block', () => {
    const json = JSON.stringify({
      id: 'msg_native',
      type: 'message',
      role: 'assistant',
      model: 'claude-fable-5-1',
      content: [{ type: 'compaction', content: summary, encrypted_content: 'opaque' }],
      stop_reason: 'compaction',
      usage: { input_tokens: 5, output_tokens: 6 },
    });
    const rewrittenJson = JSON.parse(claudeCodeCompactionResponseBody(
      json,
      'application/json',
      summary,
      'fable',
    ));
    expect(rewrittenJson).toMatchObject({
      model: 'fable',
      content: [{ type: 'text', text: summary }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 5, output_tokens: 6 },
    });
    expect(JSON.stringify(rewrittenJson)).not.toContain('opaque');

    const sse = [
      'data: {"type":"message_start","message":{"id":"msg_native","type":"message","role":"assistant","model":"claude-fable-5-1","content":[],"stop_reason":null,"usage":{"input_tokens":5}}}',
      '',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"compaction","encrypted_content":"opaque"}}',
      '',
      `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'compaction_delta', content: summary } })}`,
      '',
      'data: {"type":"content_block_stop","index":0}',
      '',
      'data: {"type":"message_delta","delta":{"stop_reason":"compaction"},"usage":{"output_tokens":6}}',
      '',
      'data: {"type":"message_stop"}',
      '',
    ].join('\n');
    const rewrittenSse = claudeCodeCompactionResponseBody(
      sse,
      'text/event-stream',
      summary,
      'fable',
    );
    expect(rewrittenSse).toContain('text_delta');
    expect(rewrittenSse).toContain('end_turn');
    expect(rewrittenSse).not.toContain('opaque');
    expect(rewrittenSse).not.toContain('compaction_delta');
  });

  it('sums billed iterations and restores only an exact readable envelope', () => {
    expect(anthropicCompactionUsage(JSON.stringify({
      type: 'message',
      usage: {
        input_tokens: 1,
        output_tokens: 2,
        iterations: [
          { input_tokens: 50_000, output_tokens: 400, cache_read_input_tokens: 20_000 },
          { input_tokens: 10_000, output_tokens: 100, cache_creation_input_tokens: 2_000 },
        ],
      },
    }), 'application/json')).toEqual({
      inputTokens: 60_000,
      outputTokens: 500,
      cacheCreationInputTokens: 2_000,
      cacheReadInputTokens: 20_000,
    });

    const envelope = 'This session is being continued from a previous conversation that ran out of context. '
      + 'The summary below covers the earlier portion of the conversation.\n\n'
      + summary
      + '\nContinue the conversation from where it left off without asking the user any further questions. '
      + 'Resume directly — do not acknowledge the summary, do not recap what was happening, '
      + 'do not preface with "I\'ll continue" or similar. Pick up the last task as if the break never happened.';
    const request = {
      model: 'claude-fable-5-1',
      messages: [
        { role: 'user' as const, content: envelope },
        { role: 'assistant' as const, content: [{ type: 'thinking', thinking: 'private', signature: 'sig' }] },
        { role: 'user' as const, content: 'continue' },
      ],
      context_management: { edits: [
        { type: 'clear_thinking_20251015', keep: 'all' },
        { type: 'clear_tool_uses_20250919' },
      ] },
    };
    const rawBlock = { type: 'compaction', content: summary, encrypted_content: 'opaque' };
    const hydrated = hydrateAnthropicCompactionRequest(
      request,
      rawBlock,
      compactionSummaryHash(summary)!,
    );
    expect(hydrated?.messages).toEqual([
      { role: 'assistant', content: [rawBlock] },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'private', signature: 'sig' }] },
      { role: 'user', content: 'continue' },
    ]);
    expect(hydrated?.context_management).toEqual({
      edits: [{ type: 'clear_tool_uses_20250919' }],
    });
    expect(hydrateAnthropicCompactionRequest(request, rawBlock, '0'.repeat(64))).toBeUndefined();
    expect(hydrateAnthropicCompactionRequest(
      { ...request, messages: [{ role: 'user', content: `do not lose this\n${envelope}` }] },
      rawBlock,
      compactionSummaryHash(summary)!,
    )).toBeUndefined();
    const portable = stripThinkingAfterPortableCompaction(request);
    expect(portable.messages).toEqual([
      { role: 'user', content: envelope },
      { role: 'user', content: 'continue' },
    ]);
  });
});
