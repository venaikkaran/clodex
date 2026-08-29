import { describe, expect, it } from 'bun:test';
import {
  parsePreModelSwitchHookInput,
  runPreModelSwitchHook,
} from '../src/runtime/model-switch-hook.js';

const input = JSON.stringify({
  hook_event_name: 'PreModelSwitch',
  session_id: 'session-one',
  agent_id: 'agent-one',
  transcript_path: '/tmp/transcript.jsonl',
  from_model: 'fable',
  to_model: 'sol',
  requested_model: 'sol',
  source: 'command',
  context_tokens: 10,
});

describe('Claude PreModelSwitch hook', () => {
  it('validates the supported Claude 2.1.251 event', () => {
    expect(parsePreModelSwitchHookInput(input)).toEqual({
      hook_event_name: 'PreModelSwitch',
      session_id: 'session-one',
      agent_id: 'agent-one',
      transcript_path: '/tmp/transcript.jsonl',
      from_model: 'fable',
      to_model: 'sol',
      source: 'command',
    });
    expect(parsePreModelSwitchHookInput('{}')).toBeUndefined();
    expect(parsePreModelSwitchHookInput('{broken')).toBeUndefined();
  });

  it('passes the session identity and launch ticket to the owner socket', async () => {
    let output = '';
    let observed: { path: string; options: object } | undefined;
    const exitCode = await runPreModelSwitchHook({
      env: { CLODEX_LAUNCH_TICKET: 'signed-ticket' },
      input,
      request: async (path, options) => {
        observed = { path, options };
        return { decision: 'allow' };
      },
      write: value => { output += value; },
    });

    expect(exitCode).toBe(0);
    expect(observed).toMatchObject({
      path: '/v1/model-switch/check',
      options: {
        method: 'POST',
        headers: { 'x-clodex-launch-ticket': 'signed-ticket' },
        body: {
          sessionId: 'session-one',
          agentId: 'agent-one',
          transcriptPath: '/tmp/transcript.jsonl',
          fromModel: 'fable',
          toModel: 'sol',
        },
        timeoutMs: 10_000,
      },
    });
    expect(output).toBe('');
  });

  it('fails closed on missing credentials, daemon failure, and malformed decisions', async () => {
    for (const testCase of [
      { env: {}, request: async () => ({ decision: 'allow' as const }) },
      {
        env: { CLODEX_LAUNCH_TICKET: 'signed-ticket' },
        request: async () => { throw new Error('offline'); },
      },
      {
        env: { CLODEX_LAUNCH_TICKET: 'signed-ticket' },
        request: async () => ({ decision: 'unknown' }),
      },
    ]) {
      let output = '';
      expect(await runPreModelSwitchHook({
        env: testCase.env,
        input,
        request: testCase.request,
        write: value => { output += value; },
      })).toBe(0);
      expect(JSON.parse(output)).toMatchObject({
        hookSpecificOutput: {
          hookEventName: 'PreModelSwitch',
          permissionDecision: 'deny',
        },
      });
    }
  });

  it('emits the exact Claude 2.1.251 denial shape only for an unsafe switch', async () => {
    let output = '';
    expect(await runPreModelSwitchHook({
      env: { CLODEX_LAUNCH_TICKET: 'signed-ticket' },
      input,
      request: async () => ({ decision: 'deny', reason: 'Native context is locked' }),
      write: value => { output += value; },
    })).toBe(0);
    expect(JSON.parse(output)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreModelSwitch',
        permissionDecision: 'deny',
        permissionDecisionReason: 'Native context is locked',
      },
    });
  });
});
