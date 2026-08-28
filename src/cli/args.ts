import * as p from '@clack/prompts';
import { readFileSync } from 'node:fs';
import type { ParsedArgs, UserPreferences } from '../types.js';
import { isObject, isString } from '../runtime/type-guards.js';
import { restartDaemonIfRunning } from '../daemon/index.js';
import { getConfigPath, getProvidersPath } from '../config/paths.js';
import { resolveCliRuntimePaths } from './runtime-paths.js';
import {
  DEFAULT_UNSUPPORTED_EFFORT_POLICY,
  UNSUPPORTED_EFFORT_POLICIES,
  isUnsupportedEffortPolicy,
} from '../models/effort-policy.js';
import {
  COMPACTION_MODES,
  isCompactionMode,
  resolveCompactionMode,
} from '../compaction-mode.js';
import { loadPreferences } from '../config/config.js';
import { loadHttpProxyRoutes } from '../http-proxy/index.js';
import {
  getClaudeSettingsPath,
  syncClaudeModelPickerSettings,
} from '../runtime/claude-settings.js';

const STARTER_CLAUDE_FLAGS = new Set(['--dry-run', '--trace', '--fast', '--endpoint', '--proxy', '--save-mode', '--help', '-h', '--version', '-v']);
const CLODEX_LAUNCH_FLAGS = new Set(['--provider', '--model']);

function readCatalogFile(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

function routingPreferencesSnapshot(): string {
  const raw = readCatalogFile(getConfigPath());
  try {
    const preferences: UserPreferences | null = JSON.parse(raw);
    if (!preferences || !isObject(preferences)) return raw;
    const effortPolicy = isString(preferences.effortPolicy)
      && isUnsupportedEffortPolicy(preferences.effortPolicy)
      ? preferences.effortPolicy
      : DEFAULT_UNSUPPORTED_EFFORT_POLICY;
    return JSON.stringify({
      favoriteModels: preferences.favoriteModels,
      modelAliases: preferences.modelAliases,
      builtinModelOverrides: preferences.builtinModelOverrides,
      modelContextModes: preferences.modelContextModes,
      effortPolicy,
    });
  } catch {
    return raw;
  }
}

function daemonCatalogSnapshot(): string {
  return `${routingPreferencesSnapshot()}\0${readCatalogFile(getProvidersPath())}`;
}

export async function runCatalogCommand(
  run: () => Promise<number>,
  cliPath = resolveCliRuntimePaths(import.meta.url).cliPath,
): Promise<number> {
  const before = daemonCatalogSnapshot();
  const result = await run();
  if (result !== 0 || daemonCatalogSnapshot() === before) return result;
  let settingsSyncFailed = false;
  if (getClaudeSettingsPath()) {
    try {
      const loaded = await loadHttpProxyRoutes();
      syncClaudeModelPickerSettings(loaded.routes, loaded.aliases, {
        compactionMode: resolveCompactionMode(
          process.env['CLODEX_COMPACTION_MODE'],
          loadPreferences().compactionMode,
        ),
      });
    } catch (error) {
      settingsSyncFailed = true;
      p.log.error(
        `Saved the catalog, but the isolated Claude model picker could not update: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  try {
    const restarted = await restartDaemonIfRunning(cliPath);
    if (restarted) p.log.info('Reloaded the persistent daemon catalog.');
  } catch (error) {
    p.log.error(
      `Saved the catalog, but the Clodex daemon could not reload it: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return 1;
  }
  return settingsSyncFailed ? 1 : result;
}

function parseClodexLaunchFlag(
  arg: string,
  rest: string[],
  index: number,
  parsed: ParsedArgs,
): number | 'error' {
  if (arg === '--provider' || arg === '--model') {
    const value = rest[index + 1];
    if (!value || value.startsWith('-')) {
      parsed.error = `Missing value for ${arg}`;
      return 'error';
    }
    if (arg === '--provider') parsed.launchProvider = value;
    else parsed.launchModel = value;
    return index + 1;
  }
  if (arg.startsWith('--provider=')) {
    parsed.launchProvider = arg.slice('--provider='.length);
    return index;
  }
  if (arg.startsWith('--model=')) {
    parsed.launchModel = arg.slice('--model='.length);
    return index;
  }
  return index;
}

function tryConsumeClodexLaunchFlag(
  arg: string,
  rest: string[],
  index: number,
  parsed: ParsedArgs,
): { next: number } | { error: true } | null {
  if (!CLODEX_LAUNCH_FLAGS.has(arg) && !arg.startsWith('--provider=') && !arg.startsWith('--model=')) {
    return null;
  }
  const next = parseClodexLaunchFlag(arg, rest, index, parsed);
  if (next === 'error') return { error: true };
  return { next };
}

function consumeServerOptionValue(
  arg: string,
  rest: string[],
  index: number,
  flag: string,
  parsed: ParsedArgs,
): { value: string; next: number } | null {
  if (arg.startsWith(`${flag}=`)) {
    return { value: arg.slice(flag.length + 1), next: index };
  }
  if (arg !== flag) return null;
  const value = rest[index + 1];
  if (!value || value.startsWith('--')) {
    parsed.error = `Missing value for ${flag}`;
    return null;
  }
  return { value, next: index + 1 };
}

function applyServerProvidersOption(value: string, parsed: ParsedArgs): void {
  const trimmed = value.trim();
  if (trimmed === 'all') {
    parsed.serverProvidersMode = 'all';
    parsed.serverProviderIds = undefined;
    return;
  }
  if (trimmed === 'favorites') {
    parsed.serverProvidersMode = 'favorites';
    parsed.serverProviderIds = undefined;
    return;
  }

  const ids = trimmed.split(',').map(id => id.trim()).filter(Boolean);
  if (ids.length === 0) {
    parsed.error = 'Missing provider ids for --providers';
    return;
  }
  parsed.serverProvidersMode = 'specific';
  parsed.serverProviderIds = ids;
}

function emptyParsed(command: ParsedArgs['command']): ParsedArgs {
  return {
    command,
    showHelp: false,
    showVersion: false,
    dryRun: false,
    trace: false,
    claudeArgs: [],
  };
}

function consumeBridgeModeFlag(arg: string, parsed: ParsedArgs): boolean {
  if (arg === '--endpoint') {
    parsed.bridgeMode = 'endpoint';
    return true;
  }
  if (arg === '--proxy') {
    parsed.bridgeMode = 'proxy';
    return true;
  }
  return false;
}

/** --save-mode is only meaningful with an explicit mode supported by the command. */
function validateSaveModeFlag(parsed: ParsedArgs): void {
  if (parsed.saveBridgeMode && !parsed.bridgeMode && !parsed.error) {
    parsed.error = parsed.command === 'claude'
      ? '--save-mode is retained for compatibility and must be combined with --endpoint'
      : '--save-mode saves the server bridge mode — combine it with --endpoint or --proxy';
  }
}

export function parseArgs(args: string[]): ParsedArgs {
  if (args.length === 0) return emptyParsed('root');

  const [first, ...rest] = args;

  if (first === '--help' || first === '-h') {
    return { ...emptyParsed('root'), showHelp: true };
  }
  if (first === '--version' || first === '-v') {
    return { ...emptyParsed('root'), showVersion: true };
  }

  if (first === 'start' || first === 'stop') {
    const parsed = emptyParsed(first);
    if (rest.length > 0) parsed.error = `Unknown ${first} option: ${rest[0]}`;
    return parsed;
  }

  if (first === 'profiles') {
    const parsed = emptyParsed('profiles');
    for (const arg of rest) {
      if (arg === '--version' || arg === '-v') parsed.showVersion = true;
      else parsed.claudeArgs.push(arg);
    }
    return parsed;
  }

  if (first === 'server') {
    const parsed = emptyParsed('server');
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!;
      if (arg === '--help' || arg === '-h') parsed.showHelp = true;
      else if (arg === '--version' || arg === '-v') parsed.showVersion = true;
      else if (consumeBridgeModeFlag(arg, parsed)) continue;
      else if (arg === '--save-mode') parsed.saveBridgeMode = true;
      else if (arg === '--ws-diagnostics') parsed.serverWsDiagnostics = true;
      else if (arg === '--no-discovery') parsed.serverNoDiscovery = true;
      else if (arg === '--quick' || arg === '--saved') parsed.serverQuick = true;
      else if (arg === '--mask-gateway-ids') parsed.serverMaskGatewayIds = true;
      else if (arg === '--no-mask-gateway-ids') parsed.serverMaskGatewayIds = false;
      else if (arg === '--listen' || arg.startsWith('--listen=')) {
        const consumed = consumeServerOptionValue(arg, rest, i, '--listen', parsed);
        if (!consumed) return parsed;
        if (consumed.value !== 'local' && consumed.value !== 'network') {
          parsed.error = '--listen must be "local" or "network"';
          return parsed;
        }
        parsed.serverListenMode = consumed.value;
        i = consumed.next;
      }
      else if (arg === '--providers' || arg.startsWith('--providers=')) {
        const consumed = consumeServerOptionValue(arg, rest, i, '--providers', parsed);
        if (!consumed) return parsed;
        applyServerProvidersOption(consumed.value, parsed);
        if (parsed.error) return parsed;
        i = consumed.next;
      }
      else if (arg === '--password' || arg.startsWith('--password=')) {
        const consumed = consumeServerOptionValue(arg, rest, i, '--password', parsed);
        if (!consumed) return parsed;
        parsed.serverPassword = consumed.value;
        i = consumed.next;
      }
      else if (arg === '--port' || arg.startsWith('--port=')) {
        const consumed = consumeServerOptionValue(arg, rest, i, '--port', parsed);
        if (!consumed) return parsed;
        const port = Number(consumed.value);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          parsed.error = '--port must be an integer between 1 and 65535';
          return parsed;
        }
        parsed.serverPort = port;
        i = consumed.next;
      }
      else if (!parsed.error) parsed.error = `Unknown server option: ${arg}`;
    }
    validateSaveModeFlag(parsed);
    return parsed;
  }

  if (first === 'daemon') {
    const parsed = emptyParsed('daemon');
    parsed.claudeArgs = rest;
    if (rest.includes('--help') || rest.includes('-h')) parsed.showHelp = true;
    if (rest.includes('--version') || rest.includes('-v')) parsed.showVersion = true;
    return parsed;
  }

  if (first === 'accounts') {
    const parsed = emptyParsed('accounts');
    parsed.claudeArgs = rest;
    if (rest.includes('--help') || rest.includes('-h')) parsed.showHelp = true;
    if (rest.includes('--version') || rest.includes('-v')) parsed.showVersion = true;
    return parsed;
  }

  if (first === 'models' || first === 'favorites') {
    const parsed = emptyParsed('models');
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!;
      if (arg === '--help' || arg === '-h') parsed.showHelp = true;
      else if (arg === '--version' || arg === '-v') parsed.showVersion = true;
      else if (arg === '--list') parsed.favoritesList = true;
      else if (arg === '--save') parsed.contextSave = true;
      else if (arg === '--context' || arg.startsWith('--context=')) {
        const consumed = consumeServerOptionValue(arg, rest, i, '--context', parsed);
        if (!consumed) return parsed;
        parsed.contextStop = consumed.value;
        i = consumed.next;
      }
      else if (arg === '--alias' || arg.startsWith('--alias=')) {
        const consumed = consumeServerOptionValue(arg, rest, i, '--alias', parsed);
        if (!consumed) return parsed;
        parsed.favoritesAlias = consumed.value;
        i = consumed.next;
      }
      else if (arg === '--unalias' || arg.startsWith('--unalias=')) {
        const consumed = consumeServerOptionValue(arg, rest, i, '--unalias', parsed);
        if (!consumed) return parsed;
        parsed.favoritesUnalias = consumed.value;
        i = consumed.next;
      }
      else if (arg === '--effort-policy' || arg.startsWith('--effort-policy=')) {
        const consumed = consumeServerOptionValue(arg, rest, i, '--effort-policy', parsed);
        if (!consumed) return parsed;
        if (!isUnsupportedEffortPolicy(consumed.value)) {
          parsed.error = `--effort-policy must be one of: ${UNSUPPORTED_EFFORT_POLICIES.join(', ')}`;
          return parsed;
        }
        parsed.effortPolicy = consumed.value;
        i = consumed.next;
      }
      else if (!parsed.error) parsed.error = `Unknown models option: ${arg}`;
    }
    if (parsed.effortPolicy !== undefined
      && (parsed.favoritesList || parsed.favoritesAlias || parsed.favoritesUnalias)) {
      parsed.error = '--effort-policy cannot be combined with --list, --alias, or --unalias';
    }
    return parsed;
  }

  if (first === 'providers') {
    const parsed = emptyParsed('providers');
    parsed.claudeArgs = [];
    for (const arg of rest) {
      if (arg === '--trace') parsed.trace = true;
      else if (arg === '--help' || arg === '-h') parsed.showHelp = true;
      else if (arg === '--version' || arg === '-v') parsed.showVersion = true;
      else parsed.claudeArgs.push(arg);
    }
    return parsed;
  }

  if (first === 'patch') {
    const parsed = emptyParsed('patch');
    for (const arg of rest) {
      if (arg === '--help' || arg === '-h') parsed.showHelp = true;
      else if (arg === '--version' || arg === '-v') parsed.showVersion = true;
      else if (arg === '--restore') parsed.patchRestore = true;
      else if (arg === '--trace') parsed.trace = true;
      else if (!parsed.error) parsed.error = `Unknown patch option: ${arg}`;
    }
    return parsed;
  }

  if (first !== 'claude') {
    return {
      ...emptyParsed('root'),
      error: first?.startsWith('-') ? `Unknown root option: ${first}` : `Unknown command: ${first}`,
    };
  }

  const parsed = emptyParsed('claude');
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === '--') {
      parsed.claudeArgs.push(...rest.slice(i + 1));
      break;
    }

    if (arg === '--compaction' || arg.startsWith('--compaction=')) {
      const consumed = consumeServerOptionValue(arg, rest, i, '--compaction', parsed);
      if (!consumed) return parsed;
      if (!isCompactionMode(consumed.value)) {
        parsed.error = `--compaction must be one of: ${COMPACTION_MODES.join(', ')}`;
        return parsed;
      }
      parsed.compactionMode = consumed.value;
      i = consumed.next;
      continue;
    }

    const consumed = tryConsumeClodexLaunchFlag(arg, rest, i, parsed);
    if (consumed !== null) {
      if ('error' in consumed) return parsed;
      i = consumed.next;
      continue;
    }

    if (!STARTER_CLAUDE_FLAGS.has(arg)) {
      parsed.claudeArgs.push(arg);
      continue;
    }

    if (arg === '--dry-run') parsed.dryRun = true;
    if (arg === '--trace') parsed.trace = true;
    if (arg === '--fast') parsed.fast = true;
    consumeBridgeModeFlag(arg, parsed);
    if (arg === '--save-mode') parsed.saveBridgeMode = true;
    if (arg === '--help' || arg === '-h') parsed.showHelp = true;
    if (arg === '--version' || arg === '-v') parsed.showVersion = true;
  }

  validateSaveModeFlag(parsed);
  return parsed;
}
