import { describe, expect, it } from 'bun:test';
import {
  isCompactionMode,
  resolveCompactionMode,
} from '../src/compaction-mode.js';

describe('compaction mode', () => {
  it('uses an explicit mode, then the saved mode, then hybrid', () => {
    expect(resolveCompactionMode('portable', 'openai-locked', {})).toBe('portable');
    expect(resolveCompactionMode(undefined, 'openai-locked', {})).toBe('openai-locked');
    expect(resolveCompactionMode(undefined, undefined, {})).toBe('hybrid');
    expect(isCompactionMode('hybrid')).toBe(true);
    expect(isCompactionMode('opaque')).toBe(false);
  });

  it('lets the emergency environment override force portable mode', () => {
    expect(resolveCompactionMode('openai-locked', 'hybrid', {
      CLODEX_OPENAI_COMPACTION: '0',
    })).toBe('portable');
  });
});
