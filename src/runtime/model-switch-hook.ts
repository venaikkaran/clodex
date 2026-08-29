import {
  daemonControlRequest,
  type DaemonControlRequestOptions,
} from '../daemon/control-client.js';
import {
  diagnosticRecord,
  type DiagnosticValue,
} from '../observability/trace-log.js';
import { isObject, isString } from './type-guards.js';

const MAX_HOOK_INPUT_BYTES = 64 * 1024;
const MAX_SESSION_ID_LENGTH = 256;
const MAX_AGENT_ID_LENGTH = 256;
const MAX_TRANSCRIPT_PATH_LENGTH = 4_096;
const MAX_MODEL_ID_LENGTH = 512;
const MAX_REASON_LENGTH = 1_000;

export const PRE_MODEL_SWITCH_HOOK_COMMAND = '__pre-model-switch';

export interface ModelSwitchCheckRequest {
  sessionId: string;
  agentId?: string;
  transcriptPath: string;
  fromModel: string;
  toModel: string;
}

export type ModelSwitchCheckDecision =
  | { decision: 'allow' }
  | { decision: 'deny'; reason: string };

interface PreModelSwitchHookInput {
  hook_event_name: 'PreModelSwitch';
  session_id: string;
  agent_id?: string;
  transcript_path: string;
  from_model: string;
  to_model: string;
  source: 'command' | 'picker' | 'sdk';
}

interface RunPreModelSwitchHookOptions {
  env?: NodeJS.ProcessEnv;
  input?: string;
  request?: (
    path: string,
    options: DaemonControlRequestOptions,
  ) => Promise<DiagnosticValue>;
  write?: (value: string) => void;
}

function boundedString(value: DiagnosticValue, maximum: number): value is string {
  return isString(value) && value.length > 0 && value.length <= maximum;
}

export function parsePreModelSwitchHookInput(raw: string): PreModelSwitchHookInput | undefined {
  if (Buffer.byteLength(raw) > MAX_HOOK_INPUT_BYTES) return undefined;
  let parsed: DiagnosticValue;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isObject(parsed) || Array.isArray(parsed)) return undefined;
  const record = diagnosticRecord(parsed);
  if (record['hook_event_name'] !== 'PreModelSwitch') return undefined;
  if (!boundedString(record['session_id'], MAX_SESSION_ID_LENGTH)) return undefined;
  if (!boundedString(record['transcript_path'], MAX_TRANSCRIPT_PATH_LENGTH)) return undefined;
  if (!boundedString(record['from_model'], MAX_MODEL_ID_LENGTH)) return undefined;
  if (!boundedString(record['to_model'], MAX_MODEL_ID_LENGTH)) return undefined;
  if (record['agent_id'] !== undefined
    && !boundedString(record['agent_id'], MAX_AGENT_ID_LENGTH)) {
    return undefined;
  }
  if (record['source'] !== 'command'
    && record['source'] !== 'picker'
    && record['source'] !== 'sdk') {
    return undefined;
  }
  return {
    hook_event_name: 'PreModelSwitch',
    session_id: record['session_id'],
    ...(record['agent_id'] !== undefined && { agent_id: record['agent_id'] }),
    transcript_path: record['transcript_path'],
    from_model: record['from_model'],
    to_model: record['to_model'],
    source: record['source'],
  };
}

function denialOutput(reason: string): string {
  return `${JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreModelSwitch',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  })}\n`;
}

function validDecision(value: DiagnosticValue): value is ModelSwitchCheckDecision {
  if (!isObject(value) || Array.isArray(value)) return false;
  const record = diagnosticRecord(value);
  if (record['decision'] === 'allow') return true;
  return record['decision'] === 'deny'
    && boundedString(record['reason'], MAX_REASON_LENGTH);
}

async function readHookInput(): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > MAX_HOOK_INPUT_BYTES) throw new Error('hook input is too large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Claude Code command hook entry point. Silence means allow; JSON is emitted only to deny. */
export async function runPreModelSwitchHook(
  options: RunPreModelSwitchHookOptions = {},
): Promise<number> {
  const write = options.write ?? (value => process.stdout.write(value));
  const deny = (reason: string): number => {
    write(denialOutput(reason));
    return 0;
  };

  let raw: string;
  try {
    raw = options.input ?? await readHookInput();
  } catch {
    return deny('Claudex could not read the model-switch request. The model was not changed.');
  }
  const input = parsePreModelSwitchHookInput(raw);
  if (!input) {
    return deny('Claudex received an invalid model-switch request. The model was not changed.');
  }

  const env = options.env ?? process.env;
  const launchTicket = env['CLODEX_LAUNCH_TICKET']?.trim();
  if (!launchTicket) {
    return deny('Claudex could not verify this session. Relaunch Claudex before switching models.');
  }

  let response: DiagnosticValue;
  try {
    const request = options.request ?? daemonControlRequest<DiagnosticValue>;
    response = await request('/v1/model-switch/check', {
      method: 'POST',
      headers: { 'x-clodex-launch-ticket': launchTicket },
      body: {
        sessionId: input.session_id,
        ...(input.agent_id !== undefined && { agentId: input.agent_id }),
        transcriptPath: input.transcript_path,
        fromModel: input.from_model,
        toModel: input.to_model,
      } satisfies ModelSwitchCheckRequest,
      timeoutMs: 10_000,
    });
  } catch {
    return deny('Claudex could not verify saved context because its daemon is unavailable. The model was not changed.');
  }
  if (!validDecision(response)) {
    return deny('Claudex received an invalid context decision. The model was not changed.');
  }
  // No decision preserves Claude Code's own model-switch confirmation and warnings.
  if (response.decision === 'deny') write(denialOutput(response.reason));
  return 0;
}
