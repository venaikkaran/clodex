import { describe, expect, it } from 'bun:test';
import {
  clodexNativeCompactionMarkerId,
  conversationItemHash,
  conversationItemKind,
  hasClodexNativeCompactionMarker,
  hasClodexNativeCompactionMarkerInAnthropicBody,
  historyContinuationMatch,
  prepareConversationItems,
  readableConversationHashes,
  type ContinuationSource,
} from '../src/oauth/responses-websocket/continuation.js';
import { encodeToolUseId, wrapOpenAiPrivateState } from '../src/proxy/shared.js';

function cachedSource(requestInput: unknown[], expectedAssistant: unknown[]): ContinuationSource {
  return {
    requestInputHashes: requestInput.map(conversationItemHash),
    requestInputKinds: requestInput.map(conversationItemKind),
    expectedAssistantHashes: expectedAssistant.map(conversationItemHash),
    expectedAssistantKinds: expectedAssistant.map(conversationItemKind),
  };
}

function nativeMarkerPayload(text: string) {
  return { input: [{ role: 'user', content: [{ type: 'input_text', text }] }] };
}

describe('prepared conversation continuation matching', () => {
  it('fingerprints only provider-neutral visible history', () => {
    const signature = wrapOpenAiPrivateState('opaque-reasoning', {
      accountId: 'account-one',
      modelId: 'gpt-5.6-sol',
      effort: 'high',
    });
    const encodedToolId = encodeToolUseId('call-1', signature);
    const raw = [
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'private reasoning', signature },
          { type: 'redacted_thinking', data: 'private redaction' },
          { type: 'text', text: 'visible answer' },
          { type: 'tool_use', id: encodedToolId, name: 'Read', input: { path: 'README.md' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: encodedToolId, content: 'visible result' }],
      },
      { role: 'assistant', content: [] },
    ];
    const visible = [
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'visible answer' },
          { type: 'tool_use', id: 'call-1', name: 'Read', input: { path: 'README.md' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'visible result' }],
      },
    ];

    expect(readableConversationHashes(raw)).toEqual(readableConversationHashes(visible));
    expect(readableConversationHashes(raw)).not.toEqual(readableConversationHashes([
      {
        ...visible[0]!,
        content: [
          { type: 'text', text: 'changed visible answer' },
          visible[0]!.content[1]!,
        ],
      },
      visible[1]!,
    ]));
  });

  it('recognizes only an exact native compaction marker with its UUID', () => {
    const markerId = '24cb2fb6-a8a3-42c8-bc57-7bc9e3dd25cb';
    const marker = '<summary>Context compacted natively by OpenAI and retained in Clodex '
      + `checkpoint ${markerId}. Continue from the attached native context.</summary>`;
    const prefix = 'This session is being continued from a previous conversation that ran out of context. '
      + 'The summary below covers the earlier portion of the conversation.\n\n';
    expect(clodexNativeCompactionMarkerId(marker)).toBe(markerId);
    expect(hasClodexNativeCompactionMarker(nativeMarkerPayload(`${prefix}${marker}`))).toBe(true);
    expect(hasClodexNativeCompactionMarker(nativeMarkerPayload(
      `${prefix}Summary:\n${marker.slice('<summary>'.length, -'</summary>'.length)}`,
    ))).toBe(true);
    expect(hasClodexNativeCompactionMarker(nativeMarkerPayload(
      `${prefix}${marker}\n${prefix}${marker}`,
    ))).toBe(true);
    expect(hasClodexNativeCompactionMarkerInAnthropicBody({
      messages: [{ role: 'user', content: `${prefix}${marker}` }],
    })).toBe(true);

    for (const text of [
      `${prefix}The user quoted this marker: ${marker}`,
      `${prefix}<summary>Context compacted natively by OpenAI and retained in Clodex checkpoint test. Continue from the attached native context.</summary>`,
      `${prefix}<summary>Context compacted natively by OpenAI and retained in Clodex checkpoint ${markerId}.</summary>`,
    ]) {
      expect(hasClodexNativeCompactionMarker(nativeMarkerPayload(text))).toBe(false);
      expect(hasClodexNativeCompactionMarkerInAnthropicBody({
        messages: [{ role: 'user', content: text }],
      })).toBe(false);
    }
  });

  it('reuses one prepared conversation across candidate heads', () => {
    const user = { role: 'user', content: [{ type: 'input_text', text: 'start' }] };
    const assistant = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] };
    const next = { role: 'user', content: [{ type: 'input_text', text: 'continue' }] };
    const payload = { input: [user, assistant, next] };
    const prepared = prepareConversationItems(payload);

    expect(historyContinuationMatch(
      cachedSource([{ ...user, content: [{ type: 'input_text', text: 'other' }] }], [assistant]),
      payload,
      prepared,
    )).toBeUndefined();
    expect(historyContinuationMatch(
      cachedSource([user], [assistant]),
      payload,
      prepared,
    )).toEqual({ delta: [next], mode: 'exact' });
  });

  it('keeps canonical function-call argument matching with cached hashes', () => {
    const user = { role: 'user', content: [{ type: 'input_text', text: 'run' }] };
    const storedCall = { type: 'function_call', call_id: 'call_1', name: 'Read', arguments: '{"b":2,"a":1}' };
    const replayedCall = { ...storedCall, arguments: '{ "a": 1, "b": 2 }' };
    const output = { type: 'function_call_output', call_id: 'call_1', output: 'ok' };
    const payload = { input: [user, replayedCall, output] };

    expect(historyContinuationMatch(
      cachedSource([user], [storedCall]),
      payload,
      prepareConversationItems(payload),
    )).toEqual({ delta: [output], mode: 'exact' });
  });

  it('reuses a compact checkpoint when Claude reshapes reasoning throughout old history', () => {
    const firstUser = { role: 'user', content: [{ type: 'input_text', text: 'start' }] };
    const firstReasoning = {
      type: 'reasoning', id: 'rs_old_1', encrypted_content: 'old-1',
      summary: [{ type: 'summary_text', text: 'old summary' }],
    };
    const call = {
      type: 'function_call', call_id: 'call_1', name: 'Bash', arguments: '{"command":"pwd"}',
    };
    const output = { type: 'function_call_output', call_id: 'call_1', output: '/tmp' };
    const secondReasoning = {
      type: 'reasoning', id: 'rs_old_2', encrypted_content: 'old-2', summary: [],
    };
    const assistant = {
      type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }],
    };
    const next = { role: 'user', content: [{ type: 'input_text', text: 'continue' }] };
    const source = cachedSource(
      [firstUser, firstReasoning, call, output, secondReasoning],
      [assistant],
    );
    const payload = { input: [
      firstUser,
      { type: 'reasoning', encrypted_content: 'replayed-1', summary: [] },
      call,
      output,
      { type: 'reasoning', encrypted_content: 'replayed-2', summary: [{ type: 'summary_text', text: 'new' }] },
      assistant,
      next,
    ] };

    expect(historyContinuationMatch(source, payload, prepareConversationItems(payload)))
      .toEqual({ delta: [next], mode: 'replayed_reasoning' });
  });

  it('does not reuse a checkpoint when visible history changes beside replayed reasoning', () => {
    const user = { role: 'user', content: [{ type: 'input_text', text: 'start' }] };
    const reasoning = { type: 'reasoning', encrypted_content: 'old', summary: [] };
    const call = {
      type: 'function_call', call_id: 'call_1', name: 'Bash', arguments: '{"command":"pwd"}',
    };
    const assistant = {
      type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }],
    };
    const changedCall = { ...call, arguments: '{"command":"whoami"}' };
    const next = { role: 'user', content: [{ type: 'input_text', text: 'continue' }] };
    const payload = { input: [
      user,
      { type: 'reasoning', encrypted_content: 'replayed', summary: [] },
      changedCall,
      assistant,
      next,
    ] };

    expect(historyContinuationMatch(
      cachedSource([user, reasoning, call], [assistant]),
      payload,
      prepareConversationItems(payload),
    )).toBeUndefined();
  });
});
