import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyClodexClaudeConfigDir,
  applyClodexClaudeLaunchEnv,
  defaultClodexClaudeBinaryPath,
  defaultClodexClaudeConfigDir,
} from '../src/runtime/claude-isolation.js';

describe('Clodex Claude isolation', () => {
  it('uses the private stable pin and legacy isolated config for the normal home', () => {
    const env = { HOME: '/Users/test', CLODEX_HOME: '/Users/test/.clodex' };
    expect(defaultClodexClaudeBinaryPath(env)).toBe(
      '/Users/test/.local/share/claudex/current/claude',
    );
    expect(defaultClodexClaudeConfigDir(env)).toBe('/Users/test/.claude-clodex');
  });

  it('keeps candidate Clodex homes and explicit Claude configs separate', () => {
    expect(defaultClodexClaudeConfigDir({
      HOME: '/Users/test',
      CLODEX_HOME: '/tmp/candidate-clodex',
    })).toBe('/tmp/candidate-clodex/claude-config');

    const explicit = applyClodexClaudeConfigDir({
      HOME: '/Users/test',
      CLAUDE_CONFIG_DIR: '/tmp/explicit-claude',
    });
    expect(explicit['CLAUDE_CONFIG_DIR']).toBe('/tmp/explicit-claude');
    expect(applyClodexClaudeConfigDir({
      HOME: '/Users/test',
      CLAUDE_CONFIG_DIR: 'relative/unsafe',
    })['CLAUDE_CONFIG_DIR']).toBe('/Users/test/.claude-clodex');
  });

  it('never reuses the normal Claude home', () => {
    for (const configured of [
      '/Users/test/.claude',
      '/Users/test/other/../.claude',
    ]) {
      expect(applyClodexClaudeConfigDir({
        HOME: '/Users/test',
        CLAUDE_CONFIG_DIR: configured,
      })['CLAUDE_CONFIG_DIR']).toBe('/Users/test/.claude-clodex');
    }
  });

  it('disables self-updates for every private Claude launch', () => {
    const env = applyClodexClaudeLaunchEnv({
      HOME: '/Users/test',
      CLAUDE_CONFIG_DIR: '/tmp/candidate-claude',
      DISABLE_UPDATES: '0',
    });
    expect(env['CLAUDE_CONFIG_DIR']).toBe('/tmp/candidate-claude');
    expect(env['DISABLE_UPDATES']).toBe('1');
  });

  it('rejects default and explicit config symlinks into normal Claude state', () => {
    const home = mkdtempSync(join(tmpdir(), 'clodex-isolation-'));
    const normal = join(home, '.claude');
    mkdirSync(normal);
    symlinkSync(normal, join(home, '.claude-clodex'));
    const custom = join(home, 'custom-claude');
    symlinkSync(normal, custom);
    const pendingCustom = join(home, 'pending-custom-claude');
    symlinkSync(join(normal, 'future'), pendingCustom);
    try {
      expect(() => applyClodexClaudeConfigDir({ HOME: home }))
        .toThrow('must not resolve inside the normal ~/.claude directory');
      expect(() => applyClodexClaudeConfigDir({
        HOME: home,
        CLAUDE_CONFIG_DIR: custom,
      })).toThrow('must not resolve inside the normal ~/.claude directory');
      expect(() => applyClodexClaudeConfigDir({
        HOME: home,
        CLAUDE_CONFIG_DIR: pendingCustom,
      })).toThrow('must not resolve inside the normal ~/.claude directory');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
