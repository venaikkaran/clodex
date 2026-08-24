import { describe, expect, it } from 'bun:test';
import {
  ANTHROPIC_X_API_KEY_ONLY_AUTH_MODE,
  resolveAnthropicAuthMode,
} from '../src/anthropic-auth-mode.js';

describe('Anthropic auth provenance', () => {
  it.each(['anthropic', 'custom-anthropic'])(
    'proves x-api-key-only from the %s template',
    templateId => {
      expect(resolveAnthropicAuthMode({ templateId })).toBe(ANTHROPIC_X_API_KEY_ONLY_AUTH_MODE);
    },
  );

  it.each(['custom-openai', 'claude-code', 'third-party-anthropic-label'])(
    'does not infer auth mode from the %s label',
    templateId => {
      expect(resolveAnthropicAuthMode({ templateId })).toBeUndefined();
    },
  );
});
