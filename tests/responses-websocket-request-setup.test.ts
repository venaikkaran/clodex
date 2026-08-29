import { describe, expect, it } from 'bun:test';
import { prepareResponsesRequest } from '../src/oauth/responses-websocket/request/setup.js';

describe('Responses WebSocket request setup', () => {
  it('adds remote compaction without dropping existing Codex features', () => {
    const request = prepareResponsesRequest('wss://chatgpt.com/backend-api/codex/responses', {
      headers: { 'X-Codex-Beta-Features': 'existing_feature' },
      body: JSON.stringify({
        model: 'gpt-5.6-terra',
        prompt_cache_key: 'thread-1',
        input: [],
      }),
    }, { compactionMode: 'hybrid' });

    expect(request.headers['x-codex-beta-features'])
      .toBe('existing_feature,remote_compaction_v2');
  });
});
