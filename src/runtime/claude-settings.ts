import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { CompactionMode } from '../compaction-mode.js';
import { DEFAULT_COMPACTION_MODE } from '../compaction-mode.js';
import {
  normalizeRouteLookupId,
  stripOneMContextSuffix,
} from '../models/context-model-id.js';
import { DEFAULT_CONTEXT_WINDOW } from '../models/context-window.js';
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

interface SyncClaudeSettingsOptions {
  compactionMode?: CompactionMode;
  env?: NodeJS.ProcessEnv;
}

const AUTO_COMPACT_CONTEXT_RATIO = 0.9;
const CLAUDE_ONE_M_CONTEXT_WINDOW = 1_000_000;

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
    options.push({ model, label: alias.name, description: route.displayName });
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
      description: route.aliasId,
    });
  }

  return options;
}

/** Resolve only the isolated Claude home selected by the launcher. */
export function getClaudeSettingsPath(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const configDir = env['CLAUDE_CONFIG_DIR']?.trim();
  return configDir ? join(configDir, 'settings.json') : undefined;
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

function modeAwareClaudeEnv(
  current: ClaudeSettingValue | undefined,
  routes: readonly ModelPickerRoute[],
  compactionMode: CompactionMode,
): ClaudeSettings {
  const next: ClaudeSettings = isObject(current) && !Array.isArray(current)
    ? { ...current }
    : {};
  const contextWindows = validContextWindows(routes);
  if (contextWindows.length === 0) return next;

  next['CLAUDE_CODE_MAX_CONTEXT_TOKENS'] = String(
    contextWindows.some(window => window > DEFAULT_CONTEXT_WINDOW)
      ? CLAUDE_ONE_M_CONTEXT_WINDOW
      : DEFAULT_CONTEXT_WINDOW,
  );
  if (compactionMode === 'openai-locked') {
    next['DISABLE_AUTO_COMPACT'] = '1';
    delete next['CLAUDE_CODE_AUTO_COMPACT_WINDOW'];
  } else {
    next['CLAUDE_CODE_AUTO_COMPACT_WINDOW'] = String(
      Math.floor(Math.min(...contextWindows) * AUTO_COMPACT_CONTEXT_RATIO),
    );
    delete next['DISABLE_AUTO_COMPACT'];
  }
  return next;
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
  const current = readClaudeSettings(path);
  const currentPicker = current['modelPicker'];
  const picker = isObject(currentPicker) && !Array.isArray(currentPicker)
    ? currentPicker
    : {};
  const next: ClaudeSettings = {
    ...current,
    env: modeAwareClaudeEnv(
      current['env'],
      routes,
      options.compactionMode ?? DEFAULT_COMPACTION_MODE,
    ),
    modelPicker: {
      ...picker,
      options: pickerOptions,
      replaceBuiltInOptions: false,
    },
  };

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

  mkdirSync(env['CLAUDE_CONFIG_DIR']!.trim(), {
    recursive: true,
    mode: 0o700,
  });
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporaryPath, nextText, { mode: existingFileMode(path) });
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
}
