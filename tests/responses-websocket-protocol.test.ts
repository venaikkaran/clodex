import { describe, expect, it } from 'bun:test';
import {
  boundedDiagnosticIdentifier,
  responsePlanLimitType,
} from '../src/oauth/responses-websocket/protocol.js';

describe('Responses WebSocket plan-limit protocol', () => {
  it('recognizes plan limits from either the structured type or code', () => {
    expect(responsePlanLimitType({
      type: 'error',
      error: { type: 'usage_limit_reached', message: 'limit' },
    })).toBe('usage_limit_reached');
    expect(responsePlanLimitType({
      type: 'response.failed',
      response: { error: { code: 'usage_limit_reached', message: 'limit' } },
    })).toBe('usage_limit_reached');
    expect(responsePlanLimitType({ type: 'error', error: { type: 'rate_limit_error' } })).toBeUndefined();
  });

  it('keeps finite numeric status identifiers bounded for diagnostics', () => {
    expect(boundedDiagnosticIdentifier(429)).toBe('429');
    expect(boundedDiagnosticIdentifier(Number.NaN)).toBeUndefined();
  });
});
