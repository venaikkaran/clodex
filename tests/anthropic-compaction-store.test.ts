import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadAnthropicCompactionCheckpoint,
  saveAnthropicCompactionCheckpoint,
} from '../src/oauth/anthropic-compaction-store.js';
import type { JsonObject, JsonValue } from '../src/oauth/responses-websocket/types.js';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'clodex-anthropic-compaction-'));
  directories.push(directory);
  return directory;
}

const summary = '<summary>This durable summary preserves the completed work, decisions, verification, risks, and the exact next action.</summary>';
const cursor: JsonValue[] = [{ role: 'user', content: 'continue from this exact summary' }];
const rawBlock: JsonObject = {
  type: 'compaction',
  content: summary,
  encrypted_content: 'opaque-anthropic-state',
  cache_control: { type: 'ephemeral' },
};

function identity(overrides: Partial<{
  sessionId: string;
  agentId: string;
  modelId: string;
  effort: string;
  endpoint: string;
  accountId: string;
  system: JsonValue;
  tools: JsonValue;
}> = {}) {
  return {
    sessionId: 'session-one',
    agentId: 'agent-one',
    modelId: 'claude-sonnet-4-6',
    effort: 'high',
    endpoint: 'https://api.anthropic.com/v1/messages',
    accountId: 'account-one',
    system: [{ type: 'text', text: 'system instructions' }],
    tools: [{ name: 'Bash', input_schema: { type: 'object' } }],
    ...overrides,
  };
}

describe('Anthropic compaction store', () => {
  it('atomically persists the exact raw block with owner-only permissions', () => {
    const directory = temporaryDirectory();
    const saved = saveAnthropicCompactionCheckpoint({
      directory,
      identity: identity(),
      summary,
      cursor,
      rawBlock,
      now: () => 100,
    });

    expect(saved.sequence).toBe(1);
    const names = readdirSync(directory);
    expect(names).toHaveLength(1);
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    expect(statSync(join(directory, names[0]!)).mode & 0o777).toBe(0o600);
    expect(loadAnthropicCompactionCheckpoint({
      directory,
      identity: identity(),
      summary,
      cursor,
      now: 101,
    })).toEqual({ status: 'found', checkpoint: saved, corruptFiles: 0 });
  });

  it('requires every branch and route identity to match exactly', () => {
    const directory = temporaryDirectory();
    saveAnthropicCompactionCheckpoint({ directory, identity: identity(), summary, cursor, rawBlock });
    for (const changed of [
      { sessionId: 'session-two' },
      { agentId: 'agent-two' },
      { modelId: 'claude-opus-4-6' },
      { effort: 'medium' },
      { endpoint: 'https://other.example/v1/messages' },
      { accountId: 'account-two' },
      { system: 'changed system' },
      { tools: [] },
    ]) {
      expect(loadAnthropicCompactionCheckpoint({
        directory,
        identity: identity(changed),
        summary,
        cursor,
      }).status).toBe('incompatible');
    }
    expect(loadAnthropicCompactionCheckpoint({
      directory,
      identity: identity(),
      summary,
      cursor: [...cursor, { role: 'user', content: 'changed cursor' }],
    }).status).toBe('incompatible');
  });

  it('retains corrupt files and reports them without blocking a usable checkpoint', () => {
    const directory = temporaryDirectory();
    const saved = saveAnthropicCompactionCheckpoint({ directory, identity: identity(), summary, cursor, rawBlock });
    const corrupt = join(directory, 'v1-a-11111111-1111-4111-8111-111111111111.json');
    writeFileSync(corrupt, '{not json', { mode: 0o600 });

    expect(loadAnthropicCompactionCheckpoint({
      directory,
      identity: identity(),
      summary,
      cursor,
    })).toEqual({ status: 'found', checkpoint: saved, corruptFiles: 1 });
    expect(readdirSync(directory)).toContain(corrupt.split('/').at(-1)!);
  });

  it('keeps the newest sixteen generations for one Claude branch', () => {
    const directory = temporaryDirectory();
    for (let index = 0; index < 17; index += 1) {
      const generationSummary = `<summary>Generation ${index} preserves completed work, decisions, test evidence, risks, and the exact next action.</summary>`;
      saveAnthropicCompactionCheckpoint({
        directory,
        identity: identity(),
        summary: generationSummary,
        cursor: [{ role: 'user', content: `cursor ${index}` }],
        rawBlock: { type: 'compaction', content: generationSummary },
        now: () => 100 + index,
      });
    }

    expect(readdirSync(directory)).toHaveLength(16);
    expect(loadAnthropicCompactionCheckpoint({
      directory,
      identity: identity(),
      summary: '<summary>Generation 0 preserves completed work, decisions, test evidence, risks, and the exact next action.</summary>',
      cursor: [{ role: 'user', content: 'cursor 0' }],
      now: 200,
    }).status).toBe('incompatible');
  });
});
