import pc from 'picocolors';
import * as p from '@clack/prompts';
import { findClaudeBinary, launchClaude } from '../runtime/launch.js';
import { loadPreferences, recordLaunchSelection, savePreferences } from '../config/config.js';
import {
  getSessionLogPath,
  prepareClaudeTraceLog,
  printTraceLog,
} from '../observability/trace-log.js';
import {
  normalizeClaudeAgentArgs,
  planLaunchWizard,
  wantsCleanAgentStdout,
} from '../runtime/launch-target.js';
import {
  loadHttpProxyRoutes,
  type LoadedHttpProxyRoutes,
} from '../http-proxy/index.js';
import { httpProxyModelId } from '../http-proxy/routes.js';
import { runLaunchPatchCheck } from '../patcher/index.js';
import { ensureDaemonRunning } from '../daemon/index.js';
import { daemonControlRequest } from '../daemon/control-client.js';
import { computeWrapperEnv } from '../runtime/wrapper-env.js';
import { resolveCliRuntimePaths } from './runtime-paths.js';
import type { CliRuntimePaths } from './runtime-paths.js';
import { normalizeRouteLookupId, stripOneMContextSuffix } from '../models/context-model-id.js';
import { resolveCompactionMode, type CompactionMode } from '../compaction-mode.js';
import {
  applyClaudeCompactionModeEnv,
  syncClaudeModelPickerSettings,
} from '../runtime/claude-settings.js';
import type { ParsedArgs, UserPreferences } from '../types.js';

interface LaunchAttachRequest {
  accountId?: string;
  fast?: true;
  compactionMode: CompactionMode;
}

interface ExplicitLaunchTarget {
  providerId: string;
  modelId: string;
}

export type DaemonLaunchResolution =
  | { launchModel: string; routeId?: string }
  | { error: string };

type DaemonLaunchCommandResolution =
  | { error: string; target?: ExplicitLaunchTarget }
  | {
      launchModel: string;
      routeId?: string;
      target?: ExplicitLaunchTarget;
      loaded: LoadedHttpProxyRoutes;
    };

function requestedClaudeModel(args: string[]): string | undefined {
  let index = -1;
  for (let cursor = 0; cursor < args.length; cursor += 1) {
    const arg = args[cursor]!;
    if (arg === '--model' || arg.startsWith('--model=')) index = cursor;
  }
  if (index < 0) return undefined;
  const flag = args[index]!;
  return stripOneMContextSuffix(
    flag.includes('=') ? flag.slice(flag.indexOf('=') + 1) : (args[index + 1] ?? ''),
  ).trim() || undefined;
}

function favoriteMatches(
  favorite: { providerId: string; modelId: string },
  target: ExplicitLaunchTarget,
): boolean {
  return favorite.providerId === target.providerId
    && favorite.modelId === target.modelId;
}

/** Resolve the exact live daemon route, then prefer the last active alias for it. */
export function resolveDaemonLaunchModel(
  loaded: LoadedHttpProxyRoutes,
  target?: ExplicitLaunchTarget,
  requestedModel?: string,
  preferences: Pick<UserPreferences, 'lastProvider' | 'lastModel'> = {},
): DaemonLaunchResolution {
  const selectedTarget = target ?? (!requestedModel && preferences.lastProvider && preferences.lastModel
    ? { providerId: preferences.lastProvider, modelId: preferences.lastModel }
    : undefined);
  if (selectedTarget) {
    const expectedRouteId = normalizeRouteLookupId(
      httpProxyModelId(selectedTarget.providerId, selectedTarget.modelId),
    );
    const route = loaded.routes.find(candidate => (
      normalizeRouteLookupId(candidate.aliasId) === expectedRouteId
    ));
    if (!route) {
      const label = `${selectedTarget.providerId} / ${selectedTarget.modelId}`;
      if (loaded.unavailable.some(favorite => favoriteMatches(favorite, selectedTarget))) {
        return { error: `Enabled daemon model is unavailable or missing credentials: ${label}` };
      }
      if (loaded.unsupported.some(favorite => favoriteMatches(favorite, selectedTarget))) {
        return { error: `Enabled model cannot run through the Clodex daemon: ${label}` };
      }
      return {
        error: `Model is not enabled for the Clodex daemon: ${label}. Enable it with clodex models.`,
      };
    }
    const alias = loaded.aliases.findLast(candidate => (
      normalizeRouteLookupId(candidate.routeId) === expectedRouteId
    ));
    return { launchModel: alias?.name ?? route.aliasId, routeId: route.aliasId };
  }

  const defaultRoute = loaded.routes[0];
  const defaultAlias = defaultRoute
    ? loaded.aliases.findLast(candidate => (
      normalizeRouteLookupId(candidate.routeId) === normalizeRouteLookupId(defaultRoute.aliasId)
    ))
    : undefined;
  const launchModel = requestedModel ?? defaultAlias?.name ?? defaultRoute?.aliasId;
  return launchModel
    ? { launchModel }
    : { error: 'No compatible model is configured for the persistent daemon.' };
}

function explicitLaunchTarget(parsed: ParsedArgs): ExplicitLaunchTarget | { error: string } | undefined {
  if (!parsed.launchProvider && !parsed.launchModel) return undefined;
  const plan = planLaunchWizard({
    explicit: { providerId: parsed.launchProvider, modelId: parsed.launchModel },
    childArgs: [],
    agent: 'claude',
    prefs: {},
  });
  if (plan.error || !plan.target?.providerId || !plan.target.modelId) {
    return { error: plan.error ?? 'Both --provider and --model are required.' };
  }
  return {
    providerId: plan.target.providerId,
    modelId: stripOneMContextSuffix(plan.target.modelId),
  };
}

async function loadDaemonLaunchResolution(
  parsed: ParsedArgs,
  claudeArgs: string[],
): Promise<DaemonLaunchCommandResolution> {
  const target = explicitLaunchTarget(parsed);
  if (target && 'error' in target) return target;
  const requestedModel = requestedClaudeModel(claudeArgs);
  if (target && requestedModel) {
    return { error: 'Choose the boot model with either Clodex --provider/--model or Claude --model, not both.' };
  }
  let loaded: LoadedHttpProxyRoutes;
  try {
    loaded = await loadHttpProxyRoutes();
  } catch (error) {
    return {
      error: `Could not load the daemon model catalog: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const resolution = resolveDaemonLaunchModel(loaded, target, requestedModel, loadPreferences());
  if ('error' in resolution) return target ? { ...resolution, target } : resolution;
  return target
    ? { ...resolution, target, loaded }
    : { ...resolution, loaded };
}

function printDaemonDryRun(
  resolution: DaemonLaunchCommandResolution,
  fast: boolean,
): void {
  if ('error' in resolution) return;
  console.log('');
  console.log(pc.bold(pc.cyan('  DRY RUN — would execute through the shared daemon:')));
  console.log('');
  if (resolution.target) {
    console.log(`  ${pc.bold('Provider:')}     ${resolution.target.providerId}`);
    console.log(`  ${pc.bold('Model:')}        ${resolution.target.modelId}`);
  }
  console.log(`  ${pc.bold('Claude model:')} ${resolution.launchModel}`);
  if (fast) console.log(`  ${pc.bold('Processing:')}   Fast requested (OpenAI OAuth routes only)`);
  console.log('');
  console.log(pc.dim('  (dry run complete — the daemon and Claude Code were NOT started)'));
  console.log('');
}

async function runClaudeDaemonEndpointCommand(
  parsed: ParsedArgs,
  claudeArgs: string[],
  agentStdout: boolean,
  runtimePaths: CliRuntimePaths,
): Promise<number> {
  const resolution = await loadDaemonLaunchResolution(parsed, claudeArgs);
  if ('error' in resolution) {
    p.log.error(resolution.error);
    return 1;
  }
  if (parsed.dryRun) {
    printDaemonDryRun(resolution, parsed.fast === true);
    return 0;
  }

  let runtime: Awaited<ReturnType<typeof ensureDaemonRunning>>;
  try {
    runtime = await ensureDaemonRunning(runtimePaths.cliPath);
  } catch (error) {
    p.log.error(`Failed to start the Clodex daemon: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  let launchTicket: string | undefined;
  const preferences = loadPreferences();
  const compactionMode = resolveCompactionMode(
    parsed.compactionMode,
    preferences.compactionMode,
  );
  try {
    const body: LaunchAttachRequest = { compactionMode };
    if (process.env['CLODEX_ACCOUNT']) body.accountId = process.env['CLODEX_ACCOUNT'];
    if (parsed.fast) body.fast = true;
    const attached = await daemonControlRequest<{ ticket: string } | null>(
      '/v1/launches/attach',
      {
        method: 'POST',
        body,
        socketPath: runtime.controlSocketPath,
        timeoutMs: 5_000,
      },
    );
    launchTicket = attached?.ticket;
    if (!launchTicket) throw new Error('the daemon did not issue a launch ticket');
  } catch (error) {
    p.log.error(`Could not attach this Claude session: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  if (resolution.target) {
    recordLaunchSelection(
      'claude',
      resolution.target.providerId,
      resolution.target.modelId,
      preferences,
    );
  }
  const childEnv = computeWrapperEnv(process.env, runtime, launchTicket);
  if (parsed.fast) childEnv['CLODEX_CLAUDE_FAST_DEFAULT'] = '1';
  childEnv['CLODEX_COMPACTION_MODE'] = compactionMode;
  childEnv['CLODEX_REQUIRE_SERVER'] = '1';
  childEnv['CLAUDE_CODE_PROCESS_WRAPPER'] ??= runtimePaths.processWrapperPath;
  applyClaudeCompactionModeEnv(childEnv, resolution.loaded.routes, compactionMode);
  if (!agentStdout) {
    p.log.info(
      `Using ${resolution.launchModel} through the shared Clodex daemon proxy on port ${runtime.port}.`,
    );
  }
  const debugLogPath = parsed.trace
    ? prepareClaudeTraceLog(getSessionLogPath('claude-debug'))
    : undefined;
  const traceArgs = debugLogPath ? ['--debug-file', debugLogPath] : [];
  try {
    syncClaudeModelPickerSettings(resolution.loaded.routes, resolution.loaded.aliases, {
      env: childEnv,
    });
  } catch (error) {
    p.log.error(`Could not update the isolated Claude model picker: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const exitCode = await launchClaude(
    childEnv,
    requestedClaudeModel(claudeArgs) ? undefined : resolution.launchModel,
    [...traceArgs, ...claudeArgs],
  );
  if (debugLogPath) printTraceLog(debugLogPath);
  return exitCode;
}

export async function runClaudeCommand(
  parsed: ParsedArgs,
  runtimePaths: CliRuntimePaths = resolveCliRuntimePaths(import.meta.url),
): Promise<number> {
  const claudeArgs = normalizeClaudeAgentArgs(parsed.claudeArgs);
  const agentStdout = wantsCleanAgentStdout('claude', claudeArgs);

  if (!findClaudeBinary()) {
    console.error(pc.red('\nError: claude binary not found on PATH.\n'));
    console.error('Install Claude Code:');
    console.error('  bun add --global @anthropic-ai/claude-code\n');
    return 1;
  }
  if (parsed.bridgeMode === 'proxy') {
    p.log.error('clodex claude uses one persistent endpoint; --proxy is only available to clodex server.');
    return 1;
  }
  if (parsed.bridgeMode === 'endpoint' && parsed.saveBridgeMode && !parsed.dryRun) {
    savePreferences({ claudeBridgeMode: 'endpoint' });
  }

  const patchReady = await runLaunchPatchCheck({ agentStdout, dryRun: parsed.dryRun });
  if (!patchReady) return 1;
  return runClaudeDaemonEndpointCommand(parsed, claudeArgs, agentStdout, runtimePaths);
}
