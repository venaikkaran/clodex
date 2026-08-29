import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { CompactionMode } from '../compaction-mode.js';
import {
  safeClodexClaudeChildPath,
  safeClodexClaudeConfigDir,
} from './claude-isolation.js';
import { PRE_MODEL_SWITCH_HOOK_COMMAND } from './model-switch-hook.js';
import {
  normalizeRouteLookupId,
  stripOneMContextSuffix,
} from '../models/context-model-id.js';
import { DEFAULT_CONTEXT_WINDOW } from '../models/context-window.js';
import {
  isCanonicalEffortLevel,
  type CanonicalEffortLevel,
} from '../models/effort-policy.js';
import { withRegistryWriteLockSync } from '../registry/lock.js';
import { isObject, isString } from './type-guards.js';

type ClaudeSettingValue = string | number | boolean | null | ClaudeSettingValue[] | ClaudeSettings;

interface ClaudeSettings {
  [key: string]: ClaudeSettingValue;
}

interface ModelPickerRoute {
  aliasId: string;
  displayName: string;
  contextWindow?: number;
}

interface ModelPickerAlias {
  name: string;
  routeId?: string;
  unavailableReason?: string;
}

export interface ClaudeModelPickerOption {
  [key: string]: string;
  model: string;
  label: string;
  description: string;
}

interface ClaudeHookCommand {
  command: string;
  args: string[];
}

interface SyncClaudeSettingsOptions {
  env?: NodeJS.ProcessEnv;
  modelSwitchHook?: ClaudeHookCommand;
}

const AUTO_COMPACT_CONTEXT_RATIO = 0.9;
const CLAUDE_ONE_M_CONTEXT_WINDOW = 1_000_000;
const CLODEX_PICKER_DESCRIPTION_PREFIX = 'Clodex: ';

function pickerModelId(modelId: string, contextWindow: number | undefined): string {
  const bare = stripOneMContextSuffix(modelId);
  return contextWindow !== undefined && contextWindow > DEFAULT_CONTEXT_WINDOW
    ? `${bare}[1m]`
    : bare;
}

export function buildClaudeModelPickerOptions(
  routes: readonly ModelPickerRoute[],
  aliases: readonly ModelPickerAlias[],
): ClaudeModelPickerOption[] {
  const routesById = new Map(
    routes.map(route => [normalizeRouteLookupId(route.aliasId), route]),
  );
  const representedRoutes = new Set<string>();
  const representedModels = new Set<string>();
  const options: ClaudeModelPickerOption[] = [];

  for (const alias of aliases) {
    if (alias.unavailableReason || !alias.routeId) continue;
    const routeKey = normalizeRouteLookupId(alias.routeId);
    const route = routesById.get(routeKey);
    if (!route) continue;
    const model = pickerModelId(alias.name, route.contextWindow);
    const modelKey = normalizeRouteLookupId(model).toLowerCase();
    if (representedModels.has(modelKey)) continue;
    representedRoutes.add(routeKey);
    representedModels.add(modelKey);
    options.push({
      model,
      label: alias.name,
      description: `${CLODEX_PICKER_DESCRIPTION_PREFIX}${route.displayName}`,
    });
  }

  for (const route of routes) {
    const routeKey = normalizeRouteLookupId(route.aliasId);
    if (representedRoutes.has(routeKey)) continue;
    const model = pickerModelId(route.aliasId, route.contextWindow);
    const modelKey = normalizeRouteLookupId(model).toLowerCase();
    if (representedModels.has(modelKey)) continue;
    representedRoutes.add(routeKey);
    representedModels.add(modelKey);
    options.push({
      model,
      label: route.displayName,
      description: `${CLODEX_PICKER_DESCRIPTION_PREFIX}${route.aliasId}`,
    });
  }

  return options;
}

/** Resolve only the isolated Claude home selected by the launcher. */
export function getClaudeSettingsPath(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const configDir = safeClodexClaudeConfigDir(env);
  if (!configDir) return undefined;
  safeClodexClaudeChildPath(configDir, 'settings.json');
  return join(configDir, 'settings.json');
}

function readClaudeSettings(path: string): ClaudeSettings {
  try {
    const parsed: ClaudeSettingValue = JSON.parse(readFileSync(path, 'utf8'));
    if (!isObject(parsed) || Array.isArray(parsed)) {
      throw new TypeError('the root value must be an object');
    }
    return parsed;
  } catch (error) {
    // SAFETY: Node filesystem errors expose an optional string code.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error(
      `Could not read Claude settings at ${path}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

/** Read only a verified effort selection from the isolated Claude settings. */
export function readClaudeEffortLevel(
  env: NodeJS.ProcessEnv = process.env,
): CanonicalEffortLevel | undefined {
  const path = getClaudeSettingsPath(env);
  if (!path) return undefined;
  const effort = readClaudeSettings(path)['effortLevel'];
  return isString(effort) && isCanonicalEffortLevel(effort) ? effort : undefined;
}

/** Read Claude's configured startup model from the isolated Claudex home. */
export function readClaudeDefaultModel(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const path = getClaudeSettingsPath(env);
  if (!path) return undefined;
  const model = readClaudeSettings(path)['model'];
  if (model === undefined) return undefined;
  if (!isString(model)) throw new TypeError('Claude setting "model" must be a string');
  return model.trim() || undefined;
}

function existingFileMode(path: string): number {
  try {
    return statSync(path).mode & 0o777;
  } catch {
    return 0o600;
  }
}

function validContextWindows(routes: readonly ModelPickerRoute[]): number[] {
  return routes
    .map(route => route.contextWindow)
    .filter((window): window is number => (
      typeof window === 'number' && Number.isFinite(window) && window > 0
    ));
}

function catalogClaudeEnv(
  current: ClaudeSettingValue | undefined,
  routes: readonly ModelPickerRoute[],
): ClaudeSettings {
  const next: ClaudeSettings = isObject(current) && !Array.isArray(current)
    ? { ...current }
    : {};
  // These are per-session values. Remove values written by older Clodex builds.
  delete next['DISABLE_AUTO_COMPACT'];
  delete next['CLAUDE_CODE_AUTO_COMPACT_WINDOW'];
  const contextWindows = validContextWindows(routes);
  if (contextWindows.length === 0) return next;

  next['CLAUDE_CODE_MAX_CONTEXT_TOKENS'] = String(
    contextWindows.some(window => window > DEFAULT_CONTEXT_WINDOW)
      ? CLAUDE_ONE_M_CONTEXT_WINDOW
      : DEFAULT_CONTEXT_WINDOW,
  );
  return next;
}

/** Apply context ownership to one Claude process, never to shared settings. */
export function applyClaudeCompactionModeEnv(
  env: NodeJS.ProcessEnv,
  routes: readonly ModelPickerRoute[],
  compactionMode: CompactionMode,
): void {
  const contextWindows = validContextWindows(routes);
  if (contextWindows.length > 0) {
    env['CLAUDE_CODE_MAX_CONTEXT_TOKENS'] = String(
      contextWindows.some(window => window > DEFAULT_CONTEXT_WINDOW)
        ? CLAUDE_ONE_M_CONTEXT_WINDOW
        : DEFAULT_CONTEXT_WINDOW,
    );
  }
  delete env['CLODEX_NATIVE_CONTEXT_OWNER'];
  if (compactionMode === 'openai-locked') {
    env['DISABLE_AUTO_COMPACT'] = '1';
    delete env['CLAUDE_CODE_AUTO_COMPACT_WINDOW'];
    env['CLODEX_NATIVE_CONTEXT_OWNER'] = '1';
    return;
  }
  delete env['DISABLE_AUTO_COMPACT'];
  if (contextWindows.length > 0) {
    env['CLAUDE_CODE_AUTO_COMPACT_WINDOW'] = String(
      Math.floor(Math.min(...contextWindows) * AUTO_COMPACT_CONTEXT_RATIO),
    );
  } else {
    delete env['CLAUDE_CODE_AUTO_COMPACT_WINDOW'];
  }
}

function pickerOptionModel(value: ClaudeSettingValue): string | undefined {
  if (!isObject(value) || Array.isArray(value)) return undefined;
  return isString(value['model']) ? value['model'] : undefined;
}

function isClodexPickerOption(
  value: ClaudeSettingValue,
  generatedModels: ReadonlySet<string>,
): boolean {
  if (!isObject(value) || Array.isArray(value)) return false;
  const model = pickerOptionModel(value);
  const description = value['description'];
  return (isString(description) && description.startsWith(CLODEX_PICKER_DESCRIPTION_PREFIX))
    || (model !== undefined && normalizeRouteLookupId(model).toLowerCase().startsWith('clodex:'))
    || (model !== undefined && generatedModels.has(normalizeRouteLookupId(model).toLowerCase()));
}

function isGeneratedModelSwitchHook(value: ClaudeSettingValue): boolean {
  if (!isObject(value) || Array.isArray(value) || value['type'] !== 'command') return false;
  const args = value['args'];
  return Array.isArray(args) && args.at(-1) === PRE_MODEL_SWITCH_HOOK_COMMAND;
}

function modelSwitchHooks(
  current: ClaudeSettingValue | undefined,
  command: ClaudeHookCommand,
): ClaudeSettings {
  const hooks: ClaudeSettings = isObject(current) && !Array.isArray(current)
    ? { ...current }
    : {};
  const configured = hooks['PreModelSwitch'];
  const existing = Array.isArray(configured) ? configured : [];
  const retained = existing.flatMap(group => {
    if (!isObject(group) || Array.isArray(group) || !Array.isArray(group['hooks'])) {
      return [group];
    }
    const handlers = group['hooks'].filter(handler => !isGeneratedModelSwitchHook(handler));
    return handlers.length > 0 ? [{ ...group, hooks: handlers }] : [];
  });
  hooks['PreModelSwitch'] = [
    ...retained,
    {
      matcher: '',
      hooks: [{
        type: 'command',
        command: command.command,
        args: command.args,
        timeout: 5,
      }],
    },
  ];
  return hooks;
}

/** Update Clodex-owned picker rows without touching the normal Claude home. */
export function syncClaudeModelPickerSettings(
  routes: readonly ModelPickerRoute[],
  aliases: readonly ModelPickerAlias[],
  options: SyncClaudeSettingsOptions = {},
): boolean {
  const env = options.env ?? process.env;
  const path = getClaudeSettingsPath(env);
  if (!path) return false;

  const pickerOptions = buildClaudeModelPickerOptions(routes, aliases);
  const generatedModels = new Set(
    pickerOptions.map(option => normalizeRouteLookupId(option.model).toLowerCase()),
  );
  return withRegistryWriteLockSync(() => {
    getClaudeSettingsPath(env);
    const current = readClaudeSettings(path);
    const currentPicker = current['modelPicker'];
    const picker = isObject(currentPicker) && !Array.isArray(currentPicker)
      ? currentPicker
      : {};
    const currentOptions = Array.isArray(picker['options']) ? picker['options'] : [];
    const userOptions = currentOptions.filter(option => (
      !isClodexPickerOption(option, generatedModels)
    ));
    const next: ClaudeSettings = {
      ...current,
      env: catalogClaudeEnv(current['env'], routes),
      modelPicker: {
        ...picker,
        options: [...userOptions, ...pickerOptions],
        replaceBuiltInOptions: false,
      },
    };
    if (options.modelSwitchHook) {
      next['hooks'] = modelSwitchHooks(current['hooks'], options.modelSwitchHook);
    }

    const currentModel = current['model'];
    if (isString(currentModel)) {
      const selected = pickerOptions.find(option => (
        normalizeRouteLookupId(option.model).toLowerCase()
          === normalizeRouteLookupId(currentModel).toLowerCase()
      ));
      if (selected) next['model'] = selected.model;
    }

    const currentText = `${JSON.stringify(current, null, 2)}\n`;
    const nextText = `${JSON.stringify(next, null, 2)}\n`;
    if (currentText === nextText) return false;

    mkdirSync(dirname(path), {
      recursive: true,
      mode: 0o700,
    });
    const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporaryPath, nextText, { mode: existingFileMode(path) });
      getClaudeSettingsPath(env);
      renameSync(temporaryPath, path);
    } catch (error) {
      try {
        unlinkSync(temporaryPath);
      } catch {
        // The temporary file was not created or was already renamed.
      }
      throw error;
    }
    return true;
  }, { lockPath: `${path}.clodex.lock` });
}
