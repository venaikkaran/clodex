import { describe, expect, it, vi } from 'bun:test';
import {
  MAX_UPSTREAM_MAX_RETRIES,
  upstreamMaxRetries,
} from '../src/transport/upstream-retry.js';

describe('upstreamMaxRetries', () => {
  it('accepts non-negative integers and leaves the SDK default unset otherwise', () => {
    expect(upstreamMaxRetries({})).toBeUndefined();
    expect(upstreamMaxRetries({ CLODEX_UPSTREAM_MAX_RETRIES: '0' })).toBe(0);
    expect(upstreamMaxRetries({ CLODEX_UPSTREAM_MAX_RETRIES: '3' })).toBe(3);
  });

  it('rejects invalid values and clamps values beyond the timeout budget', () => {
    const warn = vi.fn();
    expect(upstreamMaxRetries({ CLODEX_UPSTREAM_MAX_RETRIES: '-1' }, warn)).toBeUndefined();
    expect(upstreamMaxRetries({ CLODEX_UPSTREAM_MAX_RETRIES: 'many' }, warn)).toBeUndefined();
    expect(upstreamMaxRetries({ CLODEX_UPSTREAM_MAX_RETRIES: '99' }, warn))
      .toBe(MAX_UPSTREAM_MAX_RETRIES);
    expect(warn).toHaveBeenCalledTimes(3);
  });
});
