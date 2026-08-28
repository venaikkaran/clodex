// Minimal Claude Code compatibility patches. Model names, labels, context
// windows, and effort capabilities now use Claude Code's supported settings.

import {
  CHILD_NETWORK_ENV_VARS,
  NETWORK_ENV_CONTRACT_VAR,
} from '../environment/network-env.js';

/** Bump whenever a binary transform changes. */
export const PATCH_TRANSFORMS_VERSION = 18;

export interface PatchScriptModelEntry {
  aliases?: string[];
  alias?: string;
  context?: number;
  display?: string;
  effort?: PatchScriptEffort;
}

export interface PatchScriptEffort {
  levels: string[];
  defaultLevel: string;
}

export type PatchScriptModelConfig = Record<string, PatchScriptModelEntry>;

export function patchEntryAliases(entry: PatchScriptModelEntry): string[] {
  return [
    ...(entry.alias === undefined ? [] : [entry.alias]),
    ...(entry.aliases ?? []),
  ].map(alias => alias.trim().toLowerCase());
}

const NATIVE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const BASE_EFFORT_LEVELS = ['low', 'medium', 'high'] as const;

export function projectNativeEffort(
  effort: PatchScriptEffort | undefined,
): PatchScriptEffort | undefined {
  if (!effort || !Array.isArray(effort.levels)) {
    return undefined;
  }
  const declared = new Set(effort.levels);
  const levels = NATIVE_EFFORT_LEVELS.filter(level => declared.has(level));
  if (!BASE_EFFORT_LEVELS.every(level => declared.has(level))) return undefined;
  if (!levels.some(level => level === effort.defaultLevel)) return undefined;
  return { levels, defaultLevel: 'high' };
}

export type PatchSiteStatus = 'OK' | 'SKIP' | 'FAIL';

export interface PatchSiteResult {
  status: PatchSiteStatus;
  name: string;
  extra?: string;
}

export interface ApplyPatchesOutcome {
  content: string;
  results: PatchSiteResult[];
}

export class PatchApplyError extends Error {
  readonly results: PatchSiteResult[];

  constructor(message: string, results: PatchSiteResult[]) {
    super(message);
    this.name = 'PatchApplyError';
    this.results = results;
  }
}

function blockEndIndex(text: string, open: number): number {
  const depths: number[] = [0];
  const templates: boolean[] = [false];
  for (let i = open; i < text.length; i++) {
    const char = text[i];
    const inTemplate = templates[templates.length - 1];
    if (inTemplate) {
      if (char === '\\') { i++; continue; }
      if (char === '`') { templates.pop(); depths.pop(); continue; }
      if (char === '$' && text[i + 1] === '{') {
        templates.push(false);
        depths.push(0);
        i++;
      }
      continue;
    }
    if (char === '\\') { i++; continue; }
    if (char === '"' || char === "'") {
      const quote = char;
      for (i++; i < text.length; i++) {
        if (text[i] === '\\') { i++; continue; }
        if (text[i] === quote) break;
      }
      continue;
    }
    if (char === '`') { templates.push(true); depths.push(0); continue; }
    if (char === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (char === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2);
      if (i < 0) return -1;
      i++;
      continue;
    }
    if (char === '{') {
      const depthIndex = depths.length - 1;
      depths[depthIndex] = (depths[depthIndex] ?? 0) + 1;
      continue;
    }
    if (char === '}') {
      if (depths[depths.length - 1] === 0 && templates.length > 1) {
        templates.pop();
        depths.pop();
        continue;
      }
      const depthIndex = depths.length - 1;
      depths[depthIndex] = (depths[depthIndex] ?? 0) - 1;
      if (depths.length === 1 && depths[0] === 0) return i;
    }
  }
  return -1;
}

export function formatPatchSiteLine(result: PatchSiteResult): string {
  return '  ' + result.status.padEnd(4) + ' ' + result.name
    + (result.extra ? ' — ' + result.extra : '');
}

function agentModelIdentities(config: PatchScriptModelConfig): Array<{
  model: string;
  display?: string;
}> {
  const identities = new Map<string, string | undefined>();
  for (const [routeId, entry] of Object.entries(config)) {
    const aliases = patchEntryAliases(entry);
    for (const model of aliases.length > 0 ? aliases : [routeId]) {
      if (!identities.has(model)) identities.set(model, entry.display?.trim() || undefined);
    }
  }
  return [...identities].map(([model, display]) => ({ model, display }));
}

function agentDescriptionValue(value: string): string {
  return value.replace(/[`\r\n]/g, ' ').replace(/\$\{/g, '{').trim();
}

/** Apply only the five behaviors not supplied by current Claude Code settings. */
export function applyClodexPatches(
  source: string,
  config: PatchScriptModelConfig,
): ApplyPatchesOutcome {
  let js = source;
  const report: PatchSiteResult[] = [];
  const agentModels = agentModelIdentities(config);
  const log = (status: PatchSiteStatus, name: string, extra?: string): void => {
    report.push(extra === undefined ? { status, name } : { status, name, extra });
  };
  const fail = (message: string): never => {
    throw new PatchApplyError(message, report);
  };
  const applyOnce = (
    name: string,
    regex: RegExp,
    replace: (match: string, ...groups: string[]) => string,
    marker: string,
  ): void => {
    if (js.includes(marker)) {
      log('SKIP', name, 'already patched');
      return;
    }
    const global = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : regex.flags + 'g');
    const count = js.match(global)?.length ?? 0;
    if (count !== 1) {
      log('FAIL', name, count === 0 ? 'anchor not found' : `anchor matched ${count} times (expected 1)`);
      fail(`clodex patch: required patch failed: ${name}`);
    }
    const before = js;
    js = js.replace(regex, replace);
    if (js === before) {
      log('FAIL', name, 'replacement made no change');
      fail(`clodex patch: required patch failed: ${name}`);
    }
    log('OK', name);
  };

  if (agentModels.length === 0) {
    log('SKIP', 'PATCH 1: Agent tool model enum', 'no custom models configured');
    log('SKIP', 'PATCH 4: Agent tool model description', 'no custom models configured');
  } else {
    const enumMarker = '/*ccpatch:agent-model-enum*/';
    applyOnce(
      'PATCH 1: Agent tool model enum',
      /((?:\.enum|[\w$]+)\()(\["sonnet","opus","haiku"(?:,"[^"]+")*\])(\)\.optional\(\)\.describe\()/,
      (_match, constructor, values, suffix) => {
        const additions = agentModels
          .map(({ model }) => model)
          .filter(model => !values.includes(JSON.stringify(model)));
        const extended = values.replace(
          /\]$/,
          `${additions.map(model => `,${JSON.stringify(model)}`).join('')}]`,
        );
        return enumMarker + constructor + extended + suffix;
      },
      enumMarker,
    );

    const descriptionName = 'PATCH 4: Agent tool model description';
    if (js.includes('Additional custom models: ')) {
      log('SKIP', descriptionName, 'already patched');
    } else {
      const listing = agentModels.map(({ model, display }) => (
        display
          ? `${agentDescriptionValue(model)} = ${agentDescriptionValue(display)}`
          : agentDescriptionValue(model)
      )).join('; ');
      applyOnce(
        descriptionName,
        /(describe\(`Optional model override for this agent[^`]*)(`)/,
        (_match, body, close) => `${body} Additional custom models: ${listing}.${close}`,
        '__clodex_agent_description_marker_not_in_source__',
      );
    }
  }

  {
    const name = 'PATCH X2: native context guard';
    const marker = '/*clodex:native-context-guard*/';
    applyOnce(
      name,
      /(function ([\w$]+)\(([\w$]+),([\w$]+),([\w$]+),([\w$]+)=\4,([\w$]+)\)\{)(let ([\w$]+)=\7\?\?([\w$]+)\(\4,\5\),([\w$]+)=\5\.enabled\?\9:\4,([\w$]+)=\11-20000,([\w$]+)=\5\.testBlockingOverride,)/,
      (_match, head, _fn, _usage, _window, _options, _blockingDefault, _override, body) =>
        head + marker
        + 'if(process.env.CLODEX_NATIVE_CONTEXT_OWNER==="1")return{level:"ok",pctLeft:100};'
        + body,
      marker,
    );
  }

  {
    const name = 'PATCH X7: Workflow agent stall timeout';
    const marker = '/*clodex:workflow-stall-timeout*/';
    applyOnce(
      name,
      /(agentType:"workflow-subagent",whenToUse:"Internal subagent for workflow script orchestration\.",tools:\["\*"\],disallowedTools:\[[\w$]+,[\w$]+,[\w$]+\],source:"built-in",baseDir:"built-in",getSystemPrompt:\(\)=>[\w$]+\},[\w$]+=\{\.\.\.[\w$]+,getSystemPrompt:\(\)=>[\w$]+\},)([\w$]+)=180000(,[\w$]+=5;function )/,
      (_match, prefix, timeoutName, suffix) =>
        prefix + timeoutName + '=' + marker
        + 'Math.min(Math.max(Number(process.env.CLODEX_WORKFLOW_STALL_TIMEOUT_MS)||600000,180000),1800000)'
        + suffix,
      marker,
    );
  }

  {
    const name = 'PATCH 10: child network environment';
    const marker = '/*ccpatch:child-network-env*/';
    const contractVar = JSON.stringify(NETWORK_ENV_CONTRACT_VAR);
    const networkVars = JSON.stringify(CHILD_NETWORK_ENV_VARS);
    const requiredBodyLiterals = [
      '{...process.env',
      'CLAUDE_CODE_REMOTE',
      'CLAUDE_CODE_OAUTH_TOKEN',
      'CLAUDE_CODE_SUBSCRIPTION_TYPE',
      'CLAUDE_BG_PTY_AUTH',
      '"OTEL_"',
      'CLAUDE_CODE_OTEL_DIAG_STDERR',
    ];
    const passthroughSites = source.includes(marker)
      ? 1
      : (source.match(/\)return process\.env;let [\w$]+=\{/g) ?? []).length;
    if (passthroughSites !== 1) {
      log('FAIL', name, `child env passthrough appears ${passthroughSites} times (expected 1)`);
      fail(`clodex patch: required patch failed: ${name}`);
    }
    applyOnce(
      name,
      /(function [\w$]+\(\)\{)(let (?:[^;{}]|\{[^;{}]*\})*?[\w$]+\(process\.env\.CLAUDE_CODE_REMOTE\)\?(?:(?!\}\s*function )[\s\S])*?\)return process\.env;let ([\w$]+)=\{(?:(?!\}\s*function )[\s\S])*?return \3)(\})/,
      (match, head, body, _copyVar, tail) => {
        const at = js.indexOf(match);
        const bound = at < 0
          ? -1
          : blockEndIndex(js, at + head.length - 1) - at - (match.length - 1);
        const valid = requiredBodyLiterals.every(literal => body.includes(literal))
          && !/\bfunction\s*[\w$]*\(/.test(body)
          && bound === 0;
        if (!valid) {
          log('FAIL', name, 'target validation failed');
          fail('clodex patch: child network environment target validation failed');
        }
        const restoredBody = body.replace(/process\.env/g, '_clodexChildEnv');
        const restore = marker
          + `let _clodexChildEnv=process.env,_clodexNetworkRaw=_clodexChildEnv[${contractVar}];`
          + `if(_clodexNetworkRaw!==void 0){_clodexChildEnv={..._clodexChildEnv};delete _clodexChildEnv[${contractVar}];try{`
          + 'let _clodexNetwork=JSON.parse(_clodexNetworkRaw);'
          + 'if(_clodexNetwork&&typeof _clodexNetwork==="object"&&!Array.isArray(_clodexNetwork)'
          + '&&_clodexNetwork.version===1&&_clodexNetwork.original'
          + '&&typeof _clodexNetwork.original==="object"&&!Array.isArray(_clodexNetwork.original)'
          + '&&_clodexNetwork.injected&&typeof _clodexNetwork.injected==="object"'
          + '&&!Array.isArray(_clodexNetwork.injected)'
          + '&&Object.keys(_clodexNetwork.original).every(_clodexKey=>'
          + `${networkVars}.includes(_clodexKey)`
          + '&&(typeof _clodexNetwork.original[_clodexKey]==="string"||_clodexNetwork.original[_clodexKey]===null)'
          + '&&Object.prototype.hasOwnProperty.call(_clodexNetwork.injected,_clodexKey))'
          + '&&Object.keys(_clodexNetwork.injected).every(_clodexKey=>'
          + `${networkVars}.includes(_clodexKey)`
          + '&&(typeof _clodexNetwork.injected[_clodexKey]==="string"||_clodexNetwork.injected[_clodexKey]===null)'
          + '&&Object.prototype.hasOwnProperty.call(_clodexNetwork.original,_clodexKey)))'
          + `for(let _clodexKey of ${networkVars}){`
          + 'if(Object.prototype.hasOwnProperty.call(_clodexNetwork.original,_clodexKey)'
          + '&&Object.prototype.hasOwnProperty.call(_clodexNetwork.injected,_clodexKey)){'
          + 'let _clodexOriginal=_clodexNetwork.original[_clodexKey],'
          + '_clodexInjected=_clodexNetwork.injected[_clodexKey],'
          + '_clodexCurrent=_clodexChildEnv[_clodexKey]===void 0?null:_clodexChildEnv[_clodexKey];'
          + 'if((typeof _clodexOriginal==="string"||_clodexOriginal===null)'
          + '&&(typeof _clodexInjected==="string"||_clodexInjected===null)'
          + '&&_clodexCurrent===_clodexInjected){if(_clodexOriginal===null)'
          + 'delete _clodexChildEnv[_clodexKey];else _clodexChildEnv[_clodexKey]=_clodexOriginal}}}}'
          + 'catch(_clodexError){}}';
        return head + restore + restoredBody + tail;
      },
      marker,
    );
  }

  return { content: js, results: report };
}
