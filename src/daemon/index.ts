import pc from 'picocolors';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import {
  getAppHome,
  getDaemonControlSocketPath,
  getDaemonLaunchAgentPath,
  getLogsPath,
  getResponsesCheckpointsPath,
} from '../config/paths.js';
import { VERSION } from '../constants.js';
import {
  buildConfiguredHttpProxyOptions,
  loadHttpProxyRoutes,
} from '../http-proxy/index.js';
import {
  startHttpProxy,
  type HttpProxyHandle,
  type HybridRollingCheckpointStatus,
} from '../http-proxy/server.js';
import { routableBuiltinOverrides } from '../models/builtin-alias-env.js';
import { normalizeRouteLookupId } from '../models/context-model-id.js';
import {
  isPidAlive,
  registerServerRuntimeState,
  unregisterServerRuntimeState,
} from '../runtime/server-runtime.js';
import {
  diagnosticRecord,
  getInferenceRequestLogPath,
  getSessionLogPath,
  subscribeInferenceTrace,
  writeProxyLifecycleLog,
} from '../observability/trace-log.js';
import { DaemonInferenceCollector } from './collector.js';
import { startIsolatedDaemonControlApi } from './control/isolated.js';
import { daemonControlRequest } from './control-client.js';
import {
  createDaemonRuntimeState,
  DAEMON_PROTOCOL_VERSION,
  type DaemonRuntimeState,
  readDaemonRuntimeState,
  removeDaemonRuntimeState,
  writeDaemonRuntimeState,
} from './runtime.js';
import {
  installDaemonLaunchAgent,
  uninstallDaemonLaunchAgent,
} from './launch-agent.js';
import { createDaemonAccountController } from './account-service.js';
import {
  catalogSupportsOpenAiNativeCompaction,
} from '../oauth/responses-compaction.js';
import { createDaemonSecondwindService } from './secondwind.js';
import { createDaemonClaudeModelController } from './model-service.js';
import { loadPreferences, savePreferences } from '../config/config.js';
import {
  diagnosticLogMode,
  shouldWriteDiagnosticEvent,
} from '../observability/diagnostic-log-mode.js';
import { resolveCompactionMode } from '../compaction-mode.js';
import { withRegistryWriteLock } from '../registry/lock.js';
import { createModelSwitchGuard } from './model-switch-guard.js';
import { applyClodexClaudeConfigDir } from '../runtime/claude-isolation.js';
import { readClaudeEffortLevel } from '../runtime/claude-settings.js';

interface DaemonStatusResponse {
  running: boolean;
  ready: boolean;
  version: string;
  pid: number;
  uptimeSeconds: number;
  port: number;
  activeSessions: number;
  websocket: {
    total: number;
    inFlight: number;
    established: number;
    nursery: number;
    isolated: number;
  };
  hybridRollingCheckpoints?: HybridRollingCheckpointStatus[];
}

export const DEFAULT_DAEMON_PORT = 17647;

export function resolveDaemonPort(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env['CLODEX_DAEMON_PORT']?.trim();
  if (!raw) return DEFAULT_DAEMON_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('CLODEX_DAEMON_PORT must be an integer between 1 and 65535');
  }
  return port;
}

export function daemonHelpText(): string {
  return `${pc.bold('clodex daemon')} v${VERSION}
Manage one persistent per-user Clodex process. The daemon owns the shared
authenticated endpoint, OpenAI WebSocket pools, compaction checkpoints, metrics, and
session diagnostics.

${pc.bold('Usage:')}
  clodex daemon install     Install and start the macOS LaunchAgent
  clodex daemon start       Start the daemon if it is not running
  clodex daemon run         Run the Clodex daemon in the foreground
  clodex daemon status      Show service, session, and WebSocket status
  clodex daemon restart     Gracefully restart the daemon
  clodex daemon stop        Stop the current daemon
  clodex daemon uninstall   Stop and remove the LaunchAgent
  clodex daemon logs        Print daemon log paths

Run bare ${pc.bold('clodex')} to open the live Ink dashboard.
The existing ${pc.bold('clodex-claude')} wrapper automatically discovers the
daemon endpoint on its restart-stable port (default ${DEFAULT_DAEMON_PORT}).
Account switching is explicit; quota or auth errors never fail over to another
account.`;
}

function daemonIsAlive(): boolean {
  const runtime = readDaemonRuntimeState();
  return Boolean(runtime && isPidAlive(runtime.pid));
}

async function waitForDaemon(
  timeoutMs = 5_000,
  socketPath = getDaemonControlSocketPath(),
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  do {
    try {
      await daemonControlRequest('/v1/health', {
        socketPath,
        timeoutMs: Math.max(100, Math.min(750, deadline - Date.now())),
      });
      return true;
    } catch {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  } while (Date.now() < deadline);
  return false;
}

function runtimeMatchesInstall(
  runtime: DaemonRuntimeState,
  cliPath: string,
): boolean {
  return runtime.ready && runtimeBelongsToInstall(runtime, cliPath);
}

function runtimeBelongsToInstall(
  runtime: DaemonRuntimeState,
  cliPath: string,
): boolean {
  return runtime.protocolVersion === DAEMON_PROTOCOL_VERSION
    && runtime.version === VERSION
    && runtime.cliPath === cliPath
    && runtime.bunPath === process.execPath;
}

async function waitForReadyRuntime(
  starting: DaemonRuntimeState,
  cliPath: string,
  timeoutMs: number,
): Promise<DaemonRuntimeState | null> {
  const deadline = Date.now() + timeoutMs;
  if (!await waitForDaemon(timeoutMs, starting.controlSocketPath)) return null;
  do {
    const runtime = readDaemonRuntimeState();
    if (
      runtime
      && runtime.instanceId === starting.instanceId
      && runtime.pid === starting.pid
      && isPidAlive(runtime.pid)
      && runtimeMatchesInstall(runtime, cliPath)
    ) return runtime;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  return null;
}

export interface EnsureDaemonDependencies {
  startDaemon?: (cliPath: string) => Promise<void> | void;
}

async function ensureDaemonRunningLocked(
  cliPath: string,
  timeoutMs = 5_000,
  dependencies: EnsureDaemonDependencies = {},
): Promise<DaemonRuntimeState> {
  const running = readDaemonRuntimeState();
  if (running && isPidAlive(running.pid)) {
    if (runtimeBelongsToInstall(running, cliPath)) {
      const ready = await waitForReadyRuntime(
        running,
        cliPath,
        timeoutMs,
      );
      if (ready) return ready;
      throw new Error(
        `Clodex daemon pid ${running.pid} remained unavailable for ${timeoutMs}ms`,
      );
    }
    if (await waitForDaemon(Math.min(timeoutMs, 2_000), running.controlSocketPath)) {
      await daemonControlRequest('/v1/service/stop', {
        method: 'POST',
        body: { instanceId: running.instanceId },
        socketPath: running.controlSocketPath,
        timeoutMs: 1_000,
      });
      const deadline = Date.now() + timeoutMs;
      while (isPidAlive(running.pid) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      if (isPidAlive(running.pid)) {
        throw new Error(`old Clodex daemon pid ${running.pid} did not stop during upgrade`);
      }
    } else {
      throw new Error(
        `old Clodex daemon pid ${running.pid} is alive but its isolated control plane is unavailable`,
      );
    }
  }

  const stale = readDaemonRuntimeState();
  if (stale && isPidAlive(stale.pid)) {
    throw new Error(
      `Clodex daemon pid ${stale.pid} is running but its control socket is unavailable`,
    );
  }
  if (stale) removeDaemonRuntimeState(stale.instanceId);

  if (dependencies.startDaemon) {
    await dependencies.startDaemon(cliPath);
  } else if (process.platform === 'darwin') {
    installDaemonLaunchAgent(cliPath);
  } else {
    const child = spawn(process.execPath, [cliPath, 'daemon', 'run'], {
      detached: true,
      stdio: 'ignore',
      env: process.env,
    });
    child.unref();
  }
  if (!await waitForDaemon(timeoutMs)) {
    throw new Error('Clodex daemon did not become ready');
  }
  const runtime = readDaemonRuntimeState();
  if (!runtime || !isPidAlive(runtime.pid)) {
    throw new Error('Clodex daemon started without publishing valid runtime state');
  }
  const ready = await waitForReadyRuntime(runtime, cliPath, timeoutMs);
  if (!ready) {
    throw new Error('Clodex daemon started without publishing ready runtime state');
  }
  return ready;
}

function withDaemonStartupLock<T>(
  operation: () => Promise<T> | T,
): Promise<T> {
  return withRegistryWriteLock(operation, {
    lockPath: join(getAppHome(), 'daemon-start.lock'),
  });
}

export async function ensureDaemonRunning(
  cliPath: string,
  timeoutMs = 5_000,
  dependencies: EnsureDaemonDependencies = {},
): Promise<DaemonRuntimeState> {
  const running = readDaemonRuntimeState();
  if (
    running
    && isPidAlive(running.pid)
    && runtimeBelongsToInstall(running, cliPath)
  ) {
    const ready = await waitForReadyRuntime(running, cliPath, timeoutMs);
    if (ready) return ready;
    throw new Error(
      `Clodex daemon pid ${running.pid} remained unavailable for ${timeoutMs}ms`,
    );
  }
  return withDaemonStartupLock(
    () => ensureDaemonRunningLocked(cliPath, timeoutMs, dependencies),
  );
}

export async function stopDaemon(timeoutMs = 5_000): Promise<boolean> {
  const runtime = readDaemonRuntimeState();
  if (!runtime || !isPidAlive(runtime.pid)) {
    if (runtime) removeDaemonRuntimeState(runtime.instanceId);
    return false;
  }
  await daemonControlRequest('/v1/service/stop', {
    method: 'POST',
    body: { instanceId: runtime.instanceId },
    socketPath: runtime.controlSocketPath,
    timeoutMs: 1_000,
  });
  const deadline = Date.now() + timeoutMs;
  while (isPidAlive(runtime.pid) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  if (isPidAlive(runtime.pid)) {
    throw new Error(`Clodex daemon pid ${runtime.pid} did not stop within ${timeoutMs}ms`);
  }
  return true;
}

export interface RestartDaemonDependencies {
  readRuntime?: () => DaemonRuntimeState | null;
  isAlive?: (pid: number) => boolean;
  request?: (path: string, options?: Parameters<typeof daemonControlRequest>[1]) => Promise<void>;
  ensureRunning?: (cliPath: string, timeoutMs?: number) => Promise<DaemonRuntimeState>;
}

export async function restartDaemonIfRunning(
  cliPath: string,
  timeoutMs = 10_000,
  dependencies: RestartDaemonDependencies = {},
): Promise<boolean> {
  const readRuntime = dependencies.readRuntime ?? readDaemonRuntimeState;
  const isAlive = dependencies.isAlive ?? isPidAlive;
  const request = dependencies.request ?? (async (path, options) => {
    await daemonControlRequest(path, options);
  });
  const ensureRunning = dependencies.ensureRunning ?? ensureDaemonRunning;
  const previous = readRuntime();
  if (!previous || !isAlive(previous.pid)) return false;
  await request('/v1/service/restart', {
    method: 'POST',
    socketPath: previous.controlSocketPath,
    timeoutMs: 1_000,
  });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await request('/v1/health', { timeoutMs: 300 });
      const current = readRuntime();
      if (
        current
        && current.instanceId !== previous.instanceId
        && isAlive(current.pid)
        && runtimeMatchesInstall(current, cliPath)
      ) return true;
    } catch {
      // Expected while the listener is being replaced.
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const current = await ensureRunning(cliPath, Math.max(1_000, deadline - Date.now()));
  if (
    current.instanceId === previous.instanceId
    || !isAlive(current.pid)
    || !runtimeMatchesInstall(current, cliPath)
  ) {
    throw new Error(`Clodex daemon restart did not replace instance ${previous.instanceId}`);
  }
  return true;
}

function formatStatus(status: DaemonStatusResponse): string {
  const ws = status.websocket;
  return [
    `${pc.green('●')} clodex ${status.version} ready (pid ${status.pid}, endpoint ${status.port})`,
    `  uptime: ${Math.floor(status.uptimeSeconds / 60)}m · active sessions: ${status.activeSessions}`,
    `  WebSockets: ${ws.total} total · ${ws.inFlight} in-flight · ${ws.established} established · ${ws.nursery} nursery · ${ws.isolated} isolated`,
    ...(status.hybridRollingCheckpoints ?? []).map(checkpoint => (
      `  Hybrid checkpoint: ${checkpoint.ownerModel} ${checkpoint.state} · session ${checkpoint.sessionHash}`
      + (checkpoint.agentHash ? ` · agent ${checkpoint.agentHash}` : '')
    )),
  ].join('\n');
}

async function runDaemonProcess(): Promise<number> {
  applyClodexClaudeConfigDir(process.env);
  const previous = readDaemonRuntimeState();
  if (previous && isPidAlive(previous.pid) && previous.pid !== process.pid) {
    console.error(`Clodex daemon is already running (pid ${previous.pid})`);
    return 1;
  }
  if (previous) removeDaemonRuntimeState(previous.instanceId);

  const inferenceLogPath = getInferenceRequestLogPath();
  const webSocketDiagnosticsLogPath = getSessionLogPath(
    'daemon-websocket-diagnostics',
    'jsonl',
  );
  const collector = new DaemonInferenceCollector();
  const accounts = createDaemonAccountController();
  const secondwind = createDaemonSecondwindService(collector.metrics);
  const startupPreferences = loadPreferences();
  const startupCompactionMode = resolveCompactionMode(
    undefined,
    startupPreferences.compactionMode,
  );
  let activeDiagnosticLogMode = diagnosticLogMode(startupPreferences.diagnosticLogMode);
  const diagnosticLogs = {
    snapshot: () => ({ mode: activeDiagnosticLogMode }),
    setMode: (mode: typeof activeDiagnosticLogMode) => {
      activeDiagnosticLogMode = mode;
      savePreferences({ diagnosticLogMode: mode });
    },
  };
  const unsubscribeTrace = subscribeInferenceTrace(event => {
    collector.handle(event);
    secondwind.handleTrace(event);
  });

  let endpoint: HttpProxyHandle | undefined;
  let runtime: ReturnType<typeof createDaemonRuntimeState> | undefined;
  let restartRequested = false;
  const shouldRestart = () => restartRequested;
  let shutdownResolve: (() => void) | undefined;
  const shutdown = new Promise<void>(resolve => {
    shutdownResolve = resolve;
  });
  const requestShutdown = () => shutdownResolve?.();
  const requestRestart = () => {
    restartRequested = true;
    requestShutdown();
  };

  process.once('SIGINT', requestShutdown);
  process.once('SIGTERM', requestShutdown);

  try {
    const loaded = await loadHttpProxyRoutes();
    if (loaded.routes.length === 0) {
      throw new Error('No compatible favorite models are configured for the Clodex daemon');
    }
    const builtinModelOverrides = routableBuiltinOverrides(
      loaded.builtinModelOverrides,
      [...loaded.aliases.map(alias => alias.name), ...loaded.routes.map(route => route.aliasId)],
      message => console.warn(message),
      normalizeRouteLookupId,
    );
    const resolveRoute = (route: Parameters<typeof accounts.routeForTicket>[0], context: {
      launchTicket?: string;
    }) => accounts.routeForTicket(route, context.launchTicket);
    endpoint = await startHttpProxy({
      ...buildConfiguredHttpProxyOptions(
        loaded,
        resolveDaemonPort(),
        false,
        inferenceLogPath,
        undefined,
        webSocketDiagnosticsLogPath,
        resolveRoute,
        undefined,
        undefined,
        async context => secondwind.rewrite({
          requestId: context.route.modelFormat === 'anthropic'
            ? undefined
            : context.requestId,
          body: context.body,
          request: diagnosticRecord(context.request),
          sessionId: context.claudeSessionId
            ? context.claudeAgentId
              ? `${context.claudeSessionId}:${context.claudeAgentId}`
              : context.claudeSessionId
            : undefined,
          reportingSessionId: context.claudeSessionId,
          modelId: context.route.realModelId,
          processingMode: context.processingMode,
          recordMetrics: context.endpoint === 'messages',
        }),
      ),
      compactionModeForLaunchTicket: ticket => accounts.compactionModeForTicket(ticket),
      endpointMode: true,
      shouldLogWebSocketDiagnostic: event => shouldWriteDiagnosticEvent(
        activeDiagnosticLogMode,
        event,
      ),
    });
    let updateNativeCompactionCapability: ((capable: boolean) => void) | undefined;
    runtime = createDaemonRuntimeState({
      pid: process.pid,
      bunPath: process.execPath,
      cliPath: process.argv[1] ?? '',
      ready: false,
      mode: 'endpoint',
      port: endpoint.port,
      controlSocketPath: getDaemonControlSocketPath(),
      version: VERSION,
      builtinModelOverrides,
    });
    writeDaemonRuntimeState(runtime);
    registerServerRuntimeState({
      mode: 'endpoint',
      port: endpoint.port,
      pid: process.pid,
      builtinModelOverrides,
      startedAt: runtime.startedAt,
    });
    const models = createDaemonClaudeModelController(
      endpoint,
      overrides => {
        if (!runtime) return;
        runtime = { ...runtime, builtinModelOverrides: overrides };
        writeDaemonRuntimeState(runtime);
        registerServerRuntimeState({
          mode: 'endpoint',
          port: runtime.port,
          pid: runtime.pid,
          builtinModelOverrides: overrides,
          startedAt: runtime.startedAt,
        });
      },
      nextLoaded => {
        updateNativeCompactionCapability?.(catalogSupportsOpenAiNativeCompaction(
          nextLoaded.routes,
          { ...process.env, CLODEX_OPENAI_COMPACTION: '1' },
        ));
      },
    );

    const readyRuntime = { ...runtime, ready: true };
    const controlApi = await startIsolatedDaemonControlApi({
      socketPath: runtime.controlSocketPath,
      runtime: readyRuntime,
      collector,
      accounts,
      secondwind,
      diagnosticLogs,
      models,
      nativeCompactionCapable: catalogSupportsOpenAiNativeCompaction(loaded.routes, {
        ...process.env,
        CLODEX_OPENAI_COMPACTION: '1',
      }),
      compactionMode: startupCompactionMode,
      setCompactionMode: mode => savePreferences({ compactionMode: mode }),
      checkModelSwitch: createModelSwitchGuard({
        compactionModeForTicket: ticket => accounts.compactionModeForTicket(ticket),
        resolveNativeCompactionIdentity: (modelId, launchTicket) => (
          endpoint!.resolveNativeCompactionIdentity(
            modelId,
            launchTicket,
            readClaudeEffortLevel(process.env),
          )
        ),
        checkpointsDirectory: getResponsesCheckpointsPath(),
        waitForHybridCheckpoint: (request, timeoutMs) => (
          endpoint!.waitForHybridCheckpoint(request, timeoutMs)
        ),
      }),
      hybridRollingCheckpoints: () => endpoint!.hybridRollingCheckpoints(),
      requestRestart,
      requestStop: requestShutdown,
    });
    updateNativeCompactionCapability = controlApi.setNativeCompactionCapable;
    runtime = readyRuntime;
    writeDaemonRuntimeState(runtime);
    writeProxyLifecycleLog(inferenceLogPath, {
      event: 'proxy_started',
      pid: process.pid,
      parentPid: process.ppid,
      host: '127.0.0.1',
      port: endpoint.port,
      reason: 'persistent daemon',
    });
    console.log(
      `Clodex daemon ready (pid ${process.pid}, endpoint ${endpoint.port})`,
    );
    await shutdown;
  } catch (error) {
    console.error(`Clodex daemon failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    process.off('SIGINT', requestShutdown);
    process.off('SIGTERM', requestShutdown);
    unsubscribeTrace();
    secondwind.close();
    collector.metrics.close();
    if (runtime) removeDaemonRuntimeState(runtime.instanceId);
    unregisterServerRuntimeState(process.pid);
    // Do not close servers or flush logs. The CLI exits with the return code,
    // so stop and restart terminate every active connection immediately.
  }
  return shouldRestart() ? 75 : 0;
}

export async function runDaemonCommand(args: string[], cliPath: string): Promise<number> {
  const command = args.find(arg => !arg.startsWith('-')) ?? 'status';
  if (command === 'run') return runDaemonProcess();
  if (command === 'start') {
    try {
      const runtime = await ensureDaemonRunning(cliPath);
      console.log(
        `${pc.green('●')} Clodex daemon ready (pid ${runtime.pid}, endpoint ${runtime.port})`,
      );
      return 0;
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return 1;
    }
  }
  if (command === 'install') {
    const { path, ready } = await withDaemonStartupLock(async () => {
      const launchAgentPath = installDaemonLaunchAgent(cliPath);
      return { path: launchAgentPath, ready: await waitForDaemon() };
    });
    if (ready) {
      console.log(`${pc.green('●')} installed and started ${path}`);
      return 0;
    }
    console.error(`LaunchAgent installed at ${path}, but the Clodex daemon did not become ready`);
    return 1;
  }
  if (command === 'uninstall') {
    const removed = await withDaemonStartupLock(async () => {
      const launchAgentRemoved = uninstallDaemonLaunchAgent();
      if (daemonIsAlive()) await stopDaemon();
      return launchAgentRemoved;
    });
    console.log(removed ? 'Clodex daemon LaunchAgent removed.' : 'Clodex daemon LaunchAgent was not installed.');
    return 0;
  }
  if (command === 'restart') {
    try {
      if (!await restartDaemonIfRunning(cliPath)) {
        console.error('Clodex daemon is not running.');
        return 1;
      }
      console.log('Restarted Clodex daemon.');
      return 0;
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return 1;
    }
  }
  if (command === 'stop') {
    try {
      if (!await stopDaemon()) {
        console.log('Clodex daemon is not running.');
        return 0;
      }
      console.log('Stopped Clodex daemon.');
      return 0;
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return 1;
    }
  }
  if (command === 'logs') {
    console.log(`${getLogsPath()}/clodex-daemon.stdout.log`);
    console.log(`${getLogsPath()}/clodex-daemon.stderr.log`);
    console.log(getInferenceRequestLogPath());
    return 0;
  }
  if (command !== 'status') {
    console.error(`Unknown daemon command: ${command}`);
    console.log(daemonHelpText());
    return 1;
  }
  try {
    const status = await daemonControlRequest<DaemonStatusResponse>('/v1/status');
    console.log(args.includes('--json') ? JSON.stringify(status, null, 2) : formatStatus(status));
    return 0;
  } catch {
    console.log(`${pc.red('○')} Clodex daemon is not running`);
    console.log(`  LaunchAgent: ${getDaemonLaunchAgentPath()}`);
    return 1;
  }
}
