import {
  mkdirSync,
  lstatSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildClaudeModelPickerOptions } from './claude-settings.js';
import {
  safeClodexClaudeChildPath,
  safeClodexClaudeConfigDir,
} from './claude-isolation.js';

const GENERATED_MARKER = '<!-- clodex-generated-agent -->';
const OPENAI_AGENT_ALIASES = ['sol', 'terra', 'luna'] as const;

interface ModelAlias {
  name: string;
  routeId?: string;
  unavailableReason?: string;
}

interface ModelRoute {
  aliasId: string;
  displayName: string;
  contextWindow?: number;
}

function generatedAgent(name: string, model: string): string {
  return `---
name: clodex-${name}
description: Run this task with the Clodex ${name} OpenAI model
model: ${model}
---
${GENERATED_MARKER}
Complete the assigned task and return the result to the parent agent.
`;
}

function readAgent(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    // SAFETY: Node filesystem errors expose an optional string code.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function rejectAgentSymlink(path: string): void {
  try {
    if (lstatSync(path).isSymbolicLink()) {
      throw new Error(`Refusing symbolic link at ${path}`);
    }
  } catch (error) {
    // SAFETY: Node filesystem errors expose an optional string code.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

/** Sync only Clodex-owned user agents. Existing user definitions always win. */
export function syncClaudeNativeAgents(
  routes: readonly ModelRoute[],
  aliases: readonly ModelAlias[],
  env: NodeJS.ProcessEnv = process.env,
): void {
  const configDir = safeClodexClaudeConfigDir(env);
  if (!configDir) return;
  const agentsDir = safeClodexClaudeChildPath(configDir, 'agents');
  const available = new Map(buildClaudeModelPickerOptions(routes, aliases)
    .map(option => [option.label.trim().toLowerCase(), option.model]));

  for (const name of OPENAI_AGENT_ALIASES) {
    const path = join(agentsDir, `clodex-${name}.md`);
    rejectAgentSymlink(path);
    const current = readAgent(path);
    const model = available.get(name);
    if (!model) {
      if (current?.includes(GENERATED_MARKER)) rmSync(path, { force: true });
      continue;
    }
    if (current !== undefined && !current.includes(GENERATED_MARKER)) continue;
    const next = generatedAgent(name, model);
    if (current === next) continue;
    mkdirSync(agentsDir, { recursive: true, mode: 0o700 });
    const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporaryPath, next, { mode: 0o600 });
      rejectAgentSymlink(path);
      renameSync(temporaryPath, path);
    } catch (error) {
      rmSync(temporaryPath, { force: true });
      throw error;
    }
  }
}
