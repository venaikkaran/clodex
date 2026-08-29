import { describe, expect, it } from 'bun:test';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncClaudeNativeAgents } from '../src/runtime/claude-agents.js';

describe('native Claude agents', () => {
  it('refuses an agent path symlinked into normal Claude state', () => {
    const home = mkdtempSync(join(tmpdir(), 'clodex-agent-isolation-'));
    const normal = join(home, '.claude');
    const custom = join(home, 'custom');
    mkdirSync(normal);
    symlinkSync(normal, custom);
    try {
      expect(() => syncClaudeNativeAgents([], [], {
        HOME: home,
        CLAUDE_CONFIG_DIR: custom,
      })).toThrow('must not resolve inside the normal ~/.claude directory');
      expect(() => readFileSync(join(normal, 'agents', 'clodex-sol.md'), 'utf8')).toThrow();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('refuses an agents directory symlink that leaves isolated state', () => {
    const home = mkdtempSync(join(tmpdir(), 'clodex-agent-child-isolation-'));
    const isolated = join(home, 'isolated');
    const normalAgents = join(home, '.claude', 'agents');
    mkdirSync(isolated);
    mkdirSync(normalAgents, { recursive: true });
    symlinkSync(normalAgents, join(isolated, 'agents'));
    try {
      expect(() => syncClaudeNativeAgents([
        { aliasId: 'clodex:openai:gpt-sol', displayName: 'Sol' },
      ], [
        { name: 'sol', routeId: 'clodex:openai:gpt-sol' },
      ], { HOME: home, CLAUDE_CONFIG_DIR: isolated }))
        .toThrow('must stay inside its isolated configuration');
      expect(() => readFileSync(join(normalAgents, 'clodex-sol.md'), 'utf8')).toThrow();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('refuses a generated agent file that is itself a symlink', () => {
    const home = mkdtempSync(join(tmpdir(), 'clodex-agent-file-isolation-'));
    const isolated = join(home, 'isolated');
    const agents = join(isolated, 'agents');
    const normalTarget = join(home, '.claude', 'user-agent.md');
    mkdirSync(agents, { recursive: true });
    mkdirSync(join(normalTarget, '..'), { recursive: true });
    writeFileSync(normalTarget, 'normal Claude file\n');
    symlinkSync(normalTarget, join(agents, 'clodex-sol.md'));
    try {
      expect(() => syncClaudeNativeAgents([
        { aliasId: 'clodex:openai:gpt-sol', displayName: 'Sol' },
      ], [
        { name: 'sol', routeId: 'clodex:openai:gpt-sol' },
      ], { HOME: home, CLAUDE_CONFIG_DIR: isolated }))
        .toThrow('Refusing symbolic link');
      expect(readFileSync(normalTarget, 'utf8')).toBe('normal Claude file\n');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('generates only available OpenAI agents and never replaces a user definition', () => {
    const root = mkdtempSync(join(tmpdir(), 'clodex-agents-'));
    const agents = join(root, 'agents');
    mkdirSync(agents);
    const userTerra = join(agents, 'clodex-terra.md');
    writeFileSync(userTerra, 'user-owned terra agent\n');
    try {
      syncClaudeNativeAgents([
        { aliasId: 'clodex:openai:gpt-sol', displayName: 'Sol', contextWindow: 272_000 },
        { aliasId: 'clodex:openai:gpt-terra', displayName: 'Terra', contextWindow: 200_000 },
      ], [
        { name: 'sol', routeId: 'clodex:openai:gpt-sol' },
        { name: 'terra', routeId: 'clodex:openai:gpt-terra' },
        { name: 'luna', unavailableReason: 'missing credentials' },
      ], { CLAUDE_CONFIG_DIR: root });

      expect(readFileSync(join(agents, 'clodex-sol.md'), 'utf8')).toContain('model: sol[1m]');
      expect(readFileSync(userTerra, 'utf8')).toBe('user-owned terra agent\n');
      expect(() => readFileSync(join(agents, 'clodex-luna.md'), 'utf8')).toThrow();

      syncClaudeNativeAgents([
        { aliasId: 'clodex:openai:gpt-sol', displayName: 'Sol', contextWindow: 200_000 },
      ], [
        { name: 'sol', routeId: 'clodex:openai:gpt-sol' },
      ], { CLAUDE_CONFIG_DIR: root });
      expect(readFileSync(join(agents, 'clodex-sol.md'), 'utf8')).toContain('model: sol\n');

      syncClaudeNativeAgents([], [], { CLAUDE_CONFIG_DIR: root });
      expect(() => readFileSync(join(agents, 'clodex-sol.md'), 'utf8')).toThrow();
      expect(readFileSync(userTerra, 'utf8')).toBe('user-owned terra agent\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
