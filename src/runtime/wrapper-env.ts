// src/runtime/wrapper-env.ts
//
// Pure env computation for the `clodex-claude` wrapper bin. Given the process
// env and a live `clodex server` runtime state (or null), returns the env to
// launch the Claude Code binary with. Kept dependency-free so the wrapper
// stays tiny and fast — it runs for every Claude-Code-spawned agent process.

import type { ServerRuntimeState } from './server-runtime.js';
import {
  applyBuiltinModelOverridesWithProvenance,
  clearInheritedBuiltinOverrides,
} from '../models/builtin-alias-env.js';
import { claudeCodeClientModelId } from '../models/context-model-id.js';
import {
  networkEnvBaseline,
  PROXY_ENV_VARS,
  recordNetworkEnvMutation,
} from '../environment/network-env.js';
import { isCompactionMode } from '../compaction-mode.js';
import { UPSTREAM_MAX_RETRIES_HEADER } from '../transport/upstream-retry.js';

const REQUIRE_SERVER_ENV = 'CLODEX_REQUIRE_SERVER';
const LAUNCH_TICKET_ENV = 'CLODEX_LAUNCH_TICKET';
export const LAUNCH_TICKET_HEADER = 'x-clodex-launch-ticket';
export const NATIVE_CONTEXT_HEADER = 'x-clodex-native-context-token';
export const CLAUDE_STREAM_IDLE_TIMEOUT_MS = 15 * 60_000;

/** Enable Claude's native /fast UI for a Clodex child without changing global settings. */
export function applyClodexClaudeFastModeEnv(env: NodeJS.ProcessEnv): void {
  env['CLODEX_CLAUDE_FAST_MODE'] = '1';
  // Claude's gateway check calls api.anthropic.com directly and cannot validate
  // a Clodex credential. The upstream request still enforces the actual tier.
  env['CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK'] = '1';
}

export function applyClaudeProxyReliabilityEnv(env: NodeJS.ProcessEnv): void {
  delete env['CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS'];
  env['CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK'] = '1';
  applyClaudeStreamIdleTimeout(env);
}

export function applyClaudeStreamIdleTimeout(env: NodeJS.ProcessEnv): void {
  const configured = Number(env['CLAUDE_STREAM_IDLE_TIMEOUT_MS']);
  if (!Number.isFinite(configured) || configured < CLAUDE_STREAM_IDLE_TIMEOUT_MS) {
    env['CLAUDE_STREAM_IDLE_TIMEOUT_MS'] = String(CLAUDE_STREAM_IDLE_TIMEOUT_MS);
  }
}

export function setAnthropicCustomHeader(
  env: NodeJS.ProcessEnv,
  name: string,
  value: string | undefined,
): void {
  const normalizedName = name.toLowerCase();
  const existing = (env['ANTHROPIC_CUSTOM_HEADERS'] ?? '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .filter(line => {
      const separator = line.indexOf(':');
      return separator < 0 || line.slice(0, separator).trim().toLowerCase() !== normalizedName;
    });
  if (value !== undefined) {
    if (/[\r\n]/.test(value)) throw new Error(`Invalid ${name} header value`);
    existing.push(`${name}: ${value}`);
  }
  if (existing.length > 0) {
    env['ANTHROPIC_CUSTOM_HEADERS'] = existing.join('\n');
  } else {
    delete env['ANTHROPIC_CUSTOM_HEADERS'];
  }
}

export function removeAnthropicProxyBypass(env: NodeJS.ProcessEnv): void {
  const noProxyValues = [env['NO_PROXY'], env['no_proxy']]
    .filter((value): value is string => value !== undefined);
  if (noProxyValues.length === 0) return;

  const filtered = [...new Set(noProxyValues
    .flatMap(value => value.split(','))
    .map(value => value.trim())
    .filter(Boolean)
    .filter(value => {
      const entry = value.toLowerCase().replace(/^https?:\/\//, '');
      const host = entry.replace(/:\d+$/, '');
      if (host === '*') return false;
      const suffix = host.startsWith('*.') ? host.slice(1) : host;
      const bypassesAnthropic = suffix.startsWith('.')
        ? 'api.anthropic.com'.endsWith(suffix)
        : 'api.anthropic.com' === suffix || 'api.anthropic.com'.endsWith(`.${suffix}`);
      return !bypassesAnthropic;
    }))]
    .join(',');
  if (filtered) {
    env['NO_PROXY'] = filtered;
    env['no_proxy'] = filtered;
  } else {
    delete env['NO_PROXY'];
    delete env['no_proxy'];
  }
}

const LOOPBACK_NO_PROXY_ENTRIES = ['localhost', '127.0.0.1', '::1'] as const;

function gatewayHostname(gatewayUrl: string): string {
  try {
    return new URL(gatewayUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return '';
  }
}

function isLoopbackHost(host: string): boolean {
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const octets = match.slice(1).map(Number);
  return octets.every(octet => octet <= 255) && octets[0] === 127;
}

/** Keep a loopback gateway direct without disabling the child's corporate proxy. */
export function addGatewayNoProxyBypass(env: NodeJS.ProcessEnv, gatewayUrl: string): void {
  const hasProxy = PROXY_ENV_VARS.some(name => Boolean(env[name]?.trim()));
  if (!hasProxy) return;
  const host = gatewayHostname(gatewayUrl);
  if (!isLoopbackHost(host)) return;

  const effective = env['no_proxy'] || env['NO_PROXY'] || '';
  if (effective === '*') return;
  const existing = effective.split(',').map(value => value.trim()).filter(Boolean);
  const seen = new Set(existing.map(value => value.toLowerCase()));
  for (const entry of [...LOOPBACK_NO_PROXY_ENTRIES, host]) {
    if (seen.has(entry.toLowerCase())) continue;
    existing.push(entry);
    seen.add(entry.toLowerCase());
  }
  const value = existing.join(',');
  env['NO_PROXY'] = value;
  env['no_proxy'] = value;
}

export function wrapperRequiresServer(env: NodeJS.ProcessEnv): boolean {
  return env[REQUIRE_SERVER_ENV] === '1';
}

export function computeWrapperEnv(
  baseEnv: NodeJS.ProcessEnv,
  state: ServerRuntimeState | null,
  launchTicket?: string,
): NodeJS.ProcessEnv {
  const baseline = networkEnvBaseline(baseEnv);
  const env: NodeJS.ProcessEnv = { ...baseline };
  // No live server: launch claude completely untouched — a down server must
  // never break launching claude.
  if (!state) {
    clearInheritedBuiltinOverrides(env, baseEnv);
    return env;
  }

  clearInheritedBuiltinOverrides(env, baseEnv);

  delete env['CLODEX_NATIVE_CONTEXT_OWNER'];
  const inheritedCompactionMode = baseEnv['CLODEX_COMPACTION_MODE'];
  if (isCompactionMode(inheritedCompactionMode)) {
    if (inheritedCompactionMode === 'openai-locked') {
      env['CLODEX_NATIVE_CONTEXT_OWNER'] = '1';
    }
  } else if (state.nativeContextOwner) {
    // Standalone servers predating per-session modes publish ownership here.
    env['CLODEX_NATIVE_CONTEXT_OWNER'] = '1';
  }
  setAnthropicCustomHeader(
    env,
    NATIVE_CONTEXT_HEADER,
    state.mode === 'endpoint' ? state.nativeContextToken : undefined,
  );
  const retriesDisabled = baseEnv['CLAUDE_CODE_MAX_RETRIES']?.trim() === '0'
    || baseEnv['CLODEX_UPSTREAM_MAX_RETRIES']?.trim() === '0';
  setAnthropicCustomHeader(env, UPSTREAM_MAX_RETRIES_HEADER, retriesDisabled ? '0' : undefined);

  if (state.mode === 'proxy') {
    // Selective MITM: claude keeps its own Anthropic credentials; the proxy
    // routes clodex:/alias models to OpenAI and passes everything else through.
    const ticket = launchTicket ?? env[LAUNCH_TICKET_ENV];
    const proxyUrl = ticket
      ? `http://clodex:${encodeURIComponent(ticket)}@127.0.0.1:${state.port}`
      : `http://127.0.0.1:${state.port}`;
    if (ticket) env[LAUNCH_TICKET_ENV] = ticket;
    delete env['ANTHROPIC_BASE_URL'];
    for (const name of PROXY_ENV_VARS) env[name] = proxyUrl;
    if (state.caPath) env['NODE_EXTRA_CA_CERTS'] = state.caPath;
    applyBuiltinModelOverridesWithProvenance(env, state.builtinModelOverrides, baseEnv);
    removeAnthropicProxyBypass(env);
    applyClaudeProxyReliabilityEnv(env);
    applyClodexClaudeFastModeEnv(env);
    recordNetworkEnvMutation(baseline, env);
    return env;
  }

  // Endpoint gateway: only Claude's Anthropic API requests use the daemon.
  // Keep Claude's own subscription credentials intact; the signed launch
  // ticket authenticates this local hop independently.
  env['ANTHROPIC_BASE_URL'] = `http://127.0.0.1:${state.port}`;
  addGatewayNoProxyBypass(env, env['ANTHROPIC_BASE_URL']);
  const ticket = launchTicket ?? env[LAUNCH_TICKET_ENV];
  if (ticket) {
    env[LAUNCH_TICKET_ENV] = ticket;
    setAnthropicCustomHeader(env, LAUNCH_TICKET_HEADER, ticket);
  } else {
    delete env[LAUNCH_TICKET_ENV];
    setAnthropicCustomHeader(env, LAUNCH_TICKET_HEADER, undefined);
  }
  applyBuiltinModelOverridesWithProvenance(env, {
    fable: claudeCodeClientModelId('claude-fable-5-1'),
    ...state.builtinModelOverrides,
  }, baseEnv);
  applyClaudeProxyReliabilityEnv(env);
  applyClodexClaudeFastModeEnv(env);
  recordNetworkEnvMutation(baseline, env);
  return env;
}
