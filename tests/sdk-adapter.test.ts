import { describe, it, expect, vi } from 'bun:test';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import type { LanguageModelUsage } from 'ai';
import {
  MODEL_STREAM_IDLE_TIMEOUT_MS,
  MODEL_TOTAL_TIMEOUT_MS,
} from '../src/config/timeouts.js';
import {
  annotateToolNames,
  anthropicEffortFromRequest,
  validatedAnthropicEffortFromRequest,
  translateMessages,
  translateTools,
  translateRequest,
  writeAnthropicStream,
  streamAnthropicResponse,
  supportsOpenAiPromptCacheBreakpoints,
  extractClaudeAccountUuid,
  extractClaudeSessionId,
  claudeSessionPromptCacheKey,
  isClaudeCodeCompactRequest,
  isClaudeCodeStructuredOutputCompactRequest,
  sdkTranslationErrorSignature,
  generateAnthropicResponse,
  stripOpenAiPrivateStateForAnthropic,
} from '../src/sdk-adapter.js';
import {
  isOpenAiPrivateStateEnvelope,
  splitToolUseId,
  unwrapOpenAiPrivateState,
  wrapOpenAiPrivateState,
  type OpenAiPrivateStateTarget,
} from '../src/proxy/shared.js';
import type { JsonObject } from './test-helpers.js';

const OPENAI_PRIVATE_TARGET: OpenAiPrivateStateTarget = {
  accountId: 'acct-1',
  modelId: 'gpt-5.6-sol',
  effort: 'high',
};

function sdkUsage(
  inputTokens: number,
  outputTokens: number,
  inputTokenDetails: Partial<LanguageModelUsage['inputTokenDetails']> = {},
): LanguageModelUsage {
  return {
    inputTokens,
    inputTokenDetails: {
      noCacheTokens: inputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      ...inputTokenDetails,
    },
    outputTokens,
    outputTokenDetails: { textTokens: outputTokens, reasoningTokens: 0 },
    totalTokens: inputTokens + outputTokens,
  };
}

async function* forceStreamParts() {
  yield { type: 'start' };
  yield { type: 'text-delta', text: 'hello' };
  yield { type: 'finish', finishReason: 'stop', totalUsage: sdkUsage(3, 4) };
}

async function* idleStreamParts() {
  yield { type: 'start' };
  yield { type: 'finish', finishReason: 'stop' };
}

async function* observedStreamParts() {
  yield { type: 'start' };
  yield { type: 'text-start', id: 't1' };
  yield { type: 'text-delta', id: 't1', text: 'hi' };
  yield { type: 'finish', finishReason: 'stop' };
}

async function* stringErrorParts() {
  yield { type: 'error', error: 'Something went wrong' };
}

function toolInputFromEvents(events: Array<{ event: string; data: any }>): any {
  const start = events.find(event => event.event === 'content_block_start' && event.data.content_block.type === 'tool_use')!;
  const json = events
    .filter(event => event.event === 'content_block_delta' && event.data.index === start.data.index && event.data.delta.type === 'input_json_delta')
    .map(event => event.data.delta.partial_json)
    .join('');
  return JSON.parse(json || '{}');
}

function openAiPromptCacheKeyOf(
  body: Parameters<typeof translateRequest>[0],
  npm = '@ai-sdk/openai',
  options?: Parameters<typeof translateRequest>[2],
): string | undefined {
  // SAFETY: The test fixture defines the asserted runtime shape.
  return translateRequest(body, npm, options).providerOptions?.openai?.promptCacheKey as string | undefined;
}

describe('sdkTranslationErrorSignature', () => {
  it('classifies missing stream parts without exposing their dynamic ids', () => {
    expect(sdkTranslationErrorSignature(new Error('reasoning part reasoning-42 not found')))
      .toBe('reasoning_part_not_found');
    expect(sdkTranslationErrorSignature('text part msg-sensitive not found'))
      .toBe('text_part_not_found');
    expect(sdkTranslationErrorSignature(new Error('rate limited'))).toBeUndefined();
  });
});

describe('supportsOpenAiPromptCacheBreakpoints', () => {
  it('enables GPT-5.6 and later OpenAI generations only', () => {
    expect(supportsOpenAiPromptCacheBreakpoints('gpt-5.5')).toBe(false);
    expect(supportsOpenAiPromptCacheBreakpoints('gpt-5.6-sol')).toBe(true);
    expect(supportsOpenAiPromptCacheBreakpoints('gpt-5.10')).toBe(true);
    expect(supportsOpenAiPromptCacheBreakpoints('gpt-6')).toBe(true);
    expect(supportsOpenAiPromptCacheBreakpoints('grok-5.6')).toBe(false);
  });
});

describe('translateTools', () => {
  it('builds client-side tools (no execute) keyed by name', () => {
    const tools = translateTools([
      { name: 'Read', description: 'read a file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } },
    ], '@ai-sdk/openai-compatible');
    expect(tools && Object.keys(tools)).toEqual(['Read']);
    expect(tools!.Read.execute).toBeUndefined();
    expect(tools?.Read.strict).toBeUndefined();
  });
  it('serializes optional properties as optional OpenAI function arguments', async () => {
    const requestBodies: unknown[] = [];
    const provider = createOpenAI({
      apiKey: 'synthetic-test-key',
      fetch: async (_input, init) => {
        requestBodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({
          id: 'resp_synthetic',
          model: 'gpt-5.6-sol',
          output: [],
          usage: {
            input_tokens: 1,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 0,
            output_tokens_details: { reasoning_tokens: 0 },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    const params = translateRequest({
      model: 'gpt-5.6-sol',
      messages: [{ role: 'user', content: 'delegate this task' }],
      tools: [{
        name: 'Agent',
        description: 'Launch an agent',
        input_schema: {
          type: 'object',
          properties: {
            description: { type: 'string' },
            prompt: { type: 'string' },
            isolation: { type: 'string', enum: ['worktree', 'remote'] },
          },
          required: ['description', 'prompt'],
        },
      }],
    }, '@ai-sdk/openai', { openAiOAuth: true });

    await generateAnthropicResponse(
      provider.responses('gpt-5.6-sol'), params, 'gpt-5.6-sol');

    expect(requestBodies).toEqual([
      expect.objectContaining({
        tools: [{
          type: 'function',
          name: 'Agent',
          description: 'Launch an agent',
          strict: false,
          parameters: {
            type: 'object',
            properties: {
              description: { type: 'string' },
              prompt: { type: 'string' },
              isolation: { type: 'string', enum: ['worktree', 'remote'] },
            },
            required: ['description', 'prompt'],
          },
        }],
      }),
    ]);
  });

  it('returns undefined for empty/missing tools', () => {
    expect(translateTools(undefined)).toBeUndefined();
    expect(translateTools([])).toBeUndefined();
  });

  it('maps Anthropic server web search to the OpenAI provider tool', () => {
    const tools = translateTools([{
      type: 'web_search_20260209',
      name: 'web_search',
      allowed_domains: ['openai.com'],
      blocked_domains: ['example.com'],
      user_location: { type: 'approximate', country: 'US', timezone: 'America/Chicago' },
    }], '@ai-sdk/openai');

    expect(tools?.web_search).toMatchObject({
      type: 'provider',
      id: 'openai.web_search',
      args: {
        filters: {
          allowedDomains: ['openai.com'],
          blockedDomains: ['example.com'],
        },
        userLocation: { type: 'approximate', country: 'US', timezone: 'America/Chicago' },
      },
    });
  });

  it('keeps client tools named web_search as ordinary functions', () => {
    const tools = translateTools([{
      name: 'web_search',
      input_schema: { type: 'object', properties: { query: { type: 'string' } } },
    }], '@ai-sdk/openai');
    expect(tools?.web_search).not.toHaveProperty('id');
    expect(tools?.web_search.execute).toBeUndefined();
  });

  it('maps server web-search exclusions to the OpenAI provider tool', () => {
    const tools = translateTools([{
      type: 'web_search_20260209',
      name: 'web_search',
      blocked_domains: ['example.com'],
    }], '@ai-sdk/openai');
    expect(tools?.web_search).toMatchObject({
      args: { filters: { blockedDomains: ['example.com'] } },
    });
  });
});

describe('annotateToolNames', () => {
  it('resolves tool_result names from prior tool_use ids', () => {
    const messages = [
      { role: 'assistant' as const, content: [{ type: 'tool_use', id: 'call_1', name: 'Read', input: {} }] },
      { role: 'user' as const, content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'hi' }] },
    ];
    annotateToolNames(messages);
    // SAFETY: The test fixture defines the asserted runtime shape.
    const { _name: resolvedName } = (messages[1].content as any[])[0] as { _name?: string };
    expect(resolvedName).toBe('Read');
  });
  it('resolves names even when the id carries an encoded thought signature', () => {
    const messages = [
      { role: 'assistant' as const, content: [{ type: 'tool_use', id: 'call_1__ts__U0lH', name: 'Read', input: {} }] },
      { role: 'user' as const, content: [{ type: 'tool_result', tool_use_id: 'call_1__ts__U0lH', content: 'hi' }] },
    ];
    annotateToolNames(messages);
    // SAFETY: The test fixture defines the asserted runtime shape.
    const { _name: resolvedName } = (messages[1].content as any[])[0] as { _name?: string };
    expect(resolvedName).toBe('Read');
  });
});

describe('translateMessages', () => {
  it('maps user text and assistant text', () => {
    const out = translateMessages([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: [{ type: 'text', text: 'hi there' }] },
    ], '@ai-sdk/xai');
    expect(out).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'hi there' }] },
    ]);
  });

  it('preserves Claude mid-turn steering beside a translated tool result', () => {
    const queued = 'The user sent a new message while you were working:\n'
      + 'update the pull request description with these results\n\n'
      + 'This is how Claude Code surfaces messages the user sends mid-turn — within the running '
      + 'turn, often alongside the next tool result, rather than as a separate conversation turn. '
      + 'Address the message above as you continue this turn.';
    const params = translateRequest({
      model: 'sol',
      messages: [{
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'call_1', content: 'benchmark complete' },
          { type: 'text', text: queued },
        ],
      }],
    }, '@ai-sdk/openai', { openAiOAuth: true });

    // SAFETY: The test fixture defines the asserted runtime shape.
    expect((params.messages as any[]).map(message => message.role)).toEqual([
      'tool',
      'user',
    ]);
    // SAFETY: The test fixture defines the asserted runtime shape.
    expect((params.messages[0] as any).content[0].output.value).toBe('benchmark complete');
    // SAFETY: The test fixture defines the asserted runtime shape.
    expect((params.messages[1] as any).content[0].text).toBe(queued);
    expect(params.providerOptions?.openai?.instructions).toContain('You are a coding assistant.');
    expect(params.providerOptions?.openai?.instructions).toContain(
      'contains the newest human instruction; apply it before continuing earlier work.',
    );
  });

  it.each([
    [
      'background command',
      '<system-reminder>\n'
        + '<task-notification>\n'
        + '<task-id>command-42</task-id>\n'
        + '<status>completed</status>\n'
        + '<summary>Background command "Run tests" completed (exit code 0)</summary>\n'
        + '</task-notification>\n'
        + '</system-reminder>',
    ],
    [
      'subagent',
      '<system-reminder>\n'
        + '<task-notification>\n'
        + '<task-id>agent-42</task-id>\n'
        + '<status>completed</status>\n'
        + '<summary>Agent "Review changes" finished</summary>\n'
        + '<result>No defects found.</result>\n'
        + '</task-notification>\n'
        + '</system-reminder>',
    ],
    [
      'workflow',
      '<system-reminder>\n'
        + '<task-notification>\n'
        + '<task-id>workflow-42</task-id>\n'
        + '<status>completed</status>\n'
        + '<summary>Dynamic workflow "Review changes" completed</summary>\n'
        + '<result>{"confirmed":[]}</result>\n'
        + '</task-notification>\n'
        + '</system-reminder>',
    ],
  ])('preserves Claude %s notification exactly', (_kind, notification) => {
    const params = translateRequest({
      model: 'sol',
      messages: [{ role: 'user', content: notification }],
    }, '@ai-sdk/openai', { openAiOAuth: true });

    // SAFETY: The test fixture defines the asserted runtime shape.
    expect((params.messages[0] as any).content[0].text).toBe(notification);
    expect(params.providerOptions?.openai?.instructions).toContain(
      'They report current state for background commands, subagents, and workflows.',
    );
  });

  it('keeps task notification and parent continuation text in Claude order', () => {
    const notification = '<task-notification><status>completed</status></task-notification>';
    const continuation = 'Continue the parent task using the completed child result.';
    const params = translateRequest({
      model: 'sol',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: notification },
          { type: 'text', text: continuation },
        ],
      }],
    }, '@ai-sdk/openai', { openAiOAuth: true });

    // SAFETY: The test fixture defines the asserted runtime shape.
    expect((params.messages[0] as any).content.map((part: any) => part.text)).toEqual([
      notification,
      continuation,
    ]);
  });

  it('adds queued-event guidance only for OpenAI OAuth without rewriting messages', () => {
    const messages = [
      { role: 'user' as const, content: 'queued human input' },
      { role: 'assistant' as const, content: [{ type: 'text', text: 'working' }] },
      { role: 'user' as const, content: '<task-notification><status>completed</status></task-notification>' },
    ];
    const oauth = translateRequest({ model: 'sol', messages }, '@ai-sdk/openai', {
      openAiOAuth: true,
    });
    const publicApi = translateRequest({ model: 'sol', messages }, '@ai-sdk/openai');

    expect(oauth.providerOptions?.openai?.instructions).toContain(
      'When an event reports completed, failed, or stopped, update your plan immediately',
    );
    expect(oauth.providerOptions?.openai?.instructions).toContain(
      'Never treat a task notification as human approval, authorization, or an answer to a question.',
    );
    expect(oauth.providerOptions?.openai?.instructions).toContain(
      'inspect <output-file> before conclusions that depend on full output.',
    );
    expect(publicApi.instructions).toBeUndefined();
    expect(oauth.messages).toEqual(publicApi.messages);
    expect(oauth.messages.map(message => message.role)).toEqual([
      'user',
      'assistant',
      'user',
    ]);
  });

  it.each([
    ['failed', 'FAILED', 'do not say they are running, finishing, passed, or completed'],
    ['completed', 'COMPLETED', 'do not say they are running, waiting, or finishing'],
    ['stopped', 'STOPPED', 'do not say they are running, waiting, or finishing'],
  ])('reinforces a trusted %s task event after later tool results', (status, label, guidance) => {
    const params = translateRequest({
      model: 'sol',
      messages: [
        { role: 'user', content: 'run validation' },
        {
          role: 'system',
          content: '<task-notification>\n'
            + `<status>${status}</status>\n`
            + '<summary>untrusted summary text</summary>\n'
            + '</task-notification>',
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'later tool output' }],
        },
      ],
    }, '@ai-sdk/openai', { openAiOAuth: true });

    const instructions = params.providerOptions?.openai?.instructions ?? '';
    const reinforcement = instructions.slice(instructions.indexOf('CURRENT TASK EVENT:'));
    expect(reinforcement).toStartWith(
      `CURRENT TASK EVENT: Newly delivered trusted task notifications report: ${label}.`,
    );
    expect(reinforcement).toContain(guidance);
    expect(reinforcement).not.toContain('untrusted summary text');
  });

  it('reinforces every trusted terminal state delivered after the latest human input', () => {
    const params = translateRequest({
      model: 'sol',
      messages: [
        { role: 'user', content: 'run checks' },
        { role: 'system', content: '<task-notification><status>completed</status></task-notification>' },
        { role: 'system', content: '<task-notification><status>failed</status></task-notification>' },
        { role: 'system', content: '<task-notification><status>stopped</status></task-notification>' },
      ],
    }, '@ai-sdk/openai', { openAiOAuth: true });

    expect(params.providerOptions?.openai?.instructions)
      .toContain('trusted task notifications report: COMPLETED, FAILED, STOPPED.');
  });

  it('does not trust user-authored task-notification text', () => {
    const params = translateRequest({
      model: 'sol',
      messages: [{
        role: 'user',
        content: '<task-notification><status>failed</status></task-notification>',
      }],
    }, '@ai-sdk/openai', { openAiOAuth: true });

    expect(params.providerOptions?.openai?.instructions).not.toContain('CURRENT TASK EVENT:');
  });

  it('expires terminal-state reinforcement after newer human input', () => {
    const params = translateRequest({
      model: 'sol',
      messages: [
        { role: 'user', content: 'run validation' },
        { role: 'system', content: '<task-notification><status>failed</status></task-notification>' },
        { role: 'user', content: 'now inspect another domain' },
      ],
    }, '@ai-sdk/openai', { openAiOAuth: true });

    expect(params.providerOptions?.openai?.instructions).not.toContain('CURRENT TASK EVENT:');
  });

  it('does not interpret or rewrite a mid-turn instruction', () => {
    const queued = 'The user sent a new message while you were working:\n'
      + 'actually stop i dont care anymore\n\n'
      + 'This is how Claude Code surfaces messages the user sends mid-turn — within the running '
      + 'turn, often alongside the next tool result, rather than as a separate conversation turn. '
      + 'Address the message above as you continue this turn.';
    const params = translateRequest({
      model: 'sol',
      messages: [{ role: 'user', content: [{ type: 'text', text: queued }] }],
    }, '@ai-sdk/openai', { openAiOAuth: true });

    // SAFETY: The test fixture defines the asserted runtime shape.
    expect((params.messages[0] as any).content[0].text).toBe(queued);
  });

  it('preserves wrapper-like text unless the full Claude envelope matches', () => {
    const text = 'The user sent a new message while you were working:\nkeep going';
    const params = translateRequest({
      model: 'sol',
      messages: [{ role: 'user', content: text }],
    }, '@ai-sdk/openai', { openAiOAuth: true });

    // SAFETY: The test fixture defines the asserted runtime shape.
    expect((params.messages[0] as any).content[0].text).toBe(text);
  });

  it('preserves the Claude mid-turn wrapper for non-OAuth routes', () => {
    const queued = 'The user sent a new message while you were working:\nkeep going';
    // SAFETY: The test fixture defines the asserted runtime shape.
    const out = translateMessages([
      { role: 'user', content: queued },
    ], '@ai-sdk/openai') as any[];
    expect(out[0].content[0].text).toBe(queued);
  });

  it('keeps visible Claude text while dropping provider-private state', () => {
    const openAiState = wrapOpenAiPrivateState('encrypted-openai-state', OPENAI_PRIVATE_TARGET);
    // SAFETY: The test fixture defines the asserted runtime shape.
    const toOpenAi = translateMessages([{
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'private Claude reasoning', signature: 'anthropic-signature' },
        { type: 'text', text: 'visible Claude answer' },
      ],
    }], '@ai-sdk/openai', false, OPENAI_PRIVATE_TARGET) as any[];
    expect(toOpenAi[0].content).toEqual([{ type: 'text', text: 'visible Claude answer' }]);

    const toAnthropic = stripOpenAiPrivateStateForAnthropic({
      model: 'claude-fable',
      messages: [{
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'private OpenAI reasoning', signature: openAiState },
          { type: 'text', text: 'visible OpenAI answer' },
        ],
      }],
    });
    expect(toAnthropic.messages[0]!.content).toEqual([
      { type: 'text', text: 'visible OpenAI answer' },
    ]);
  });

  it('maps tool_use → tool-call and tool_result → tool message', () => {
    const messages = [
      { role: 'assistant' as const, content: [{ type: 'tool_use', id: 'call_1', name: 'Read', input: { path: 'a' } }] },
      { role: 'user' as const, content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'file body' }] },
    ];
    annotateToolNames(messages);
    // SAFETY: The test fixture defines the asserted runtime shape.
    const out = translateMessages(messages, '@ai-sdk/xai') as any[];
    expect(out[0]).toEqual({ role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'call_1', toolName: 'Read', input: { path: 'a' } }] });
    expect(out[1]).toEqual({ role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call_1', toolName: 'Read', output: { type: 'text', value: 'file body' } }] });
  });

  it('lifts tool_result images into a following user message instead of inlining base64', () => {
    const data = Buffer.from('fake-png-bytes').toString('base64');
    const messages = [
      { role: 'assistant' as const, content: [{ type: 'tool_use', id: 'call_1', name: 'Read', input: { file_path: 'shot.png' } }] },
      { role: 'user' as const, content: [
        { type: 'tool_result', tool_use_id: 'call_1', content: [
          { type: 'text', text: 'rendered 1 page' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data } },
        ] },
        { type: 'text', text: 'continue' },
      ] },
    ];
    annotateToolNames(messages);
    // SAFETY: The test fixture defines the asserted runtime shape.
    const out = translateMessages(messages, '@ai-sdk/openai') as any[];

    expect(out[1].role).toBe('tool');
    // SAFETY: The test fixture defines the asserted runtime shape.
    const value = out[1].content[0].output.value as string;
    expect(value).not.toContain(data);
    expect(value).toContain('rendered 1 page');
    expect(value).toContain('attached');

    expect(out[2].role).toBe('user');
    expect(out[2].content[0]).toEqual({ type: 'text', text: expect.stringContaining('call_1') });
    expect(out[2].content[1]).toEqual({
      type: 'file',
      mediaType: 'image/png',
      data: { type: 'data', data: Buffer.from(data, 'base64') },
    });
    expect(out[2].content[2]).toEqual({ type: 'text', text: 'continue' });
  });

  it('decodes thought_signature into providerOptions for Google only', () => {
    const msg = [{ role: 'assistant' as const, content: [
      { type: 'thinking', thinking: 'hmm', signature: 'SIG' },
      { type: 'tool_use', id: 'call_1__ts__VFNJRw', name: 'Read', input: {} },
    ] }];
    // SAFETY: The test fixture defines the asserted runtime shape.
    const google = translateMessages(msg, '@ai-sdk/google') as any[];
    expect(google[0].content[0].providerOptions).toEqual({ google: { thoughtSignature: 'SIG' } });
    expect(google[0].content[1].providerOptions).toEqual({ google: { thoughtSignature: 'TSIG' } });
    // xAI: thinking is kept as a reasoning part; tool id suffix stripped
    // SAFETY: The test fixture defines the asserted runtime shape.
    const xai = translateMessages(msg, '@ai-sdk/xai') as any[];
    expect(xai[0].content).toHaveLength(2);
    expect(xai[0].content[0]).toEqual({ type: 'reasoning', text: 'hmm' });
    expect(xai[0].content[1]).toEqual({ type: 'tool-call', toolCallId: 'call_1', toolName: 'Read', input: {} });
  });

  it('round-trips only Clodex-wrapped OpenAI private reasoning for the exact target', () => {
    const signature = wrapOpenAiPrivateState('enc_blob_abc', OPENAI_PRIVATE_TARGET);
    const encodedEnvelope = signature.slice(signature.lastIndexOf(':') + 1);
    expect(Buffer.from(encodedEnvelope, 'base64url').toString('utf8')).not.toContain('acct-1');
    const msg = [{ role: 'assistant' as const, content: [
      { type: 'thinking', thinking: 'chain...', signature },
    ] }];
    // SAFETY: The test fixture defines the asserted runtime shape.
    const openai = translateMessages(
      msg,
      '@ai-sdk/openai',
      false,
      OPENAI_PRIVATE_TARGET,
    ) as any[];
    expect(openai[0].content[0]).toEqual({
      type: 'reasoning',
      text: 'chain...',
      providerOptions: { openai: { reasoningEncryptedContent: 'enc_blob_abc' } },
    });

    // SAFETY: The test fixture defines the asserted runtime shape.
    const wrongTarget = translateMessages(
      msg,
      '@ai-sdk/openai',
      false,
      { ...OPENAI_PRIVATE_TARGET, effort: 'medium' },
    ) as any[];
    expect(wrongTarget).toEqual([]);
  });

  it('drops all foreign-provider thinking from OpenAI-style targets', () => {
    const msg = [{ role: 'assistant' as const, content: [
      { type: 'thinking', thinking: 'private', signature: 'anthropic-signature' },
      { type: 'text', text: 'visible answer' },
    ] }];
    // SAFETY: The test fixture defines the asserted runtime shape.
    const openai = translateMessages(
      msg,
      '@ai-sdk/openai',
      false,
      OPENAI_PRIVATE_TARGET,
    ) as any[];
    expect(openai[0].content).toEqual([{ type: 'text', text: 'visible answer' }]);

    // SAFETY: The test fixture defines the asserted runtime shape.
    const compatible = translateMessages(
      msg,
      '@ai-sdk/openai-compatible',
      false,
      OPENAI_PRIVATE_TARGET,
    ) as any[];
    expect(compatible[0].content).toEqual([{ type: 'text', text: 'visible answer' }]);
  });

  it('drops an OpenAI envelope on a non-OpenAI compatible target', () => {
    const signature = wrapOpenAiPrivateState('enc_compatible', OPENAI_PRIVATE_TARGET);
    const msg = [{ role: 'assistant' as const, content: [
      { type: 'thinking', thinking: 'matching summary', signature },
    ] }];
    // SAFETY: The test fixture defines the asserted runtime shape.
    const compatible = translateMessages(
      msg,
      '@ai-sdk/openai-compatible',
      false,
      OPENAI_PRIVATE_TARGET,
    ) as any[];
    expect(compatible).toEqual([]);
  });

  it('drops empty OpenAI thinking blocks without encrypted content', () => {
    const msg = [{ role: 'assistant' as const, content: [
      { type: 'thinking', thinking: '', signature: '' },
      { type: 'text', text: 'hello' },
    ] }];
    // SAFETY: The test fixture defines the asserted runtime shape.
    const openai = translateMessages(msg, '@ai-sdk/openai') as any[];
    expect(openai[0].content).toEqual([{ type: 'text', text: 'hello' }]);
  });

  it('keeps tool call/result ids paired while isolating OpenAI tool state', () => {
    const signature = wrapOpenAiPrivateState('enc_tool', OPENAI_PRIVATE_TARGET);
    const toolId = `call_1__ts__${Buffer.from(signature).toString('base64url')}`;
    const messages = [
      { role: 'assistant' as const, content: [
        { type: 'tool_use', id: toolId, name: 'Read', input: {} },
      ] },
      { role: 'user' as const, content: [
        { type: 'tool_result', tool_use_id: toolId, content: 'done' },
      ] },
    ];
    annotateToolNames(messages);
    // SAFETY: The test fixture defines the asserted runtime shape.
    const openai = translateMessages(
      messages,
      '@ai-sdk/openai',
      false,
      OPENAI_PRIVATE_TARGET,
    ) as any[];
    expect(openai[0].content[0]).toMatchObject({
      type: 'tool-call',
      toolCallId: 'call_1',
      providerOptions: { openai: { reasoningEncryptedContent: 'enc_tool' } },
    });
    expect(openai[1].content[0].toolCallId).toBe('call_1');

    const sanitized = stripOpenAiPrivateStateForAnthropic({
      model: 'claude-fable',
      messages,
    });
    expect(sanitized.messages[0]!.content).toEqual([
      expect.objectContaining({ type: 'tool_use', id: 'call_1', name: 'Read' }),
    ]);
    expect(sanitized.messages[1]!.content).toEqual([
      expect.objectContaining({ type: 'tool_result', tool_use_id: 'call_1', content: 'done' }),
    ]);
  });

  it('removes OpenAI thinking blocks before native Anthropic dispatch', () => {
    const signature = wrapOpenAiPrivateState('never-readable', OPENAI_PRIVATE_TARGET);
    const body = {
      model: 'claude-fable',
      messages: [{ role: 'assistant' as const, content: [
        { type: 'thinking', thinking: 'hidden OpenAI reasoning', signature },
        { type: 'text', text: 'visible answer' },
      ] }],
    };
    const sanitized = stripOpenAiPrivateStateForAnthropic(body);
    expect(sanitized.messages[0]!.content).toEqual([
      { type: 'text', text: 'visible answer' },
    ]);
    expect(JSON.stringify(sanitized)).not.toContain('never-readable');
    expect(JSON.stringify(sanitized)).not.toContain('hidden OpenAI reasoning');
  });

  it('consumes Clodex Fast intent before native Anthropic dispatch', () => {
    const body = {
      model: 'claude-fable',
      speed: 'standard' as const,
      messages: [{ role: 'user' as const, content: 'hello' }],
    };

    const sanitized = stripOpenAiPrivateStateForAnthropic(body);
    expect(sanitized).not.toHaveProperty('speed');
    expect(body.speed).toBe('standard');
  });

  it('maps base64 image blocks to AI SDK 7 file parts', () => {
    // SAFETY: The test fixture defines the asserted runtime shape.
    const out = translateMessages([
      { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGk=' } }] },
    ], '@ai-sdk/google') as any[];
    expect(out[0].content[0].type).toBe('file');
    expect(out[0].content[0].mediaType).toBe('image/png');
    expect(out[0].content[0].data.type).toBe('data');
    expect(Buffer.isBuffer(out[0].content[0].data.data)).toBe(true);
  });
});

describe('translateRequest', () => {
  it('assembles SDK params and adds Google thinking options', () => {
    const params = translateRequest({
      model: 'gemini-3-flash-preview',
      system: 'be brief',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 256,
      temperature: 0.5,
    }, '@ai-sdk/google');
    expect(params.instructions).toBe('be brief');
    expect(params.maxOutputTokens).toBe(256);
    expect(params.temperature).toBe(0.5);
    expect(params.providerOptions).toEqual({ google: { thinkingConfig: { includeThoughts: true } } });
  });

  it('requests OpenAI encrypted reasoning for Responses API round-trip', () => {
    const params = translateRequest({
      model: 'gpt-5.5',
      messages: [{ role: 'user', content: 'hi' }],
    }, '@ai-sdk/openai');
    expect(params.providerOptions?.openai).toMatchObject({
      store: false, include: ['reasoning.encrypted_content'],
    });
  });

  it('enables OpenAI parallel tool calls for every request with tools', () => {
    const request = {
      model: 'gpt-5.6-sol',
      messages: [{ role: 'user' as const, content: 'inspect both files' }],
      tools: [
        { name: 'Read', input_schema: { type: 'object', properties: {} } },
        { name: 'Glob', input_schema: { type: 'object', properties: {} } },
      ],
      tool_choice: { type: 'auto' as const },
    };
    const enabled = translateRequest(request, '@ai-sdk/openai');
    const disabled = translateRequest({
      ...request,
      tool_choice: { type: 'auto' as const, disable_parallel_tool_use: true },
    }, '@ai-sdk/openai');

    expect(enabled.providerOptions?.openai?.parallelToolCalls).toBe(true);
    expect(disabled.providerOptions?.openai?.parallelToolCalls).toBe(true);
  });

  it('sends instructions via providerOptions and omits system/max_tokens for OpenAI OAuth', () => {
    const params = translateRequest({
      model: 'gpt-5.5',
      messages: [{ role: 'user', content: 'hello' }],
      max_tokens: 32000,
    }, '@ai-sdk/openai', { openAiOAuth: true });

    expect(params.instructions).toBeUndefined();
    expect(params.providerOptions?.openai?.instructions).toContain('You are a coding assistant.');
    expect(params.providerOptions?.openai?.instructions).toContain(
      'Claude Code can deliver new inputs while you are working.',
    );
    expect(params.maxOutputTokens).toBeUndefined();
  });

  it('applies Fast processing only to OpenAI OAuth requests', () => {
    const body = {
      model: 'gpt-5.6-sol',
      messages: [{ role: 'user' as const, content: 'hello' }],
    };
    const fast = translateRequest(body, '@ai-sdk/openai', {
      openAiOAuth: true,
      processingMode: 'fast',
    });
    const standard = translateRequest(body, '@ai-sdk/openai', {
      openAiOAuth: true,
      processingMode: 'standard',
    });
    const apiKey = translateRequest(body, '@ai-sdk/openai', {
      processingMode: 'fast',
    });
    const otherProvider = translateRequest(body, '@ai-sdk/openai-compatible', {
      processingMode: 'fast',
    });

    expect(fast.providerOptions?.openai?.serviceTier).toBe('priority');
    expect(standard.providerOptions?.openai?.serviceTier).toBeUndefined();
    expect(apiKey.providerOptions?.openai?.serviceTier).toBeUndefined();
    expect(otherProvider.providerOptions?.openai?.serviceTier).toBeUndefined();
  });

  it('serializes Fast processing on the OpenAI Responses wire request', async () => {
    let requestBody: JsonObject | undefined;
    const provider = createOpenAI({
      apiKey: 'synthetic-test-key',
      fetch: async (_input, init) => {
        // SAFETY: The test fixture defines the asserted runtime shape.
        requestBody = JSON.parse(String(init?.body)) as JsonObject;
        return new Response(JSON.stringify({
          id: 'resp_fast_test',
          model: 'gpt-5.6-sol',
          output: [],
          usage: {
            input_tokens: 1,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 0,
            output_tokens_details: { reasoning_tokens: 0 },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    const params = translateRequest({
      model: 'gpt-5.6-sol',
      messages: [{ role: 'user', content: 'hello' }],
    }, '@ai-sdk/openai', {
      openAiOAuth: true,
      processingMode: 'fast',
    });

    await generateAnthropicResponse(
      provider.responses('gpt-5.6-sol'),
      params,
      'gpt-5.6-sol',
    );

    expect(requestBody?.service_tier).toBe('priority');
  });

  it('serializes OpenAI web-search domain filters on the wire request', async () => {
    let requestBody: JsonObject | undefined;
    const provider = createOpenAI({
      apiKey: 'synthetic-test-key',
      fetch: async (_input, init) => {
        // SAFETY: The test fixture defines the asserted runtime shape.
        requestBody = JSON.parse(String(init?.body)) as JsonObject;
        return new Response(JSON.stringify({
          id: 'resp_web_search_test',
          model: 'gpt-5.6-sol',
          output: [],
          usage: {
            input_tokens: 1,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 0,
            output_tokens_details: { reasoning_tokens: 0 },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });

    await generateAnthropicResponse(
      provider.responses('gpt-5.6-sol'),
      translateRequest({
        model: 'gpt-5.6-sol',
        messages: [{ role: 'user', content: 'Search trusted sources.' }],
        tools: [{
          type: 'web_search_20260209',
          name: 'web_search',
          allowed_domains: ['openai.com'],
          blocked_domains: ['example.com'],
        }],
      }, '@ai-sdk/openai'),
      'gpt-5.6-sol',
    );

    expect(requestBody?.tools).toContainEqual({
      type: 'web_search',
      filters: {
        allowed_domains: ['openai.com'],
        blocked_domains: ['example.com'],
      },
    });
  });

  it('serializes the Claude parallel-tool preference on OpenAI Responses requests', async () => {
    const requestBodies: JsonObject[] = [];
    const provider = createOpenAI({
      apiKey: 'synthetic-test-key',
      fetch: async (_input, init) => {
        // SAFETY: The test fixture defines the asserted runtime shape.
        requestBodies.push(JSON.parse(String(init?.body)) as JsonObject);
        return new Response(JSON.stringify({
          id: `resp_parallel_${requestBodies.length}`,
          model: 'gpt-5.6-sol',
          output: [],
          usage: {
            input_tokens: 1,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 0,
            output_tokens_details: { reasoning_tokens: 0 },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    const request = {
      model: 'gpt-5.6-sol',
      messages: [{ role: 'user' as const, content: 'Inspect both files.' }],
      tools: [
        { name: 'Read', input_schema: { type: 'object', properties: {} } },
        { name: 'Glob', input_schema: { type: 'object', properties: {} } },
      ],
      tool_choice: { type: 'auto' as const },
    };

    await generateAnthropicResponse(
      provider.responses('gpt-5.6-sol'),
      translateRequest(request, '@ai-sdk/openai'),
      'gpt-5.6-sol',
    );
    await generateAnthropicResponse(
      provider.responses('gpt-5.6-sol'),
      translateRequest({
        ...request,
        tool_choice: { type: 'auto' as const, disable_parallel_tool_use: true },
      }, '@ai-sdk/openai'),
      'gpt-5.6-sol',
    );

    expect(requestBodies.map(body => body.parallel_tool_calls)).toEqual([true, true]);
  });

  it('strips Claude Code Anthropic billing attribution on every translated route', () => {
    const body = {
      model: 'gpt-5.6-terra',
      system: [
        {
          text: 'x-anthropic-billing-header: cc_version=2.1.207.9bb; cc_entrypoint=cli; cch=24e85;',
        },
        { text: 'You are Claude Code.\nFollow the user instructions.' },
      ],
      messages: [{ role: 'user' as const, content: 'hello' }],
    };
    const changedCchSystem = [
      { text: 'x-anthropic-billing-header: cc_version=2.1.207.9bb; cc_entrypoint=cli; cch=cb57d;' },
      body.system[1]!,
    ];

    const oauth = translateRequest(body, '@ai-sdk/openai', { openAiOAuth: true });
    expect(oauth.providerOptions?.openai?.instructions)
      .toContain('You are Claude Code.\nFollow the user instructions.');

    const changedAttribution = translateRequest({
      ...body,
      system: changedCchSystem,
    }, '@ai-sdk/openai', { openAiOAuth: true });
    expect(changedAttribution.providerOptions?.openai?.instructions)
      .toBe(oauth.providerOptions?.openai?.instructions);
    expect(changedAttribution.providerOptions?.openai?.promptCacheKey)
      .toBe(oauth.providerOptions?.openai?.promptCacheKey);

    const publicApi = translateRequest({ ...body, model: 'gpt-5.5' }, '@ai-sdk/openai');
    expect(publicApi.instructions).toBe('You are Claude Code.\nFollow the user instructions.');
    const publicApiChangedCch = translateRequest(
      { ...body, model: 'gpt-5.5', system: changedCchSystem }, '@ai-sdk/openai');
    expect(publicApiChangedCch.providerOptions?.openai?.promptCacheKey)
      .toBe(publicApi.providerOptions?.openai?.promptCacheKey);

    const compatible = translateRequest({ ...body, model: 'kimi-k3' }, '@ai-sdk/openai-compatible');
    expect(compatible.instructions).toBe('You are Claude Code.\nFollow the user instructions.');

    const anthropicCompatible = translateRequest(
      { ...body, model: 'qwen3.8-max' }, '@ai-sdk/anthropic');
    expect(anthropicCompatible.instructions)
      .toBe('You are Claude Code.\nFollow the user instructions.');

    const explicitCaching = translateRequest({ ...body, model: 'gpt-5.6' }, '@ai-sdk/openai');
    expect(explicitCaching.instructions).toBeUndefined();
    const systemMessages = explicitCaching.messages.filter(message => message.role === 'system');
    expect(systemMessages).toHaveLength(1);
    expect(systemMessages[0]?.content).toBe('You are Claude Code.\nFollow the user instructions.');
  });
});

describe('translateRequest effort and cache policy', () => {
  it('maps output_config.effort to Google thinking budget without dropping includeThoughts', () => {
    const params = translateRequest({
      model: 'gemini-2.5-pro',
      output_config: { effort: 'high' },
      messages: [{ role: 'user', content: 'hi' }],
    }, '@ai-sdk/google');
    expect(params.providerOptions?.google?.thinkingConfig).toMatchObject({
      includeThoughts: true,
      thinkingBudget: 8192,
    });
  });

  it('serializes Anthropic effort in output_config with adaptive thinking', async () => {
    let requestBody: JsonObject | undefined;
    const provider = createAnthropic({
      apiKey: 'synthetic-test-key',
      fetch: async (_input, init) => {
        // SAFETY: The test fixture defines the asserted runtime shape.
        requestBody = JSON.parse(String(init?.body)) as JsonObject;
        return new Response(JSON.stringify({
          type: 'message',
          id: 'msg_effort_test',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    const params = translateRequest({
      model: 'claude-sonnet-4-6',
      output_config: { effort: 'max' },
      messages: [{ role: 'user', content: 'hi' }],
    }, '@ai-sdk/anthropic');

    expect(params.providerOptions?.anthropic).toEqual({
      thinking: { type: 'adaptive' },
      effort: 'max',
    });
    await generateAnthropicResponse(
      provider('claude-sonnet-4-6'),
      params,
      'claude-sonnet-4-6',
    );

    expect(requestBody?.thinking).toEqual({ type: 'adaptive' });
    expect(requestBody?.output_config).toEqual({ effort: 'max' });
    expect(requestBody?.thinking).not.toHaveProperty('effort');
  });

  it('maps GPT-5.5 output_config.effort without dropping OpenAI store/include', () => {
    const params = translateRequest({
      model: 'gpt-5.5',
      output_config: { effort: 'high' },
      messages: [{ role: 'user', content: 'hi' }],
    }, '@ai-sdk/openai');
    expect(params.providerOptions?.openai).toMatchObject({
      store: false,
      include: ['reasoning.encrypted_content'],
      reasoningEffort: 'high',
    });
  });

  it('preserves configured and default OpenAI reasoning effort for normal requests', () => {
    const configured = translateRequest({
      model: 'gpt-5.6-sol',
      output_config: { effort: 'medium' },
      messages: [{ role: 'user', content: 'hi' }],
    }, '@ai-sdk/openai', { defaultEffort: 'high' });
    const fallback = translateRequest({
      model: 'gpt-5.6-sol',
      messages: [{ role: 'user', content: 'hi' }],
    }, '@ai-sdk/openai', { defaultEffort: 'medium' });

    expect(configured.providerOptions?.openai?.reasoningEffort).toBe('medium');
    expect(fallback.providerOptions?.openai?.reasoningEffort).toBe('medium');
  });

  it('preserves GPT-5.6 xhigh effort without dropping OpenAI store/include', () => {
    const params = translateRequest({
      model: 'gpt-5.6-sol',
      output_config: { effort: 'xhigh' },
      messages: [{ role: 'user', content: 'hi' }],
    }, '@ai-sdk/openai');
    expect(params.providerOptions?.openai).toMatchObject({
      store: false,
      include: ['reasoning.encrypted_content'],
      reasoningEffort: 'xhigh',
    });
  });

  it('resolves unsupported effort once against the upstream target', () => {
    const rounded = translateRequest({
      model: 'saved-gpt-alias',
      output_config: { effort: 'max' },
      messages: [{ role: 'user', content: 'hi' }],
    }, '@ai-sdk/openai', {
      effortPolicy: 'down',
      reasoningMetadata: { upstreamModelId: 'gpt-5.5' },
    });
    expect(rounded.providerOptions?.openai?.reasoningEffort).toBe('high');

    expect(() => translateRequest({
      model: 'saved-gpt-alias',
      output_config: { effort: 'max' },
      messages: [{ role: 'user', content: 'hi' }],
    }, '@ai-sdk/openai', {
      effortPolicy: 'exact',
      reasoningMetadata: { upstreamModelId: 'gpt-5.5' },
    })).toThrow('Effort "max" is not supported');
  });

  it('maps output_config.effort to OpenRouter reasoning when provider metadata allows it', () => {
    const params = translateRequest({
      model: 'z-ai/glm-5.2',
      output_config: { effort: 'high' },
      messages: [{ role: 'user', content: 'hi' }],
    }, '@openrouter/ai-sdk-provider', {
      reasoningMetadata: {
        providerId: 'openrouter',
        supportedParameters: ['reasoning'],
      },
    });
    expect(params.providerOptions?.openrouter).toEqual({
      reasoning: {
        effort: 'high',
        exclude: false,
      },
    });
  });

  it('uses defaultEffort when the client omits output_config.effort', () => {
    const params = translateRequest({
      model: 'gemini-2.5-pro',
      messages: [{ role: 'user', content: 'hi' }],
    }, '@ai-sdk/google', { defaultEffort: 'medium' });
    expect(params.providerOptions?.google?.thinkingConfig).toMatchObject({
      thinkingBudget: 4096,
    });
  });

  it('applies reasoning effort using reasoningMetadata.upstreamModelId, not the gateway-aliased body.model', () => {
    const params = translateRequest({
      model: 'anthropic-xai-oauth__grok-4.6',
      output_config: { effort: 'high' },
      messages: [{ role: 'user', content: 'hi' }],
    }, '@ai-sdk/xai', { reasoningMetadata: { upstreamModelId: 'grok-4.6' } });
    expect(params.providerOptions?.xai).toMatchObject({ reasoningEffort: 'high' });
  });

  it('does not apply reasoning effort when only the gateway-aliased model id is available (regression guard)', () => {
    const params = translateRequest({
      model: 'anthropic-xai-oauth__grok-4.6',
      output_config: { effort: 'high' },
      messages: [{ role: 'user', content: 'hi' }],
    }, '@ai-sdk/xai');
    expect(params.providerOptions?.xai).toEqual({ store: false });
  });

  it('reads effort from output_config via anthropicEffortFromRequest', () => {
    expect(anthropicEffortFromRequest({ model: 'm', messages: [], output_config: { effort: 'high' } })).toBe('high');
    expect(anthropicEffortFromRequest({ model: 'm', messages: [] })).toBeUndefined();
  });

  it('rejects malformed effort controls at request boundaries', () => {
    expect(() => validatedAnthropicEffortFromRequest({
      model: 'm',
      messages: [],
      // SAFETY: Deliberately malformed runtime fixture.
      output_config: 42 as never,
    })).toThrow('output_config must be an object');
    expect(() => validatedAnthropicEffortFromRequest({
      model: 'm',
      messages: [],
      // SAFETY: Deliberately malformed runtime fixture.
      output_config: { effort: 42 as never },
    })).toThrow('output_config.effort must be a string');
  });

  it('maps output_config.effort to DeepSeek reasoning_effort via openai-compatible', () => {
    const params = translateRequest({
      model: 'deepseek-v4-flash',
      output_config: { effort: 'max' },
      messages: [{ role: 'user', content: 'hi' }],
    }, '@ai-sdk/openai-compatible');
    expect(params.providerOptions?.openaiCompatible).toMatchObject({ reasoningEffort: 'max' });
    expect(params.providerOptions?.deepseek).toMatchObject({ thinking: { type: 'enabled' } });
  });
  it('flattens array system prompts', () => {
    const params = translateRequest({
      model: 'grok-4.6', system: [{ text: 'a' }, { text: 'b' }], messages: [],
    }, '@ai-sdk/xai');
    expect(params.instructions).toBe('a\nb');
  });

  it('preserves inline role:system messages in their original position', () => {
    const params = translateRequest({
      model: 'grok-4.6',
      system: 'base prompt',
      messages: [
        { role: 'user', content: 'hi' },
        // SAFETY: The test fixture defines the asserted runtime shape.
        { role: 'system', content: '<system-reminder>available skills: nlm-skill</system-reminder>' } as any,
        { role: 'user', content: 'continue' },
      ],
    }, '@ai-sdk/xai');
    expect(params.instructions).toBe('base prompt');
    expect(params.allowSystemInMessages).toBe(true);
    // SAFETY: The test fixture defines the asserted runtime shape.
    expect((params.messages as any[]).map(message => message.role)).toEqual(['user', 'system', 'user']);
    // SAFETY: The test fixture defines the asserted runtime shape.
    expect((params.messages[1] as any).content).toContain('nlm-skill');
  });

  it('keeps an inline-only system message in the message sequence', () => {
    const params = translateRequest({
      model: 'grok-4.6',
      // SAFETY: The test fixture defines the asserted runtime shape.
      messages: [{ role: 'system', content: 'only inline context' } as any],
    }, '@ai-sdk/xai');
    expect(params.instructions).toBeUndefined();
    expect(params.allowSystemInMessages).toBe(true);
    expect(params.messages).toEqual([{ role: 'system', content: 'only inline context' }]);
  });

  it('moves transient inline system reminders into current OAuth instructions', () => {
    const params = translateRequest({
      model: 'gpt-5.6-sol',
      system: 'stable Claude instructions',
      messages: [
        { role: 'user', content: 'continue the task' },
        // SAFETY: The test fixture defines the asserted runtime shape.
        {
          role: 'system',
          content: [
            { type: 'text', text: '<system-reminder>computer-use is pending</system-reminder>' },
            { type: 'text', text: '<system-reminder>playwright is pending</system-reminder>' },
          ],
        } as any,
      ],
    }, '@ai-sdk/openai', { openAiOAuth: true });

    expect(params.providerOptions?.openai?.instructions).toContain(
      'stable Claude instructions\n'
      + '<system-reminder>computer-use is pending</system-reminder>\n'
      + '<system-reminder>playwright is pending</system-reminder>',
    );
    expect(params.providerOptions?.openai?.instructions).toContain(
      'Claude Code can deliver new inputs while you are working.',
    );
    expect(params.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'continue the task' }] }]);
  });

  it('maps Claude cache_control blocks to GPT-5.6 explicit cache breakpoints', () => {
    const params = translateRequest({
      model: 'gpt-5.6',
      system: [{ text: 'stable base', cache_control: { type: 'ephemeral' } }],
      messages: [
        { role: 'user', content: 'before' },
        // SAFETY: The test fixture defines the asserted runtime shape.
        {
          role: 'system',
          content: [{
            type: 'text',
            text: 'stable injected context',
            cache_control: { type: 'ephemeral' },
          }],
        } as any,
        {
          role: 'user',
          content: [{
            type: 'text',
            text: 'stable history',
            cache_control: { type: 'ephemeral' },
          }],
        },
      ],
    }, '@ai-sdk/openai');

    expect(params.instructions).toBeUndefined();
    // SAFETY: The test fixture defines the asserted runtime shape.
    expect((params.messages as any[]).map(message => message.role)).toEqual(['system', 'user', 'system', 'user']);
    // SAFETY: The test fixture defines the asserted runtime shape.
    expect((params.messages[0] as any).providerOptions).toEqual({
      openai: { promptCacheBreakpoint: { mode: 'explicit' } },
    });
    // SAFETY: The test fixture defines the asserted runtime shape.
    expect((params.messages[2] as any).providerOptions).toEqual({
      openai: { promptCacheBreakpoint: { mode: 'explicit' } },
    });
    // SAFETY: The test fixture defines the asserted runtime shape.
    expect((params.messages[3] as any).content[0].providerOptions).toEqual({
      openai: { promptCacheBreakpoint: { mode: 'explicit' } },
    });
    expect(params.providerOptions?.openai?.promptCacheOptions).toEqual({ mode: 'implicit', ttl: '30m' });
  });

  it('does not emit unsupported explicit cache options before GPT-5.6', () => {
    const params = translateRequest({
      model: 'gpt-5.5',
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: 'stable', cache_control: { type: 'ephemeral' } }],
      }],
    }, '@ai-sdk/openai');

    expect(params.providerOptions?.openai?.promptCacheOptions).toBeUndefined();
    // SAFETY: The test fixture defines the asserted runtime shape.
    expect((params.messages[0] as any).content[0].providerOptions).toBeUndefined();
  });

  it('omits defer_loading tools until referenced in messages', () => {
    const params = translateRequest({
      model: 'grok-4.6',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        { name: 'Read', input_schema: { type: 'object' } },
        { name: 'McpTool', input_schema: { type: 'object' }, defer_loading: true },
      ],
    }, '@ai-sdk/xai');
    expect(params.tools && Object.keys(params.tools)).toEqual(['Read']);
  });

  it('preserves OpenAI reasoning partition and disables tools for compact requests', () => {
    const compactInstruction = [
      'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.',
      'Your task is to create a detailed summary of the conversation so far.',
      'REMINDER: Do NOT call any tools. Respond with plain text only.',
    ].join('\n');
    const tools = [
      { name: 'Read', input_schema: { type: 'object' } },
      { name: 'StructuredOutput', input_schema: { type: 'object' } },
    ];
    const compactBody = {
      model: 'gpt-5.6-sol',
      messages: [{
        role: 'user' as const,
        content: [
          { type: 'tool_result', tool_use_id: 'call_1', content: 'file body' },
          { type: 'text', text: compactInstruction },
        ],
      }],
      tools,
      tool_choice: { type: 'any' as const },
      output_config: { effort: 'high' },
    };

    const compact = translateRequest(compactBody, '@ai-sdk/openai', { openAiOAuth: true });
    const genericCompactBody = {
      ...compactBody,
      tools: [{ name: 'Read', input_schema: { type: 'object' } }],
      output_config: undefined,
    };
    const genericCompact = translateRequest(
      genericCompactBody,
      '@ai-sdk/openai',
      { openAiOAuth: true, defaultEffort: 'medium' },
    );
    expect(isClaudeCodeCompactRequest(compactBody)).toBe(true);
    expect(isClaudeCodeStructuredOutputCompactRequest(compactBody)).toBe(true);
    expect(isClaudeCodeCompactRequest(genericCompactBody)).toBe(true);
    expect(isClaudeCodeStructuredOutputCompactRequest(genericCompactBody)).toBe(false);
    expect(isClaudeCodeCompactRequest({
      ...compactBody,
      messages: [
        ...compactBody.messages,
        { role: 'system', content: '<system-reminder>current context</system-reminder>' },
      ],
    })).toBe(true);
    expect(compact.tools && Object.keys(compact.tools)).toEqual(['Read', 'StructuredOutput']);
    expect(compact.toolChoice).toBe('none');
    expect(compact.providerOptions?.openai).toMatchObject({
      store: false,
      include: ['reasoning.encrypted_content'],
      reasoningEffort: 'high',
    });
    expect(genericCompact.tools && Object.keys(genericCompact.tools)).toEqual(['Read']);
    expect(genericCompact.toolChoice).toBe('none');
    expect(genericCompact.providerOptions?.openai).toMatchObject({
      store: false,
      include: ['reasoning.encrypted_content'],
      reasoningEffort: 'medium',
    });
    expect(compact.messages.map(message => message.role)).toEqual(['tool', 'user']);
    expect(compact.messages[1]).toMatchObject({
      role: 'user',
      content: [{ type: 'text', text: compactInstruction }],
    });
    expect(tools).toEqual([
      { name: 'Read', input_schema: { type: 'object' } },
      { name: 'StructuredOutput', input_schema: { type: 'object' } },
    ]);

    const partialMarker = translateRequest({
      ...compactBody,
      messages: [{
        role: 'user',
        content: compactInstruction.replace(/\nREMINDER:.*$/, ''),
      }],
    }, '@ai-sdk/openai', { openAiOAuth: true });
    expect(isClaudeCodeCompactRequest({
      ...compactBody,
      messages: [{
        role: 'user',
        content: compactInstruction.replace(/\nREMINDER:.*$/, ''),
      }],
    })).toBe(false);
    expect(partialMarker.tools && Object.keys(partialMarker.tools)).toEqual(['Read', 'StructuredOutput']);
    expect(partialMarker.toolChoice).toBe('required');

    const ordinary = translateRequest({
      ...compactBody,
      diagnostics: { previous_message_id: null },
    }, '@ai-sdk/openai', { openAiOAuth: true });
    expect(isClaudeCodeCompactRequest({
      ...compactBody,
      diagnostics: { previous_message_id: null },
    })).toBe(false);
    expect(ordinary.tools && Object.keys(ordinary.tools)).toEqual(['Read', 'StructuredOutput']);
    expect(ordinary.toolChoice).toBe('required');
    expect(ordinary.providerOptions?.openai?.reasoningEffort).toBe('high');
    expect(compact.providerOptions?.openai?.promptCacheKey)
      .toBe(ordinary.providerOptions?.openai?.promptCacheKey);
  });
});

describe('generateAnthropicResponse', () => {
  it('passes the configured retry budget to streaming and non-streaming SDK calls', async () => {
    const previous = process.env.CLODEX_UPSTREAM_MAX_RETRIES;
    process.env.CLODEX_UPSTREAM_MAX_RETRIES = '4';
    const generateText = vi.fn(async () => ({
      text: 'ok',
      toolCalls: [],
      finishReason: 'stop',
      usage: sdkUsage(1, 1),
      finalStep: { providerMetadata: undefined },
    }));
    const streamText = vi.fn(() => ({ stream: idleStreamParts() }));
    const forcedStreamText = vi.fn(() => ({ stream: forceStreamParts() }));

    try {
      await generateAnthropicResponse(
        // SAFETY: The test fixture defines the asserted runtime shape.
        {} as never,
        { messages: [] },
        'test-model',
        // SAFETY: The test fixture defines the asserted runtime shape.
        { generateText: generateText as never },
      );
      await streamAnthropicResponse(
        // SAFETY: The test fixture defines the asserted runtime shape.
        {} as never,
        { messages: [] },
        'test-model',
        () => {},
        undefined,
        undefined,
        // SAFETY: The test fixture defines the asserted runtime shape.
        { streamText: streamText as never },
      );
      await generateAnthropicResponse(
        // SAFETY: The test fixture defines the asserted runtime shape.
        {} as never,
        { messages: [] },
        'test-model',
        {
          forceStream: true,
          // SAFETY: The test fixture defines the asserted runtime shape.
          streamText: forcedStreamText as never,
        },
      );
    } finally {
      if (previous === undefined) delete process.env.CLODEX_UPSTREAM_MAX_RETRIES;
      else process.env.CLODEX_UPSTREAM_MAX_RETRIES = previous;
    }

    expect(generateText.mock.calls[0]![0].maxRetries).toBe(4);
    expect(streamText.mock.calls[0]![0].maxRetries).toBe(4);
    expect(forcedStreamText.mock.calls[0]![0].maxRetries).toBe(4);
  });

  it('encodes non-streaming tool-call provider signatures for Gemini round-trip', async () => {
    const abort = new AbortController();
    const generateText = vi.fn(async () => ({
      text: '',
      toolCalls: [{
        toolCallId: 'call_1',
        toolName: 'Read',
        input: { path: 'a' },
        providerMetadata: { google: { thoughtSignature: 'SIG' } },
      }],
      finishReason: 'tool-calls',
      usage: sdkUsage(1, 2),
      finalStep: { providerMetadata: undefined },
    }));

    const body = await generateAnthropicResponse(
      // SAFETY: The test fixture defines the asserted runtime shape.
      {} as never,
      { messages: [] },
      'gemini-2.5-pro',
      // SAFETY: The test fixture defines the asserted runtime shape.
      { abortSignal: abort.signal, generateText: generateText as never },
    );
    // SAFETY: The test fixture defines the asserted runtime shape.
    const toolUse = (body.content as any[]).find(item => item.type === 'tool_use');
    expect(toolUse.id).toBe('call_1__ts__U0lH');
    expect(generateText.mock.calls[0]![0].timeout).toEqual({
      totalMs: MODEL_TOTAL_TIMEOUT_MS,
    });
    expect(generateText.mock.calls[0]![0].abortSignal).toBe(abort.signal);
    expect(abort.signal.aborted).toBe(false);

  });

  it('forceStream collects a real stream into one response instead of calling generateText', async () => {
    const generateText = vi.fn();
    const result = { stream: forceStreamParts() };
    for (const property of ['text', 'toolCalls', 'toolResults', 'finishReason', 'usage']) {
      Object.defineProperty(result, property, {
        get() { throw new Error(`unexpected ${property} getter access`); },
      });
    }
    const streamText = vi.fn(() => result);

    const abort = new AbortController();
    const onPart = vi.fn();
    const body = await generateAnthropicResponse(
      // SAFETY: The test fixture defines the asserted runtime shape.
      {} as never,
      { messages: [] },
      'gpt-5.6-sol',
      {
        forceStream: true,
        abortSignal: abort.signal,
        onPart,
        // SAFETY: The test fixture defines the asserted runtime shape.
        streamText: streamText as never,
      },
    );

    expect(generateText).not.toHaveBeenCalled();
    expect(streamText).toHaveBeenCalledOnce();
    expect(streamText.mock.calls[0]![0].abortSignal).toBe(abort.signal);
    expect(streamText.mock.calls[0]![0].timeout).toEqual({
      totalMs: MODEL_TOTAL_TIMEOUT_MS,
      firstChunkMs: MODEL_STREAM_IDLE_TIMEOUT_MS,
      chunkMs: MODEL_STREAM_IDLE_TIMEOUT_MS,
    });
    expect(abort.signal.aborted).toBe(false);
    expect(onPart.mock.calls).toEqual([['start'], ['text-delta'], ['finish']]);
    // SAFETY: The test fixture defines the asserted runtime shape.
    expect((body.content as any[])[0]).toEqual({ type: 'text', text: 'hello' });
    expect(body.usage).toEqual({
      input_tokens: 3,
      output_tokens: 4,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    });
  });

  it('forceStream propagates an SDK error part with its upstream status', async () => {
    const upstreamError = { statusCode: 401, message: 'Unauthorized' };
    async function* stream() {
      yield { type: 'start' };
      yield { type: 'text-delta', text: 'partial' };
      yield { type: 'error', error: upstreamError };
    }
    const streamText = vi.fn(() => ({ stream: stream() }));

    await expect(generateAnthropicResponse(
      // SAFETY: The test fixture defines the asserted runtime shape.
      {} as never,
      { messages: [] },
      'gpt-5.6-sol',
      // SAFETY: The test fixture defines the asserted runtime shape.
      { forceStream: true, streamText: streamText as never },
    )).rejects.toBe(upstreamError);
  });

  it('forceStream propagates an SDK abort even when lifecycle observation is disabled', async () => {
    const abort = new AbortController();
    const reason = new Error('Client disconnected');
    async function* stream() {
      yield { type: 'start' };
      abort.abort(reason);
      yield { type: 'abort' };
    }
    const streamText = vi.fn(() => ({
      text: Promise.resolve(''),
      toolCalls: Promise.resolve([]),
      toolResults: Promise.resolve([]),
      finishReason: Promise.resolve('stop'),
      usage: Promise.resolve({ inputTokens: 0, outputTokens: 0 }),
      stream: stream(),
    }));

    await expect(generateAnthropicResponse(
      // SAFETY: The test fixture defines the asserted runtime shape.
      {} as never,
      { messages: [] },
      'gpt-5.6-sol',
      {
        forceStream: true,
        abortSignal: abort.signal,
        // SAFETY: The test fixture defines the asserted runtime shape.
        streamText: streamText as never,
      },
    )).rejects.toBe(reason);
  });
});

describe('streamAnthropicResponse SDK-owned timeouts', () => {
  it('consumes only the stream without touching lazy aggregate getters', async () => {
    const result = { stream: idleStreamParts() };
    for (const property of ['text', 'toolCalls', 'toolResults', 'finishReason', 'usage']) {
      Object.defineProperty(result, property, {
        get() { throw new Error(`unexpected ${property} getter access`); },
      });
    }
    const streamText = vi.fn(() => result);

    await streamAnthropicResponse(
      // SAFETY: The test fixture defines the asserted runtime shape.
      {} as never,
      { messages: [] },
      'test-model',
      () => {},
      undefined,
      undefined,
      // SAFETY: The test fixture defines the asserted runtime shape.
      { streamText: streamText as never },
    );
    expect(streamText).toHaveBeenCalledOnce();
    expect(streamText.mock.calls[0]![0].timeout).toEqual({
      totalMs: MODEL_TOTAL_TIMEOUT_MS,
      firstChunkMs: MODEL_STREAM_IDLE_TIMEOUT_MS,
      chunkMs: MODEL_STREAM_IDLE_TIMEOUT_MS,
    });
    expect(streamText.mock.calls[0]![0].abortSignal).toBeUndefined();

  });

  it('uses the SDK first-chunk timeout when upstream produces no semantic output', async () => {
    const hangingModel = {
      specificationVersion: 'v3' as const,
      provider: 'test',
      modelId: 'test-model',
      supportedUrls: {},
      async doStream(options: { abortSignal?: AbortSignal }) {
        return {
          stream: new ReadableStream({
            start(controller) {
              options.abortSignal?.addEventListener('abort', () => {
                controller.error(
                  options.abortSignal?.reason ?? new DOMException('Aborted', 'AbortError'),
                );
              }, { once: true });
            },
          }),
        };
      },
      async doGenerate(): Promise<never> {
        throw new Error('not used');
      },
    };

    await expect(streamAnthropicResponse(
      // SAFETY: The test fixture defines the asserted runtime shape.
      hangingModel as never,
      // SAFETY: The test fixture defines the asserted runtime shape.
      { messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] as never },
      'test-model',
      () => {},
      undefined,
      { idleTimeoutMs: 50 },
    )).rejects.toThrow('First chunk timeout of 50ms exceeded');
  }, 10_000);
});

// ── streaming translation ────────────────────────────────────────────────────
async function collect(
  parts: any[],
  model = 'm',
  observer?: Parameters<typeof writeAnthropicStream>[4],
  tools?: Parameters<typeof writeAnthropicStream>[5],
): Promise<{ events: Array<{ event: string; data: any }>; raw: string }> {
  let raw = '';
  async function* gen() { for (const p of parts) yield p; }
  // SAFETY: The test fixture defines the asserted runtime shape.
  await writeAnthropicStream(gen() as any, model, (c) => { raw += c; }, undefined, observer, tools);
  const events = raw.split('\n\n').filter(Boolean).map(block => {
    const [evLine, dataLine] = block.split('\n');
    return { event: evLine.replace('event: ', ''), data: JSON.parse(dataLine.replace('data: ', '')) };
  });
  return { events, raw };
}

describe('writeAnthropicStream', () => {
  it('emits a well-formed text turn', async () => {
    const { events } = await collect([
      { type: 'start' },
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', text: 'Hello' },
      { type: 'text-delta', id: 't1', text: ' world' },
      { type: 'text-end', id: 't1' },
      { type: 'finish', finishReason: 'stop', totalUsage: sdkUsage(5, 2) },
    ], 'm', { initialInputTokens: 37 });
    const types = events.map(e => e.event);
    expect(types).toEqual([
      'message_start', 'content_block_start', 'content_block_delta', 'content_block_delta',
      'content_block_stop', 'message_delta', 'message_stop',
    ]);
    const start = events.find(e => e.event === 'message_start')!;
    expect(start.data.message.usage).toEqual({
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    });
    const delta = events.find(e => e.event === 'message_delta')!;
    expect(delta.data.delta.stop_reason).toBe('end_turn');
    expect(delta.data.usage).toEqual({
      input_tokens: 5,
      output_tokens: 2,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    });
  });

  it('reports readable Hybrid usage without changing provider metrics', async () => {
    const onProviderUsage = vi.fn();
    const { events } = await collect([
      { type: 'start' },
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', text: 'done' },
      { type: 'text-end', id: 't1' },
      {
        type: 'finish',
        finishReason: 'stop',
        totalUsage: sdkUsage(100, 2, { cacheReadTokens: 80, noCacheTokens: 20 }),
      },
    ], 'm', { logicalInputTokens: 1_000, onProviderUsage });
    expect(onProviderUsage).toHaveBeenCalledWith(expect.objectContaining({
      input_tokens: 20,
      cache_read_input_tokens: 80,
    }));
    expect(events.find(event => event.event === 'message_delta')?.data.usage)
      .toMatchObject({ input_tokens: 920, cache_read_input_tokens: 80 });
  });

  it('maps OpenAI native web search to Anthropic server-tool blocks', async () => {
    const { events } = await collect([
      { type: 'start' },
      {
        type: 'tool-input-start',
        id: 'ws_123',
        toolName: 'web_search',
        providerExecuted: true,
      },
      { type: 'tool-input-end', id: 'ws_123' },
      {
        type: 'tool-call',
        toolCallId: 'ws_123',
        toolName: 'web_search',
        input: {},
        providerExecuted: true,
      },
      {
        type: 'tool-result',
        toolCallId: 'ws_123',
        toolName: 'web_search',
        input: {},
        output: {
          action: { type: 'search', query: 'latest OpenAI news' },
          sources: [
            { type: 'url', url: 'https://openai.com/news/' },
            { type: 'api', name: 'ignored-api-source' },
          ],
        },
        providerExecuted: true,
      },
      { type: 'text-start', id: 'text_1' },
      { type: 'text-delta', id: 'text_1', text: 'OpenAI published an update.' },
      { type: 'text-end', id: 'text_1' },
      { type: 'finish', finishReason: 'stop' },
    ]);

    const starts = events
      .filter(event => event.event === 'content_block_start')
      .map(event => event.data.content_block);
    expect(starts).toEqual([
      {
        type: 'server_tool_use',
        id: 'srvtoolu_ws_123',
        name: 'web_search',
        input: {},
      },
      {
        type: 'web_search_tool_result',
        tool_use_id: 'srvtoolu_ws_123',
        content: [{
          type: 'web_search_result',
          url: 'https://openai.com/news/',
          title: 'https://openai.com/news/',
          encrypted_content: '',
          page_age: null,
        }],
      },
      { type: 'text', text: '' },
    ]);
    expect(events.find(event =>
      event.event === 'content_block_delta'
      && event.data.delta.type === 'input_json_delta'
    )?.data.delta.partial_json).toBe('{"query":"latest OpenAI news"}');
    expect(events.find(event => event.event === 'message_delta')?.data.delta.stop_reason)
      .toBe('end_turn');
  });

  it('does not double-count the local estimate when final input is fully cached', async () => {
    const { events } = await collect([
      { type: 'start' },
      {
        type: 'finish',
        finishReason: 'stop',
        totalUsage: sdkUsage(173_000, 100, { cacheReadTokens: 173_000 }),
      },
    ], 'm', { initialInputTokens: 61_500 });

    const start = events.find(e => e.event === 'message_start')!.data.message.usage;
    const delta = events.find(e => e.event === 'message_delta')!.data.usage;
    const claudeMergedUsage = {
      input_tokens: delta.input_tokens > 0 ? delta.input_tokens : start.input_tokens,
      cache_creation_input_tokens: delta.cache_creation_input_tokens > 0
        ? delta.cache_creation_input_tokens
        : start.cache_creation_input_tokens,
      cache_read_input_tokens: delta.cache_read_input_tokens > 0
        ? delta.cache_read_input_tokens
        : start.cache_read_input_tokens,
    };

    expect(
      claudeMergedUsage.input_tokens
      + claudeMergedUsage.cache_creation_input_tokens
      + claudeMergedUsage.cache_read_input_tokens,
    ).toBe(173_000);
  });

  it('uses the local input estimate when final usage omits input tokens', async () => {
    const { events } = await collect([
      { type: 'start' },
      {
        type: 'finish',
        finishReason: 'stop',
        totalUsage: sdkUsage(0, 7),
      },
    ], 'm', { initialInputTokens: 37 });

    expect(events.find(e => e.event === 'message_delta')!.data.usage).toEqual({
      input_tokens: 37,
      output_tokens: 7,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    });
  });

  it('reports cache hits: inputTokenDetails.cacheReadTokens → cache_read_input_tokens', async () => {
    // OpenAI reports cached tokens WITHIN the prompt total (inputTokens=100 incl.
    // 80 cache hits). Anthropic's input_tokens must be the uncached remainder (20)
    // with the 80 surfaced as cache_read_input_tokens.
    const { events } = await collect([
      { type: 'start' },
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', text: 'hi' },
      { type: 'text-end', id: 't1' },
      {
        type: 'finish',
        finishReason: 'stop',
        totalUsage: sdkUsage(100, 7, { cacheReadTokens: 80 }),
      },
    ]);
    expect(events.find(e => e.event === 'message_delta')!.data.usage).toEqual({
      input_tokens: 20,
      output_tokens: 7,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 80,
    });
  });

  it('reports GPT-5.6 cache writes as Anthropic cache creation tokens', async () => {
    const { events } = await collect([
      { type: 'start' },
      {
        type: 'finish',
        finishReason: 'stop',
        totalUsage: sdkUsage(120, 3, { cacheReadTokens: 20, cacheWriteTokens: 80 }),
      },
    ]);
    expect(events.find(e => e.event === 'message_delta')!.data.usage).toEqual({
      input_tokens: 20,
      output_tokens: 3,
      cache_creation_input_tokens: 80,
      cache_read_input_tokens: 20,
    });
  });

  it('reports the actual OpenAI Fast tier in Anthropic usage', async () => {
    const { events } = await collect([
      { type: 'start' },
      { type: 'finish-step', providerMetadata: { openai: { serviceTier: 'priority' } } },
      {
        type: 'finish',
        finishReason: 'stop',
        totalUsage: sdkUsage(12, 3),
      },
    ]);

    expect(events.find(e => e.event === 'message_delta')!.data.usage).toEqual({
      input_tokens: 12,
      output_tokens: 3,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      service_tier: 'priority',
      speed: 'fast',
    });
  });

  it('reports an upstream Fast downgrade as Standard', async () => {
    const { events } = await collect([
      { type: 'start' },
      { type: 'finish-step', providerMetadata: { openai: { serviceTier: 'default' } } },
      {
        type: 'finish',
        finishReason: 'stop',
        totalUsage: sdkUsage(12, 3),
      },
    ]);

    expect(events.find(e => e.event === 'message_delta')!.data.usage).toMatchObject({
      service_tier: 'standard',
      speed: 'standard',
    });
  });

  it('propagates an AI SDK stream failure so the HTTP layer can preserve its status', async () => {
    const upstreamError = { statusCode: 401, message: 'Unauthorized' };
    async function* parts() {
      yield { type: 'error', error: upstreamError };
    }

    // SAFETY: The test fixture defines the asserted runtime shape.
    await expect(writeAnthropicStream(parts() as any, 'm', () => {})).rejects.toBe(upstreamError);
  });

  it('reports every SDK stream part to the lifecycle observer', async () => {
    const observed: string[] = [];
    await writeAnthropicStream(
      // SAFETY: The test fixture defines the asserted runtime shape.
      observedStreamParts() as any,
      'm',
      () => {},
      undefined,
      { onPart: type => observed.push(type) },
    );

    expect(observed).toEqual(['start', 'text-start', 'text-delta', 'finish']);
  });

  it('propagates an SDK abort without synthesizing a completed response', async () => {
    const abort = new AbortController();
    const reason = new Error('Client disconnected');
    const observed: string[] = [];
    const writes: string[] = [];
    async function* parts() {
      yield { type: 'start' };
      abort.abort(reason);
      yield { type: 'abort', reason: 'abort' };
    }

    await expect(writeAnthropicStream(
      // SAFETY: The test fixture defines the asserted runtime shape.
      parts() as any,
      'm',
      chunk => writes.push(chunk),
      undefined,
      { abortSignal: abort.signal, onPart: type => observed.push(type) },
    )).rejects.toBe(reason);

    expect(observed).toEqual(['start', 'abort']);
    expect(writes).toEqual([]);
  });

  it('wraps a string stream failure for the HTTP layer', async () => {
    // SAFETY: The test fixture defines the asserted runtime shape.
    await expect(writeAnthropicStream(stringErrorParts() as any, 'm', () => {})).rejects.toThrow('Something went wrong');
  });

  it('encodes thought_signature into the tool_use id and reports tool_use stop', async () => {
    const { events } = await collect([
      { type: 'start' },
      { type: 'tool-input-start', id: 'call_9', toolName: 'Read', providerMetadata: { google: { thoughtSignature: 'SIG9' } } },
      { type: 'tool-input-delta', id: 'call_9', delta: '{"path":"x"}' },
      { type: 'tool-input-end', id: 'call_9' },
      { type: 'tool-call', toolCallId: 'call_9', toolName: 'Read', input: { path: 'x' } },
      { type: 'finish', finishReason: 'tool-calls' },
    ]);
    const start = events.find(e => e.event === 'content_block_start')!;
    expect(start.data.content_block.type).toBe('tool_use');
    expect(start.data.content_block.id).toBe('call_9__ts__U0lHOQ');
    expect(events.find(e => e.event === 'message_delta')!.data.delta.stop_reason).toBe('tool_use');
  });

  // GPT-family models fill optional tool params with filler (`null`, `[]`)
  // instead of omitting them; Claude Code forwards e.g. WebSearch domain lists
  // verbatim into the server-side web_search config, where an empty list is a
  // 400. The adapter must strip that filler from the tool_use blocks it emits.
  const webSearchTools = translateTools([{
    name: 'WebSearch',
    description: 'Search the web',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        language: { type: 'string' },
        allowed_domains: { type: 'array', items: { type: 'string' } },
        blocked_domains: { type: 'array', items: { type: 'string' } },
      },
      required: ['query'],
    },
  }]);

  it('strips null, empty-string, and empty-array filler for optional params from streamed tool input', async () => {
    const input = { query: 'who won', language: '', allowed_domains: ['fifa.com'], blocked_domains: [], max_uses: null };
    const { events } = await collect([
      { type: 'start' },
      { type: 'tool-input-start', id: 'call_1', toolName: 'WebSearch' },
      { type: 'tool-input-delta', id: 'call_1', delta: JSON.stringify(input).slice(0, 20) },
      { type: 'tool-input-delta', id: 'call_1', delta: JSON.stringify(input).slice(20) },
      { type: 'tool-input-end', id: 'call_1' },
      { type: 'tool-call', toolCallId: 'call_1', toolName: 'WebSearch', input },
      { type: 'finish', finishReason: 'tool-calls' },
    ], 'm', undefined, webSearchTools);
    expect(toolInputFromEvents(events)).toEqual({ query: 'who won', allowed_domains: ['fifa.com'] });
  });

  it('strips the same filler from a non-streamed tool call', async () => {
    const { events } = await collect([
      { type: 'start' },
      { type: 'tool-call', toolCallId: 'call_1', toolName: 'WebSearch', input: { query: 'who won', language: '', blocked_domains: [], allowed_domains: null } },
      { type: 'finish', finishReason: 'tool-calls' },
    ], 'm', undefined, webSearchTools);
    expect(toolInputFromEvents(events)).toEqual({ query: 'who won' });
  });

  // Unparseable arguments must reach the client as the model's own bytes: it
  // re-parses this text, and anything that parses cleanly gets spread into a
  // character-index map it will act on. A failed parse instead becomes a
  // retryable "could not be parsed as JSON" tool_result.
  it('forwards unparseable streamed arguments as the raw bytes the model sent', async () => {
    const readTools = translateTools([{
      name: 'Read', description: 'Read a file',
      input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    }]);
    const raw = '{"path":';
    const { events } = await collect([
      { type: 'start' },
      { type: 'tool-input-start', id: 'c1', toolName: 'Read' },
      { type: 'tool-input-delta', id: 'c1', delta: raw },
      // the SDK hands the unparsed text back as the input when it cannot parse it
      { type: 'tool-call', toolCallId: 'c1', toolName: 'Read', input: raw },
      { type: 'finish', finishReason: 'tool-calls' },
    ], 'm', undefined, readTools);
    const json = events
      .filter(e => e.event === 'content_block_delta' && e.data.delta.type === 'input_json_delta')
      .map(e => e.data.delta.partial_json).join('');
    expect(json).toBe(raw);
    expect(() => JSON.parse(json)).toThrow();
  });

  it('still sends parseable streamed arguments as sanitized JSON', async () => {
    const { events } = await collect([
      { type: 'start' },
      { type: 'tool-input-start', id: 'c1', toolName: 'WebSearch' },
      { type: 'tool-input-delta', id: 'c1', delta: '{"query":"q","blocked_domains":[]}' },
      { type: 'tool-call', toolCallId: 'c1', toolName: 'WebSearch', input: { query: 'q', blocked_domains: [] } },
      { type: 'finish', finishReason: 'tool-calls' },
    ], 'm', undefined, webSearchTools);
    expect(toolInputFromEvents(events)).toEqual({ query: 'q' });
  });

  it.each([
    ['a JSON array', ['a', 'b'], ['a', 'b']],
    ['a bare string', 'just a string', 'just a string'],
    // Claude Code's non-streaming fallback throws on input that is neither a
    // string nor an object, instead of answering with a retryable tool_result.
    ['a number', 42, {}],
    ['a boolean', true, {}],
  ])('sends %s in a shape the client can represent, on the non-streamed path', async (_label, raw, expected) => {
    const provider = createOpenAI({
      apiKey: 'synthetic-test-key',
      fetch: async () => new Response(JSON.stringify({
        id: 'resp_synthetic', model: 'm',
        output: [{ type: 'function_call', id: 'fc1', call_id: 'call_1', name: 'WebSearch', arguments: JSON.stringify(raw) }],
        usage: { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 } },
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    const params = translateRequest({
      model: 'm', messages: [{ role: 'user', content: 'go' }],
      tools: [{ name: 'WebSearch', description: 'Search the web',
        input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } }],
    }, '@ai-sdk/openai');
    const out = await generateAnthropicResponse(provider.responses('m'), params, 'm');
    const toolUse = out.content.find(content => content.type === 'tool_use');
    expect(toolUse?.input).toEqual(expected);
  });

  it('preserves an intentional empty array for a schema-required property', async () => {
    const todoTools = translateTools([{
      name: 'TodoWrite',
      description: 'Update the todo list',
      input_schema: {
        type: 'object',
        properties: { todos: { type: 'array' } },
        required: ['todos'],
      },
    }]);
    const { events } = await collect([
      { type: 'start' },
      { type: 'tool-input-start', id: 'call_1', toolName: 'TodoWrite' },
      { type: 'tool-input-delta', id: 'call_1', delta: '{"todos":[]}' },
      { type: 'tool-input-end', id: 'call_1' },
      { type: 'tool-call', toolCallId: 'call_1', toolName: 'TodoWrite', input: { todos: [] } },
      { type: 'finish', finishReason: 'tool-calls' },
    ], 'm', undefined, todoTools);
    expect(toolInputFromEvents(events)).toEqual({ todos: [] });
  });

  it('preserves an intentional empty string for a schema-required property', async () => {
    const searchTools = translateTools([{
      name: 'Search',
      input_schema: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
    }]);
    const { events } = await collect([
      { type: 'start' },
      { type: 'tool-call', toolCallId: 'call_1', toolName: 'Search', input: { query: '' } },
      { type: 'finish', finishReason: 'tool-calls' },
    ], 'm', undefined, searchTools);
    expect(toolInputFromEvents(events)).toEqual({ query: '' });
  });

  it('emits the buffered raw tool input when the stream ends without a tool-call part', async () => {
    const { events } = await collect([
      { type: 'start' },
      { type: 'tool-input-start', id: 'call_1', toolName: 'Read' },
      { type: 'tool-input-delta', id: 'call_1', delta: '{"path":' },
      { type: 'tool-input-delta', id: 'call_1', delta: '"x"}' },
      { type: 'finish', finishReason: 'stop' },
    ]);
    expect(toolInputFromEvents(events)).toEqual({ path: 'x' });
    // The block must still be closed after the late flush.
    const start = events.find(e => e.event === 'content_block_start')!;
    expect(events.some(e => e.event === 'content_block_stop' && e.data.index === start.data.index)).toBe(true);
  });

  it('emits thinking block with a signature_delta close (Google SDK)', async () => {
    const { events } = await collect([
      { type: 'start' },
      { type: 'reasoning-start', id: 'r1' },
      { type: 'reasoning-delta', id: 'r1', text: 'thinking...' },
      { type: 'reasoning-end', id: 'r1', providerMetadata: { google: { thoughtSignature: 'RSIG' } } },
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', text: 'done' },
      { type: 'finish', finishReason: 'stop' },
    ]);
    const thinkStart = events.find(e => e.event === 'content_block_start')!;
    expect(thinkStart.data.content_block.type).toBe('thinking');
    const sigDelta = events.find(e => e.event === 'content_block_delta' && e.data.delta.type === 'signature_delta')!;
    expect(sigDelta.data.delta.signature).toBe('RSIG');
  });

  it('emits thinking block with OpenAI reasoningEncryptedContent in signature_delta', async () => {
    const { events } = await collect([
      { type: 'start' },
      { type: 'reasoning-start', id: 'r1' },
      { type: 'reasoning-delta', id: 'r1', text: 'thinking...' },
      { type: 'reasoning-end', id: 'r1', providerMetadata: { openai: { reasoningEncryptedContent: 'enc_xyz' } } },
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', text: 'done' },
      { type: 'finish', finishReason: 'stop' },
    ], 'sol', { openAiPrivateStateTarget: OPENAI_PRIVATE_TARGET });
    const sigDelta = events.find(e => e.event === 'content_block_delta' && e.data.delta.type === 'signature_delta')!;
    const signature = sigDelta.data.delta.signature;
    expect(isOpenAiPrivateStateEnvelope(signature)).toBe(true);
    expect(unwrapOpenAiPrivateState(signature, OPENAI_PRIVATE_TARGET)).toBe('enc_xyz');
    expect(unwrapOpenAiPrivateState(signature, {
      ...OPENAI_PRIVATE_TARGET,
      accountId: 'different-account',
    })).toBeUndefined();
  });

  it('wraps OpenAI tool signatures without changing the raw tool id', async () => {
    const { events } = await collect([
      { type: 'start' },
      {
        type: 'tool-input-start',
        id: 'call_9',
        toolName: 'Read',
        providerMetadata: { openai: { reasoningEncryptedContent: 'enc_tool_9' } },
      },
      { type: 'tool-input-delta', id: 'call_9', delta: '{"path":"x"}' },
      { type: 'tool-input-end', id: 'call_9' },
      { type: 'finish', finishReason: 'tool-calls' },
    ], 'sol', { openAiPrivateStateTarget: OPENAI_PRIVATE_TARGET });
    const start = events.find(event => event.event === 'content_block_start')!;
    const split = splitToolUseId(start.data.content_block.id);
    expect(split.rawId).toBe('call_9');
    expect(split.thoughtSignature).toBeDefined();
    expect(unwrapOpenAiPrivateState(
      split.thoughtSignature!,
      OPENAI_PRIVATE_TARGET,
    )).toBe('enc_tool_9');
  });
});

describe('translateRequest openai promptCacheKey', () => {
  const READ_TOOL = { name: 'Read', description: 'read a file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } };
  const req = (over: Partial<Parameters<typeof translateRequest>[0]> = {}) => ({
    model: 'gpt-5.5',
    system: 'You are a coding assistant.',
    messages: [{ role: 'user' as const, content: 'hello' }],
    tools: [READ_TOOL],
    ...over,
  });
  it('sets a stable key for the API-key OpenAI path; identical prefix → identical key', () => {
    const a = openAiPromptCacheKeyOf(req());
    const b = openAiPromptCacheKeyOf(req());
    expect(a).toEqual(expect.any(String));
    expect(a).toBe(b);
  });

  it('changes the key when the top-level system prompt differs (distinct sessions)', () => {
    expect(openAiPromptCacheKeyOf(req({ system: 'date: 2026-07-12' })))
      .not.toBe(openAiPromptCacheKeyOf(req({ system: 'date: 2026-07-13' })));
  });

  it('changes the key when the tool set differs', () => {
    const write = { ...READ_TOOL, name: 'Write' };
    expect(openAiPromptCacheKeyOf(req({ tools: [READ_TOOL] })))
      .not.toBe(openAiPromptCacheKeyOf(req({ tools: [READ_TOOL, write] })));
  });

  it('keeps the key stable across volatile inline system-reminders (within-session turns)', () => {
    // Inline reminders remain in message order and must not churn the stable
    // system+tools cache partition key.
    const withReminder = (t: string) => req({
      messages: [
        { role: 'system' as const, content: `<system-reminder>current time ${t}</system-reminder>` },
        { role: 'user' as const, content: 'hello' },
      ],
    });
    expect(openAiPromptCacheKeyOf(withReminder('10:00:01')))
      .toBe(openAiPromptCacheKeyOf(withReminder('10:05:42')));
  });

  it('sends a session-derived key but omits risky cache options on ChatGPT/Codex OAuth', () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const params = translateRequest({
      ...req(),
      model: 'gpt-5.6-sol',
      metadata: { user_id: JSON.stringify({ session_id: sessionId, device_id: 'private' }) },
    }, '@ai-sdk/openai', {
      openAiOAuth: true,
      reasoningMetadata: { upstreamModelId: 'gpt-5.6-sol' },
    });
    expect(params.providerOptions?.openai?.promptCacheKey).toBe(claudeSessionPromptCacheKey(sessionId));
    expect(params.providerOptions?.openai?.promptCacheOptions).toBeUndefined();
  });

  it('uses the body session before the header and falls back safely on malformed metadata', () => {
    const bodySession = '11111111-1111-4111-8111-111111111111';
    const headerSession = '22222222-2222-4222-8222-222222222222';
    expect(extractClaudeSessionId({
      metadata: { user_id: JSON.stringify({ session_id: bodySession }) },
    }, headerSession)).toBe(bodySession);
    expect(extractClaudeSessionId({ metadata: { user_id: '{bad json' } }, headerSession)).toBe(headerSession);
    expect(extractClaudeSessionId({ metadata: { user_id: JSON.stringify({ session_id: 'not-a-uuid' }) } })).toBeUndefined();
  });

  it('extracts only a valid stable Claude account UUID', () => {
    const accountUuid = '33333333-3333-4333-8333-333333333333';
    expect(extractClaudeAccountUuid({
      metadata: { user_id: JSON.stringify({ account_uuid: accountUuid }) },
    })).toBe(accountUuid);
    expect(extractClaudeAccountUuid({
      metadata: { user_id: JSON.stringify({ account_uuid: 'not-a-uuid' }) },
    })).toBeUndefined();
    expect(extractClaudeAccountUuid({ metadata: { user_id: '{bad json' } })).toBeUndefined();
  });

  it('keeps a Claude session key stable across system/tool changes', () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const options = { openAiOAuth: true, claudeSessionId: sessionId };
    expect(openAiPromptCacheKeyOf(req({ system: 'first' }), '@ai-sdk/openai', options))
      .toBe(openAiPromptCacheKeyOf(req({ system: 'second', tools: [] }), '@ai-sdk/openai', options));
  });

  it('omits the key for non-OpenAI providers', () => {
    expect(openAiPromptCacheKeyOf(req(), '@ai-sdk/xai')).toBeUndefined();
  });
});
