import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { getAppHome } from '../config/paths.js';

function userHome(env: NodeJS.ProcessEnv): string {
  return env['HOME'] ?? env['USERPROFILE'] ?? homedir();
}

/** The stable pin must point at a separately installed, pristine Claude binary. */
export function defaultClodexClaudeBinaryPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return resolve(userHome(env), '.local', 'share', 'claudex', 'current', 'claude');
}

export function defaultClodexClaudeConfigDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const appHome = getAppHome(env);
  const defaultAppHome = getAppHome({ ...env, CLODEX_HOME: undefined });
  return resolve(appHome) === resolve(defaultAppHome)
    ? resolve(userHome(env), '.claude-clodex')
    : join(resolve(appHome), 'claude-config');
}

function pathEntryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function canonicalPendingPath(path: string, symlinkDepth = 0): string {
  if (symlinkDepth > 40) throw new Error(`Too many symbolic links in ${path}`);
  let existing = resolve(path);
  const missing: string[] = [];
  while (!pathEntryExists(existing)) {
    const parent = dirname(existing);
    if (parent === existing) break;
    missing.unshift(existing.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
    existing = parent;
  }
  let canonical: string;
  try {
    canonical = realpathSync(existing);
  } catch {
    const target = readlinkSync(existing);
    canonical = canonicalPendingPath(
      isAbsolute(target) ? target : resolve(dirname(existing), target),
      symlinkDepth + 1,
    );
  }
  return resolve(canonical, ...missing);
}

function isWithin(parent: string, candidate: string): boolean {
  const child = relative(parent, candidate);
  return child === '' || (!isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`));
}

/** Resolve symlinks before any Clodex settings or agent file can be touched. */
export function safeClodexClaudeConfigDir(
  env: NodeJS.ProcessEnv,
): string | undefined {
  const configured = env['CLAUDE_CONFIG_DIR']?.trim();
  if (!configured) return undefined;
  if (!isAbsolute(configured)) {
    throw new Error('CLAUDE_CONFIG_DIR must be an absolute private Claudex path');
  }
  const selected = resolve(configured);
  const safe = canonicalPendingPath(selected);
  const normal = canonicalPendingPath(resolve(userHome(env), '.claude'));
  if (isWithin(normal, safe)) {
    throw new Error('CLAUDE_CONFIG_DIR must not resolve inside the normal ~/.claude directory');
  }
  return selected;
}

/** Resolve an owned child directory and reject any symlink escape from its root. */
export function safeClodexClaudeChildPath(
  configDir: string,
  ...segments: string[]
): string {
  const root = canonicalPendingPath(configDir);
  const child = canonicalPendingPath(resolve(configDir, ...segments));
  if (!isWithin(root, child)) {
    throw new Error('Clodex Claude state path must stay inside its isolated configuration');
  }
  return child;
}

/** Keep Clodex sessions out of the user's normal ~/.claude home. */
export function applyClodexClaudeConfigDir(
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const configured = env['CLAUDE_CONFIG_DIR']?.trim();
  const normalClaudeConfig = resolve(userHome(env), '.claude');
  const selected = configured
    && isAbsolute(configured)
    && resolve(configured) !== normalClaudeConfig
    ? resolve(configured)
    : defaultClodexClaudeConfigDir(env);
  env['CLAUDE_CONFIG_DIR'] = selected;
  env['CLAUDE_CONFIG_DIR'] = safeClodexClaudeConfigDir(env)!;
  return env;
}

/** Pin every private Claude process to Clodex-owned state and reviewed bytes. */
export function applyClodexClaudeLaunchEnv(
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  applyClodexClaudeConfigDir(env);
  env['DISABLE_UPDATES'] = '1';
  return env;
}
