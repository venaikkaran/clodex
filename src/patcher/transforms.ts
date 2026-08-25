// src/patcher/transforms.ts — clodex patch transforms, applied in-process.
//
// Ported from the relay-ai scripts/patch-custom-models wrapper, originally run
// as a tweakcc `adhoc-patch --script` inside tweakcc's sandbox (with the Claude
// Code source as global `js`). Now a pure function: patcher.ts extracts the
// bundled JS with tweakcc's programmatic `readContent`, calls
// `applyClodexPatches`, and repacks with `writeContent`. The patch sites and
// their regex/replacement logic are unchanged — they are hard-won; do not
// "improve" them.
//
// Inspired by https://github.com/East-rayyy/claude-alias-patch (MIT); this is a
// from-scratch reimplementation with a different patch mechanism and an added
// per-model context window patch.
//
// Each ALIAS is a model identity inside the binary: for any entry that defines
// one or more, every alias (not the canonical `clodex:<provider>:<model>` id) is
// added to the Agent-tool enum, known-alias validator, /model picker, and
// context-window table — so `model: sol` in agent/skill frontmatter validates.
// Entries with no alias fall back to their canonical id as the identity (they
// still join the enum, validator, and context table, but skip the resolver and
// /model picker patches).

import { isReservedModelAlias } from '../models/aliases.js';
import {
  CHILD_NETWORK_ENV_VARS,
  NETWORK_ENV_CONTRACT_VAR,
} from '../environment/network-env.js';

/**
 * Version of the transform set below — NOT of the patch-state manifest, whose
 * shape is unrelated. It is folded into `computePatchConfigHash`, so bumping it
 * is what makes an existing install read as `stale-config` and repatch.
 *
 * IMPORTANT: bump this whenever the transform set changes materially — adding or
 * removing a PATCH site, or changing a site's regex, replacement, or ordering.
 * Without a bump, users whose favorites are unchanged keep the OLD patch forever
 * and never receive the new transforms, silently. `tests/patcher.test.ts` pins a
 * hash of this file to force that decision to be made rather than forgotten.
 */
export const PATCH_TRANSFORMS_VERSION = 16;

export interface PatchScriptModelEntry {
  /** Ordered native identities for this model. */
  aliases?: string[];
  /** Legacy internal input accepted while callers migrate to `aliases`. */
  alias?: string;
  context?: number;
  /** Human label for the /model picker, e.g. `GPT-5.6 Sol (OpenAI (ChatGPT))`. */
  display?: string;
  /** Provider reasoning levels projected onto Claude Code's native effort ladder. */
  effort?: PatchScriptEffort;
}

export interface PatchScriptEffort {
  levels: string[];
  defaultLevel: string;
}

/** Real model id (e.g. `clodex:openai-oauth:gpt-5.6-sol`) → alias/context. */
export type PatchScriptModelConfig = Record<string, PatchScriptModelEntry>;

/** Ordered aliases carried by a patch entry, normalized like saved aliases. */
export function patchEntryAliases(entry: PatchScriptModelEntry): string[] {
  return [
    ...(entry.alias === undefined ? [] : [entry.alias]),
    ...(entry.aliases ?? []),
  ].map(alias => alias.trim().toLowerCase());
}

const NATIVE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const BASE_EFFORT_LEVELS = ['low', 'medium', 'high'] as const;

function isString<Value>(value: Value): value is Value & string {
  return typeof value === 'string';
}

export function projectNativeEffort(
  effort: PatchScriptEffort | undefined,
): PatchScriptEffort | undefined {
  if (!effort || !Array.isArray(effort.levels) || !isString(effort.defaultLevel)) return undefined;
  const declared = new Set(effort.levels);
  const levels = NATIVE_EFFORT_LEVELS.filter(level => declared.has(level));
  if (!BASE_EFFORT_LEVELS.every(level => declared.has(level))) return undefined;
  if (!levels.some(level => level === effort.defaultLevel)) return undefined;
  // The native client defaults custom identities to high; preserve that contract.
  return { levels, defaultLevel: 'high' };
}

export type PatchSiteStatus = 'OK' | 'SKIP' | 'FAIL';

export interface PatchSiteResult {
  status: PatchSiteStatus;
  name: string;
  extra?: string;
}

export interface ApplyPatchesOutcome {
  /** The patched Claude Code source. */
  content: string;
  /** Per-site outcome, in patch order. */
  results: PatchSiteResult[];
}

/**
 * Thrown when a required patch site fails (or the config is invalid). Carries
 * the per-site results collected up to the failure so `--trace` can report
 * exactly what the sandboxed script used to print.
 */
export class PatchApplyError extends Error {
  readonly results: PatchSiteResult[];
  constructor(message: string, results: PatchSiteResult[]) {
    super(message);
    this.name = 'PatchApplyError';
    this.results = results;
  }
}

function capabilityKeys(value: string): string[] {
  const normalized = value.trim().toLowerCase();
  const bare = normalized.replace(/\[1m\]$/i, '');
  return [...new Set([bare, `${bare}[1m]`])];
}

function reEsc(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function q(value: string): string {
  return JSON.stringify(value);
}

function safe(value: string): string {
  return value.replace(/`/g, "'").replace(/\$\{/g, '(');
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

/** One report line, same format the tweakcc-sandbox script wrote to stderr. */
export function formatPatchSiteLine(result: PatchSiteResult): string {
  return '  ' + result.status.padEnd(4) + ' ' + result.name + (result.extra ? ' — ' + result.extra : '');
}

/**
 * Apply upstream-compatible PATCH 1–9 plus fork extensions PATCH X1–X8.
 * Pure: source string in → patched string + per-site results out. Throws
 * `PatchApplyError` when the config is invalid or a required site fails —
 * nothing should be written to the binary in that case.
 */
// oxlint-disable-next-line eslint/max-lines-per-function
export function applyClodexPatches(source: string, config: PatchScriptModelConfig): ApplyPatchesOutcome {
  let js = source;
  const MODEL_CONFIG = config;

  // ---- derive helpers ------------------------------------------------------
  // alias -> model id (only for entries that define aliases)
  const ALIAS_TO_ID: Record<string, string> = Object.create(null);
  // The names Claude Code knows a model by: every alias when it has any, else
  // its canonical id. These values are used for the Agent-tool enum, the
  // known-alias validator, the /model picker value, and the context-window table,
  // so the name the binary validates == the name it sends upstream == the name
  // the proxy echoes back == the key its context window is stored under.
  const IDENTITIES: string[] = [];
  // identity -> human label for the /model picker (falls back at use site)
  const DISPLAY_BY_IDENTITY: Record<string, string> = Object.create(null);
  // lowercased alias AND id -> context-window tokens (only for models that set it)
  const CONTEXT_BY_KEY: Record<string, number> = Object.create(null);
  // lowercased alias AND id for every configured model. Capability verdicts
  // must distinguish configured-false from an unknown identity that may use
  // the native fallback.
  const CONFIGURED_CAPABILITY_KEYS = new Set<string>();
  // lowercased alias AND id -> effort metadata for Claude Code's capability gates.
  // SAFETY: This null-prototype object stores only validated patch configuration entries.
  const EFFORT_BY_KEY = Object.create(null) as Record<
    string,
    PatchScriptModelEntry['effort']
  >;
  // Only ChatGPT/Codex OAuth routes have the OpenAI priority-tier contract.
  const FAST_MODE_KEYS = new Set<string>();

  const report: PatchSiteResult[] = [];
  const fail = (message: string): never => {
    throw new PatchApplyError(message, report);
  };
  const registerCapabilityKeys = (value: string): void => {
    for (const key of capabilityKeys(value)) {
      CONFIGURED_CAPABILITY_KEYS.add(key);
    }
  };

  for (const [id, value] of Object.entries(MODEL_CONFIG)) {
    const spec: PatchScriptModelEntry = value;
    if (spec.aliases !== undefined && !Array.isArray(spec.aliases)) {
      fail('clodex patch: aliases for "' + id + '" must be an array');
    }
    const rawAliases = [
      ...(spec.alias === undefined ? [] : [spec.alias]),
      ...(spec.aliases ?? []),
    ];
    const aliases: string[] = [];
    for (const raw of rawAliases) {
      const rawAlias = raw.trim();
      const a = rawAlias.toLowerCase();
      if (!/^[a-z0-9][a-z0-9._-]*(\[1m\])?$/.test(a)) {
        fail('clodex patch: alias "' + raw + '" is not a safe lowercase alias');
      }
      if (isReservedModelAlias(a)) {
        fail('clodex patch: reserved alias "' + a + '" cannot be reassigned');
      }
      if (ALIAS_TO_ID[a] !== undefined) {
        fail('clodex patch: alias "' + a + '" is configured more than once');
      }
      ALIAS_TO_ID[a] = id;
      aliases.push(a);
      IDENTITIES.push(a);
      if (spec.display) DISPLAY_BY_IDENTITY[a] = spec.display;
    }
    if (aliases.length === 0) {
      IDENTITIES.push(id);
      if (spec.display) DISPLAY_BY_IDENTITY[id] = spec.display;
    }
    for (const alias of aliases) {
      registerCapabilityKeys(alias);
    }
    registerCapabilityKeys(id);
    if (id.startsWith('clodex:openai-oauth:')) {
      const upstreamId = id.slice('clodex:openai-oauth:'.length);
      for (const alias of aliases) {
        for (const key of capabilityKeys(alias)) FAST_MODE_KEYS.add(key);
      }
      for (const key of capabilityKeys(id)) FAST_MODE_KEYS.add(key);
      for (const key of capabilityKeys(upstreamId)) FAST_MODE_KEYS.add(key);
    }

    if (spec.context !== undefined) {
      const n = spec.context;
      if (!Number.isInteger(n) || n <= 0) {
        fail('clodex patch: context for "' + id + '" must be a positive integer, got ' + spec.context);
      }
      // A [1m] suffix hard-codes 1M upstream (and sends the context-1m beta header
      // + raises the media cap). An explicit context on a [1m] model would win via
      // PATCH 7 while those side effects silently stayed on — so reject it.
      if (aliases.some(alias => /\[1m\]/i.test(alias)) || /\[1m\]/i.test(id)) {
        fail(
          'clodex patch: "' + id + '" sets context but keeps the [1m] suffix — drop the suffix from the id and every alias'
        );
      }
      for (const alias of aliases) CONTEXT_BY_KEY[alias] = n;
      CONTEXT_BY_KEY[id.trim().toLowerCase()] = n;
    }

    if (spec.effort) {
      const effort = projectNativeEffort(spec.effort);
      if (!effort) {
        fail(
          `clodex patch: effort for "${id}" must include low, medium, and high with a native default`,
        );
      }
      for (const alias of aliases) {
        for (const key of capabilityKeys(alias)) {
          EFFORT_BY_KEY[key] = effort;
        }
      }
      for (const key of capabilityKeys(id)) {
        EFFORT_BY_KEY[key] = effort;
      }
    }
  }
  const ALIASES = Object.keys(ALIAS_TO_ID);
  const MODELS = Object.keys(MODEL_CONFIG);
  if (MODELS.length === 0) fail('clodex patch: MODEL_CONFIG is empty');

  /** Picker/description label for an identity; falls back to the old wording. */
  function displayFor(identity: string, fallbackId: string): string {
    return DISPLAY_BY_IDENTITY[identity] || 'Custom model (' + fallbackId + ')';
  }


  // ---- reporting -----------------------------------------------------------
  function log(status: PatchSiteStatus, name: string, extra?: string) {
    report.push(extra === undefined ? { status, name } : { status, name, extra });
  }

  /**
   * Apply exactly one regex replacement.
   *  - marker: if present in js, treat as already-patched -> SKIP.
   *  - expects exactly one match; 0 -> FAIL, >1 -> FAIL (ambiguous).
   *  - fn(match, ...groups) returns the replacement text.
   *  - required: on FAIL, throw (aborts the whole patch).
   */
  function applyOnce(
    name: string,
    regex: RegExp,
    fn: (match: string, ...groups: string[]) => string,
    { marker, required, noopIsSkip }: { marker?: string; required?: boolean; noopIsSkip?: boolean } = {},
  ): void {
    if (marker && js.includes(marker)) { log('SKIP', name, 'already patched'); return; }
    const g = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : regex.flags + 'g');
    const matches = js.match(g);
    const count = matches ? matches.length : 0;
    if (count === 0) {
      log('FAIL', name, 'anchor not found');
      if (required) fail('clodex patch: required patch failed: ' + name);
      return;
    }
    if (count > 1) {
      log('FAIL', name, 'anchor matched ' + count + ' times (expected 1)');
      if (required) fail('clodex patch: ambiguous anchor: ' + name);
      return;
    }
    const before = js;
    js = js.replace(regex, fn);
    if (js === before) {
      // For array-extend / append patches, "no change" means the aliases are
      // already present (anchor matched, but fn had nothing new to add) -> SKIP.
      if (noopIsSkip) { log('SKIP', name, 'already patched'); return; }
      log('FAIL', name, 'replacement made no change');
      if (required) fail(name);
      return;
    }
    log('OK', name);
  }

  /** Insert missing identities just before the closing bracket of a JS array literal string. */
  function extendAliasArray(arrLiteral: string): string {
    const toAdd = IDENTITIES.filter((a) => !new RegExp('"' + reEsc(a) + '"').test(arrLiteral));
    if (toAdd.length === 0) return arrLiteral; // idempotent
    return arrLiteral.replace(/\]\s*$/, ',' + toAdd.map(q).join(',') + ']');
  }

  // ---------------------------------------------------------------------------
  // PATCH 1 — Agent/subagent tool 'model' zod enum.
  // Anchor: the enum constructor call followed by
  // ["sonnet",...,"fable"].optional().describe(. Claude Code uses a minified
  // enum helper here, so preserve the
  // constructor token instead of assuming either implementation. We append our
  // identities (alias when defined, else
  // the canonical id) inside the enum so the tool accepts them — this is the same
  // enum subagent/skill 'model:' frontmatter is validated against, which is why
  // the short alias has to be the value that lands here.
  // (This same .describe( is patched by PATCH 4 below.)
  // ---------------------------------------------------------------------------
  applyOnce(
    'PATCH 1: Agent tool model enum',
    /((?:\.enum|[\w$]+)\()(\["sonnet","opus","haiku"(?:,"[^"]+")*\])(\)\.optional\(\)\.describe\()/,
    (_m, constructor, arr, suffix) => constructor + extendAliasArray(arr) + suffix,
    { required: true, noopIsSkip: true }
  );

  // ---------------------------------------------------------------------------
  // PATCH 3 — known-alias validator list (drives "is this a known alias?").
  // Anchor: the master list literal, matched loosely as
  // ["sonnet","opus","haiku","fable", ...anything... ,"opusplan"] so it
  // tolerates new built-ins being added in the middle. Appending our identities
  // makes them recognized as first-class aliases everywhere the gate runs.
  // ---------------------------------------------------------------------------
  applyOnce(
    'PATCH 3: known-alias validator list',
    /\["sonnet","opus","haiku","fable"(?:,"[^"]+")*,"opusplan"(?:,"[^"]+")*\]/,
    (m) => extendAliasArray(m),
    { required: true, noopIsSkip: true }
  );

  // ---------------------------------------------------------------------------
  // PATCH 6 — alias resolver switch (IDENTITY mapping).
  // Anchor: case"best":{ ... } (the case"best":{ is unique). We inject
  // case"<alias>":return"<alias>"; right after it (before the switch's
  // default:return null).
  //
  // The mapping is deliberately an identity, NOT alias -> canonical id: the alias
  // IS the model's identity everywhere else in the patched binary (enum,
  // validator, picker, context table), and the MITM proxy resolves short alias
  // names as request model ids and echoes request bodies unrewritten. Resolving
  // to the canonical id here would make Claude Code send one name and look its
  // context window up under another — the exact mismatch that stopped auto-compact
  // from firing and killed agents with "Prompt is too long". The case still has to
  // EXIST (rather than be skipped) so the resolver returns the name instead of
  // falling through to default:return null.
  // Only aliases not already present are inserted, so a rerun (or a config
  // edit) tops up cleanly rather than duplicating cases.
  // ---------------------------------------------------------------------------
  {
    const missing = ALIASES.filter((a) => !new RegExp('case' + reEsc(q(a)) + ':return').test(js));
    const cases = missing.map((a) => 'case' + q(a) + ':return ' + q(a) + ';').join('');
    if (ALIASES.length === 0) {
      log('SKIP', 'PATCH 6: alias resolver switch', 'no aliases configured');
    } else {
      applyOnce(
        'PATCH 6: alias resolver switch',
        /(case"best":\{[^{}]*\})/,
        (m) => m + cases,
        { required: true, noopIsSkip: true }
      );
    }
  }

  // ---------------------------------------------------------------------------
  // PATCH 5 — interactive /model picker.
  // The picker is assembled through a single choke-point function; we insert,
  // right after its loop, a snippet that appends our custom
  // {value,label,description} entries — with a runtime .some() dedupe guard so
  // it is safe even if the function runs over the same array twice. Only
  // aliases not already injected are added, so reruns top up cleanly.
  // ---------------------------------------------------------------------------
  {
    const missing = ALIASES.filter((a) => !new RegExp('value:' + reEsc(q(a))).test(js));
    const entries = missing
      .map(
        // value = the alias (the name the user types and the binary sends);
        // description = the real model label, e.g. "GPT-5.6 Sol (OpenAI (ChatGPT))".
        // (tweakcc's writeContent round-trips utf8 faithfully — verified — so the
        // old adhoc-patch ASCII-only constraint no longer applies.)
        (a) => '{value:' + q(a) + ',label:' + q(a.charAt(0).toUpperCase() + a.slice(1)) + ',description:' + q(displayFor(a, ALIAS_TO_ID[a]!)) + '}'
      )
      .join(',');
    const injectInto = (options: string) => missing.length
      ? '[' + entries + '].forEach(function(_o){if(!' + options
        + '.some(function(_i){return _i.value===_o.value}))' + options + '.push(_o)});'
      : '';
    const pickerSite = 'PATCH 5: model picker options';
    const pickerAnchor = /\(([\w$]+)==="opus"(?:\|\|\1==="sonnet")?\)[^;{}]*\?\[\1,([\w$]+)\]:\[\2\];for\(let ([\w$]+) of [\w$]+\)[\w$]+\(([\w$]+),\3,[\w$]+\);/;
    const pickerMatches = js.match(new RegExp(pickerAnchor.source, 'g')) ?? [];
    if (ALIASES.length === 0) {
      log('SKIP', pickerSite, 'no aliases configured');
    } else if (pickerMatches.length !== 1) {
      log('FAIL', pickerSite, 'model picker appears ' + pickerMatches.length + ' times (expected 1)');
    } else {
      applyOnce(
        pickerSite,
        pickerAnchor,
        (match, _selected, _requested, _item, options) => match + injectInto(options),
        { required: false, noopIsSkip: true }
      );
    }
  }

  // ---------------------------------------------------------------------------
  // PATCH 4 — Agent tool 'model' parameter description text.
  // Append the available model names (with their real labels) before the closing
  // backtick so the model knows which extra names it may request and what they
  // actually are. Best-effort (cosmetic). The text is spliced into a backtick
  // template literal, so backticks and interpolation openers are stripped.
  // ---------------------------------------------------------------------------
  {
    const listing = IDENTITIES.map(function (i) {
      const d = DISPLAY_BY_IDENTITY[i];
      return d ? safe(i) + ' = ' + safe(d) : safe(i);
    }).join('; ');
    applyOnce(
      'PATCH 4: Agent tool model description',
      /(describe\(`Optional model override for this agent[^`]*?)(`\))/,
      (_m, body, close) =>
        body.includes('Additional custom models')
          ? body + close
          : body + ' Additional custom models: ' + listing + '.' + close,
      { required: false, noopIsSkip: true }
    );
  }

  // ---------------------------------------------------------------------------
  // PATCH 7 — per-model context window.
  //
  // Claude Code funnels EVERY context-window consumer (autocompact threshold,
  // /context, the countdown, statusline, cost/usage records, subagent budgets)
  // through one resolver function. We inject a baked table lookup at the TOP of
  // that resolver, so it wins over the 200k clamp and the global
  // CLAUDE_CODE_MAX_CONTEXT_TOKENS env override. Lookup is on the raw,
  // lowercased model string — alias and id are both in the table, so it hits
  // pre- or post-alias-resolution.
  //
  // Anchor: the resolver's exact body shape. Identifiers are wildcarded (they
  // churn per build); the (e,t) arity + 3-statement shape matches once.
  // ---------------------------------------------------------------------------
  if (Object.keys(CONTEXT_BY_KEY).length) {
    const MARKER = '/*ccpatch:ctx*/';
    const SNIPPET =
      MARKER + 'var _ccw=(' + JSON.stringify(CONTEXT_BY_KEY) + ')[String(e||"").trim().toLowerCase()];if(_ccw!==void 0)return _ccw;';

    if (js.includes(MARKER)) {
      // Re-patching an already-patched binary: refresh the baked table in place
      // so a MODEL_CONFIG edit takes effect without a restore first.
      applyOnce(
        'PATCH 7: per-model context window (refresh)',
        /\/\*ccpatch:ctx\*\/var _ccw=\(\{[^{}]*\}\)\[[^\]]*\];if\(_ccw!==void 0\)return _ccw;/,
        () => SNIPPET,
        { required: true, noopIsSkip: true }
      );
    } else {
      applyOnce(
        'PATCH 7: per-model context window',
        /(function [\w$]+\(e,t\)\{)(let [\w$]+=[\w$]+\(\);if\([\w$]+!==void 0\)return [\w$]+;if\([\w$]+\(e,t\)\)return [\w$]+;return [\w$]+\(e,t\)\})/,
        (_m, head, body) => head + SNIPPET + body,
        { required: true }
      );
    }
  }

  // ---------------------------------------------------------------------------
  // PATCH X1 — delegate context lifecycle to Clodex for translated routes.
  // Native Responses compaction reduces the model-facing chain without
  // rewriting Claude's local transcript. Claude's own auto-compactor and local
  // hard guard can therefore act on a different counter than Clodex.
  {
    const MARKER = '/*clodex:native-context-owner*/';
    applyOnce(
      'PATCH X1: native context owner',
      /(function ([\w$]+)\(\)\{return Boolean\(([\w$]+)\.DISABLE_COMPACT\|\|\3\.DISABLE_AUTO_COMPACT\)\})function ([\w$]+)\(\)\{if\(\2\(\)\)return!1;return ([\w$]+)\("autoCompactEnabled",!0\)\.value\}/,
      (_m, disabledPredicate, isDisabled, _configVar, predicate, readSetting) =>
        disabledPredicate + 'function ' + predicate + '(){' + MARKER
        + 'if(process.env.CLODEX_NATIVE_CONTEXT_OWNER==="1")return!1;'
        + 'if(' + isDisabled + '())return!1;'
        + 'return ' + readSetting + '("autoCompactEnabled",!0).value}',
      { marker: MARKER, required: true }
    );
  }

  // PATCH X2 — prevent Claude's local context guard from blocking a Clodex child.
  {
    const MARKER = '/*clodex:native-context-guard*/';
    applyOnce(
      'PATCH X2: native context guard',
      /(function ([\w$]+)\(([\w$]+),([\w$]+),([\w$]+),([\w$]+)=\4,([\w$]+)\)\{)(let ([\w$]+)=\7\?\?([\w$]+)\(\4,\5\),([\w$]+)=\5\.enabled\?\9:\4,([\w$]+)=\11-20000,([\w$]+)=\5\.testBlockingOverride,)/,
      (_m, head, _fn, _usage, _window, _options, _blockingDefault, _override, body) =>
        head + MARKER
        + 'if(process.env.CLODEX_NATIVE_CONTEXT_OWNER==="1")return{level:"ok",pctLeft:100};'
        + body,
      { marker: MARKER, required: true }
    );
  }

  // PATCH X3 — suppress Claude's background precomputed auto-compaction arm.
  {
    const MARKER = '/*clodex:native-precompute-owner*/';
    applyOnce(
      'PATCH X3: native precompute owner',
      /(function ([\w$]+)\(([\w$]+),([\w$]+),([\w$]+),([\w$]+)\)\{)(let ([\w$]+)=([\w$]+)\(\4,\5,\6\),([\w$]+)=\8\.enabled\?\5:void 0,([\w$]+)=([\w$]+)\(\4,\10\);if\(!([\w$]+)\(\4,\5\)\)return \3>=([\w$]+)\(\11,\8\);)/,
      (_m, head, _fn, _usage, _model, _window, _extra, body) =>
        head + MARKER
        + 'if(process.env.CLODEX_NATIVE_CONTEXT_OWNER==="1")return!1;'
        + body,
      { marker: MARKER, required: true }
    );
  }

  // ---------------------------------------------------------------------------
  // PATCH X4 — keep Claude's derived context window at the model cap.
  //
  // The owner flag suppresses Claude's compaction decision, but the resolver is
  // also consulted by request preflight and status calculations. If a caller
  // supplies CLAUDE_CODE_AUTO_COMPACT_WINDOW, leaving that value in the
  // resolver can still produce a local hard-limit rejection before Clodex's
  // native lifecycle gets a chance to compact. Owner mode therefore ignores
  // that local window and uses Claude's resolved model cap (currently 1M for
  // Sol/Luna). Non-owner launches retain the upstream env behavior.
  // ---------------------------------------------------------------------------
  {
    const MARKER = '/*clodex:native-context-window*/';
    applyOnce(
      'PATCH X4: native context window',
      /(function ([\w$]+)\(([\w$]+),([\w$]+),([\w$]+)=([\w$]+)\(\)\)\{)(let ([\w$]+)=([\w$]+)\(\3\),([\w$]+)=([\w$]+)\(\3,\5\);)(if\(process\.env\.CLAUDE_CODE_AUTO_COMPACT_WINDOW\))/,
      (_m, head, _resolver, _model, _setting, _clientData, _readClientData, declarations, _modelKey, _normalizeModel, modelCap, _resolveModelCap, autoCompactGuard) =>
        head + declarations + MARKER
        + 'if(process.env.CLODEX_NATIVE_CONTEXT_OWNER==="1")return{window:' + modelCap
        + ',configured:' + modelCap + ',source:"owner"};'
        + autoCompactGuard,
      { marker: MARKER, required: true }
    );
  }

  // Claude Code separately classifies context-window sources and warns for
  // models it does not recognize. The configured model list is broader than
  // the known-context table, so only bypass that warning when Clodex has a
  // concrete window for the exact alias or canonical id.
  {
    const MARKER = '/*ccpatch:known-context-model*/';
    const knownContexts = JSON.stringify(CONTEXT_BY_KEY);
    const guard = MARKER
      + '!Object.prototype.hasOwnProperty.call(' + knownContexts
      + ',String(e||"").trim().toLowerCase())&&';
    const name = 'PATCH X4b: known context model';

    if (Object.keys(CONTEXT_BY_KEY).length === 0) {
      log('SKIP', name, 'no configured context windows');
    } else if (js.includes(MARKER)) {
      applyOnce(
        name + ' (refresh)',
        /\/\*ccpatch:known-context-model\*\/!Object\.prototype\.hasOwnProperty\.call\(\{[^{}]*\},String\(e\|\|""\)\.trim\(\)\.toLowerCase\(\)\)&&/,
        () => guard,
        { required: true, noopIsSkip: true },
      );
    } else {
      applyOnce(
        name,
        /(if\([\w$]+\(\)&&![\w$]+\.CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT&&)(![\w$]+\(e,r\)&&![\w$]+\(e\)&&![\w$]+\(e,[\w$]+\)\)return\{window:[\w$]+,configured:[\w$]+,source:"unknown-model"\})/,
        (_m, prefix, body) => prefix + guard + body,
        { required: true },
      );
    }
  }

  // Claude Code emits its visible unrecognized-model warning through a second,
  // independent path. Recognize every configured Clodex identity there too.
  {
    const MARKER = '/*ccpatch:known-warning-model*/';
    const configuredKeys = JSON.stringify([...CONFIGURED_CAPABILITY_KEYS]);
    const guard = (model: string) => MARKER
      + 'if(' + configuredKeys
      + '.includes(String(' + model + '||"").trim().toLowerCase()))return;';
    const name = 'PATCH X4c: known warning model';

    if (CONFIGURED_CAPABILITY_KEYS.size === 0) {
      log('SKIP', name, 'no configured models');
    } else if (js.includes(MARKER)) {
      applyOnce(
        name + ' (refresh)',
        /\/\*ccpatch:known-warning-model\*\/if\(\[[^;]*\]\.includes\(String\(([\w$]+)\|\|""\)\.trim\(\)\.toLowerCase\(\)\)\)return;/,
        (_m, model) => guard(model),
        { required: true, noopIsSkip: true },
      );
    } else {
      applyOnce(
        name,
        /(function [\w$]+\(([\w$]+),([\w$]+)\)\{try\{if\([\w$]+\(\2\)\)return;let ([\w$]+)=[\w$]+\(\2\);)(if\(![\w$]+\(\)\.claim\(`unrecognized-model-signal:\$\{\4\}`\)\)return;)/,
        (_m, prefix, _inputModel, _querySource, normalizedModel, claim) =>
          prefix + guard(normalizedModel) + claim,
        { required: true },
      );
    }
  }

  // PATCH X5 — opt in to Claude Code's bundled native Computer Use MCP.
  //
  // Claude Code ships a macOS-native computer-use MCP server and guards both
  // its dynamic registration and its tools/list response through one predicate.
  // Keep Claude's HIPAA guard authoritative, but permit an explicit Clodex env
  // opt-in to bypass the Anthropic subscription-tier / rollout checks. The
  // surrounding upstream call site still limits automatic registration to
  // interactive macOS sessions.
  //
  // Off by default: users must set CLODEX_NATIVE_COMPUTER_USE=1.
  // ---------------------------------------------------------------------------
  {
    const MARKER = '/*clodex:native-computer-use*/';
    applyOnce(
      'PATCH X5: native Computer Use opt-in',
      /function ([\w$]+)\(\)\{if\(([\w$]+)\("hipaa"\)\)return!1;return ([\w$]+)\(\)&&([\w$]+)\(\)\.enabled\}/,
      (_m, predicate, hipaaGate, tierGate, rolloutGate) =>
        'function ' + predicate + '(){if(' + hipaaGate + '("hipaa"))return!1;'
        + MARKER + 'if(process.env.CLODEX_NATIVE_COMPUTER_USE==="1")return!0;'
        + 'return ' + tierGate + '()&&' + rolloutGate + '().enabled}',
      { marker: MARKER, required: false }
    );
  }

  // ---------------------------------------------------------------------------
  // PATCH X6 — make the explicit native Computer Use opt-in global.
  //
  // Upstream requires enabling the built-in `computer-use` server separately
  // in every project. When the same Clodex env opt-in is set, treat that server
  // as enabled without changing the normal project-scoped behavior for any
  // other MCP. Removing the env restores Claude Code's upstream toggle logic.
  // ---------------------------------------------------------------------------
  {
    const MARKER = '/*clodex:native-computer-use-default*/';
    applyOnce(
      'PATCH X6: native Computer Use default enable',
      /function ([\w$]+)\(e\)\{let t=([\w$]+)\(\);if\(([\w$]+)\(e\)\)return!([\w$]+)\(t\.enabledMcpServers\)\.includes\(e\);return ([\w$]+)\(t\.disabledMcpServers\)\.includes\(e\)\}/,
      (_m, predicate, readProject, isBuiltin, normalizeEnabled, normalizeDisabled) =>
        'function ' + predicate + '(e){'
        + MARKER + 'if(' + isBuiltin + '(e)&&process.env.CLODEX_NATIVE_COMPUTER_USE==="1")return!1;'
        + 'let t=' + readProject + '();if(' + isBuiltin + '(e))return!'
        + normalizeEnabled + '(t.enabledMcpServers).includes(e);return '
        + normalizeDisabled + '(t.disabledMcpServers).includes(e)}',
      { marker: MARKER, required: false }
    );
  }

  // ---------------------------------------------------------------------------
  // PATCH X7 — make Workflow's agent stall watchdog configurable.
  //
  // Claude Code's Workflow runtime abandons an agent after 180 seconds without
  // a semantic content event. OpenAI-family models can remain active beyond
  // that while producing a large tool argument that Clodex must buffer until it
  // can sanitize the complete JSON object. HTTP keepalive pings intentionally
  // do not count as agent progress, so expose a bounded opt-in override.
  //
  // Clodex defaults to 10 minutes. Values are clamped to 3–30 minutes to
  // prevent accidental zero/negative or effectively unbounded waits.
  // ---------------------------------------------------------------------------
  {
    const MARKER = '/*clodex:workflow-stall-timeout*/';
    applyOnce(
      'PATCH X7: Workflow agent stall timeout',
      /(Be concise \\u2014 the script will parse your output\.`(?:,[\w$]+){4},)([\w$]+)=180000(,[\w$]+=5;var)/,
      (_m, prefix, timeoutName, suffix) =>
        prefix + timeoutName + '=' + MARKER
        + 'Math.min(Math.max(Number(process.env.CLODEX_WORKFLOW_STALL_TIMEOUT_MS)||600000,180000),1800000)'
        + suffix,
      { marker: MARKER, required: false }
    );
  }

  // ---------------------------------------------------------------------------
  // PATCH X8 — retain the last nonzero Workflow agent usage sample.
  //
  // Translated streams begin with an Anthropic-shaped message_start carrying
  // zero usage because OpenAI reports authoritative cache-aware usage only at
  // completion. Claude's Workflow loop replaces its progress counter for every
  // assistant event, so a subsequent zero-valued streaming placeholder erases
  // the last completed response's real token count and leaves the UI at 0 tok.
  //
  // Preserve the previous sample when the incoming total is zero. Native Claude
  // streams are unchanged because their message_start usage is already nonzero.
  // ---------------------------------------------------------------------------
  {
    const MARKER = '/*clodex:workflow-token-progress*/';
    const name = 'PATCH X8: Workflow token progress';
    if (js.includes(MARKER)) {
      log('SKIP', name, 'already patched');
    } else {
      const assistantRe = /if\(([\w$]+)=([\w$]+),([\w$]+)\?\.\push\(\2\),!\2\.isApiErrorMessage\)\{([\w$]+\?\.[\w$]+\(\)),([\w$]+)=([\w$]+)\(\2\.message\.usage\);let ([\w$]+)=\2\.message\.model;/g;
      const matches = [...js.matchAll(assistantRe)];
      if (matches.length !== 1) {
        log('FAIL', name, matches.length === 0
          ? 'anchor not found'
          : 'anchor matched ' + matches.length + ' times (expected 1)');
      } else {
        const match = matches[0]!;
        const index = match.index;
        const [whole, lastMessage, message, messages, responseProgress, tokens, countUsage, model] = match;
        const progressSlice = js.slice(index, index + 3000);
        const progressRe = new RegExp(
          '([\\w$]+)\\("progress",\\{tokens:([\\w$]+)\\+' + reEsc(tokens!)
          + ',toolCalls:([\\w$]+)\\+([\\w$]+)\\}\\)'
        );
        const progress = progressSlice.match(progressRe);
        const outerAssistant = 'if(' + message + '.type==="assistant"){';
        const outerAssistantIndex = js.lastIndexOf(outerAssistant, index);
        const previousContinue = js.lastIndexOf('continue}', outerAssistantIndex);
        const continueAdjacent = previousContinue >= 0
          && previousContinue + 'continue}'.length === outerAssistantIndex;

        if (!progress || !continueAdjacent) {
          log('FAIL', name, !continueAdjacent
            ? 'user/assistant boundary not found'
            : 'progress emitter not found');
        } else {
          const [, emitProgress, priorTokens, priorTools, toolCalls] = progress;
          const refresh =
            MARKER
            + 'let __clodexWorkflowUsage=' + lastMessage + '?'
            + countUsage + '(' + lastMessage + '.message.usage):0;'
            + 'if(__clodexWorkflowUsage>0){' + tokens + '=__clodexWorkflowUsage;'
            + emitProgress + '("progress",{tokens:' + priorTokens + '+' + tokens
            + ',toolCalls:' + priorTools + '+' + toolCalls + '})}';
          const before = js.slice(0, previousContinue);
          const between = js.slice(previousContinue + 'continue}'.length, index);
          const afterAssistant = js.slice(index + whole.length);
          const retainedAssistant =
            'if(' + lastMessage + '=' + message + ',' + messages + '?.push(' + message + '),!'
            + message + '.isApiErrorMessage){' + responseProgress + ';let __clodexAssistantUsage='
            + countUsage + '(' + message + '.message.usage);'
            + 'if(__clodexAssistantUsage>0)' + tokens + '=__clodexAssistantUsage;'
            + 'let ' + model + '=' + message + '.message.model;';
          js = before + refresh + 'continue}' + between + retainedAssistant + afterAssistant;
          log('OK', name);
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // PATCH X9 — expose Claude's native /fast control for Clodex OpenAI routes.
  //
  // Claude normally limits Fast to first-party Opus models, checks entitlement
  // directly against api.anthropic.com, persists the preference globally, and
  // omits the request field when Fast is off. A Clodex child instead:
  //   - permits the UI under an explicit child-only env flag;
  //   - treats configured OpenAI OAuth identities as Fast-capable;
  //   - reads/writes only session flag state;
  //   - emits explicit fast/standard request intent so /fast off can override a
  //     launch that started with `clodex claude --fast`;
  //   - uses provider-neutral copy while leaving ordinary Claude unchanged.
  // ---------------------------------------------------------------------------
  {
    const envGate = 'process.env.CLODEX_CLAUDE_FAST_MODE==="1"';

    applyOnce(
      'PATCH X9a: Clodex Fast provider gate',
      /function ([\w$]+)\(\)\{if\(([\w$]+)\(\)!=="firstParty"\)return!1;return!([\w$]+)\.CLAUDE_CODE_DISABLE_FAST_MODE\}/,
      (_m, predicate, providerKind, configVar) =>
        'function ' + predicate + '(){/*ccpatch:fast-provider*/if(' + envGate + ')return!'
        + configVar + '.CLAUDE_CODE_DISABLE_FAST_MODE;if(' + providerKind
        + '()!=="firstParty")return!1;return!' + configVar + '.CLAUDE_CODE_DISABLE_FAST_MODE}',
      { marker: '/*ccpatch:fast-provider*/', required: true },
    );

    const fastVerdicts = Object.fromEntries([...FAST_MODE_KEYS].map(key => [key, true]));
    applyOnce(
      'PATCH X9b: Clodex Fast model capability',
      /(function ([\w$]+)\(e\)\{if\(!([\w$]+)\(\)\)return!1;let ([\w$]+)=e\?\?([\w$]+)\(\),([\w$]+)=([\w$]+)\(\4\);)(if\(([\w$]+)\(([\w$]+)\(\6\),"fast_mode"\)\)return!0;)/,
      (_m, head, _predicate, _fastEnabled, _model, _defaultModel, normalized, _normalize, body) =>
        head + '/*ccpatch:fast-model*/var _ccf=Object.assign(Object.create(null),'
        + JSON.stringify(fastVerdicts) + ')[String(' + normalized
        + '||"").trim().toLowerCase()];if(' + envGate + ')return _ccf===!0;'
        + body,
      { marker: '/*ccpatch:fast-model*/', required: true },
    );

    applyOnce(
      'PATCH X9c: Clodex Fast initial session state',
      /function ([\w$]+)\(e\)\{if\(e\.fastMode!==!0\)return!1;if\(!e\.fastModePerSessionOptIn\)return!0;if\(([\w$]+)\("policySettings"\)\?\.fastModePerSessionOptIn===!0\)return!1;return \2\("flagSettings"\)\?\.fastMode===!0\}/,
      (_m, predicate, readSettings) =>
        'function ' + predicate + '(e){/*ccpatch:fast-session-init*/if(' + envGate
        + '){let _ccs=' + readSettings + '("flagSettings")?.fastMode;return _ccs===!0'
        + '||(_ccs===void 0&&process.env.CLODEX_CLAUDE_FAST_DEFAULT==="1")}if(e.fastMode!==!0)'
        + 'return!1;if(!e.fastModePerSessionOptIn)return!0;if(' + readSettings
        + '("policySettings")?.fastModePerSessionOptIn===!0)return!1;return '
        + readSettings + '("flagSettings")?.fastMode===!0}',
      { marker: '/*ccpatch:fast-session-init*/', required: true },
    );

    applyOnce(
      'PATCH X9d: Clodex Fast session-only writes',
      /(function ([\w$]+)\(([\w$]+),([\w$]+),([\w$]+)=!0,([\w$]+)\)\{)(if\(([\w$]+)\(\),!\5\))/,
      (_m, head, _fn, _value, _context, persist, _extra, body) =>
        head + '/*ccpatch:fast-session-write*/if(' + envGate + ')' + persist + '=!1;' + body,
      { marker: '/*ccpatch:fast-session-write*/', required: true },
    );

    applyOnce(
      'PATCH X9e: Clodex Fast session-only status',
      /(async function ([\w$]+)\(([\w$]+),([\w$]+),([\w$]+),([\w$]+),([\w$]+)=!0,([\w$]+)\)\{)(let [\w$]+=[\w$]+\(\);if\([\w$]+\)return`Fast mode unavailable: \$\{[\w$]+\}`;)/,
      (_m, head, _fn, _value, _context, _model, _request, persist, _extra, body) =>
        head + '/*ccpatch:fast-session-status*/if(' + envGate + ')' + persist + '=!1;' + body,
      { marker: '/*ccpatch:fast-session-status*/', required: true },
    );

    applyOnce(
      'PATCH X9f: Clodex Fast explicit request intent',
      /(\.\.\.)([\w$]+)!==void 0&&\{speed:\2\}/,
      (_m, spread, speed) =>
        spread + '/*ccpatch:fast-request*/(' + speed + '!==void 0||' + envGate
        + ')&&{speed:' + speed + '??"standard"}',
      { marker: '/*ccpatch:fast-request*/', required: true },
    );

    applyOnce(
      'PATCH X9g: Clodex Fast model label',
      /function ([\w$]+)\(\)\{return"Opus 5"\}/,
      (_m, label) =>
        'function ' + label + '(){/*ccpatch:fast-label*/return ' + envGate
        + '?"current session model":"Opus 5"}',
      { marker: '/*ccpatch:fast-label*/', required: true },
    );

    applyOnce(
      'PATCH X9h: Clodex Fast dialog copy',
      /(subtitle:)(`High-speed mode for \$\{[\w$]+\}\. Draws from usage credits at a higher rate\. Separate rate limits apply\.`)/,
      (_m, prefix, nativeCopy) =>
        prefix + '/*ccpatch:fast-copy*/' + envGate
        + '?"High-speed processing for this session. The upstream provider reports the actual service tier.":'
        + nativeCopy,
      { marker: '/*ccpatch:fast-copy*/', required: true },
    );

    applyOnce(
      'PATCH X9i: Clodex Fast non-interactive default',
      /(if\(([\w$]+)\(\)&&([\w$]+)\(\)&&!([\w$]+)\)return"sdk_opt_in_required";)/,
      (_m, _gate, sdkMode, requiresOptIn, flagFast) =>
        '/*ccpatch:fast-sdk-default*/if(' + sdkMode + '()&&' + requiresOptIn
        + '()&&!' + flagFast + '&&!(' + envGate + '))return"sdk_opt_in_required";',
      { marker: '/*ccpatch:fast-sdk-default*/', required: true },
    );
  }

  // PATCH 8 — per-model effort capability gates.
  //
  // Claude Code checks three separate resolvers before it exposes effort at all,
  // includes xhigh/max in the picker, and emits effort.level in status hooks.
  // Inject model-specific lookups after the native denylist, but before the
  // built-in metadata and provider-fallback checks.
  // ---------------------------------------------------------------------------
  function patchEffortCapability(
    capability: 'effort' | 'xhigh_effort' | 'max_effort',
    marker: string,
    name: string,
    anchor: RegExp,
  ): void {
    const verdicts = Object.fromEntries(
      [...CONFIGURED_CAPABILITY_KEYS].map(key => {
        const effort = EFFORT_BY_KEY[key];
        return [
          key,
          effort !== undefined && (
            capability === 'effort'
            || effort.levels.includes(capability === 'xhigh_effort' ? 'xhigh' : 'max')
          ),
        ];
      }),
    );
    const hasMarker = js.includes(marker);
    if (Object.keys(verdicts).length === 0 && !hasMarker) return;

    const snippet = (arg: string) =>
      marker
      + 'var _ccv=Object.assign(Object.create(null),' + JSON.stringify(verdicts)
      + ')[String(' + arg + '||"").trim().toLowerCase()];'
      + 'if(_ccv!==void 0)return _ccv;';

    if (hasMarker) {
      const markerPattern = reEsc(marker);
      applyOnce(
        name + ' (refresh)',
        new RegExp(
          markerPattern
          + 'var _ccv=Object\\.assign\\(Object\\.create\\(null\\),\\{[^{}]*\\}\\)'
          + '\\[String\\(([\\w$]+)\\|\\|""\\)\\.trim\\(\\)\\.toLowerCase\\(\\)\\];'
          + 'if\\(_ccv!==void 0\\)return _ccv;',
        ),
        (_m, arg) => snippet(arg),
        { required: false, noopIsSkip: true },
      );
      return;
    }

    applyOnce(
      name,
      anchor,
      (_m, head, arg, body) => head + snippet(arg) + body,
      { required: false },
    );
  }

  patchEffortCapability(
    'effort',
    '/*ccpatch:effort*/',
    'PATCH 8a: effort capability',
    /(function [\w$]+\(([\w$]+)\)\{if\([\w$]+\(\2\)\)return!1;)(let [\w$]+=[\w$]+\(\2,"effort"\);)/,
  );
  patchEffortCapability(
    'xhigh_effort',
    '/*ccpatch:xhigh-effort*/',
    'PATCH 8b: xhigh effort capability',
    /(function [\w$]+\(([\w$]+)\)\{if\([\w$]+\(\2\)\)return!1;)(let [\w$]+=[\w$]+\(\2,"xhigh_effort"\);)/,
  );
  patchEffortCapability(
    'max_effort',
    '/*ccpatch:max-effort*/',
    'PATCH 8c: max effort capability',
    /(function [\w$]+\(([\w$]+)\)\{if\([\w$]+\(\2\)\)return!1;)(let [\w$]+=[\w$]+\(\2,"max_effort"\);)/,
  );

  // Claude normally clamps xhigh/max to high when the selected model does not
  // advertise that level. A Clodex launch must preserve the post-organization-
  // limit value so the daemon can apply the configured fallback policy.
  applyOnce(
    'PATCH 8d: daemon effort policy boundary',
    /(function [\w$]+\(([\w$]+),([\w$]+)\)\{let ([\w$]+)=\2;if\(typeof \4==="string"&&[\w$]+\(\4\)\)\4=[\w$]+\(\4,\3\);)(if\(\4==="max"&&!([\w$]+)\(\3\)\)\4="high";if\(\4==="xhigh"&&!([\w$]+)\(\3\)\)\4="high";return \4\})/,
    (_match, head, _requested, _model, resolved, body) =>
      head + '/*ccpatch:daemon-effort-policy*/if(process.env.CLODEX_REQUIRE_SERVER==="1")return '
      + resolved + ';' + body,
    { marker: '/*ccpatch:daemon-effort-policy*/', required: false },
  );

  // ---------------------------------------------------------------------------
  // PATCH 9 — per-model default effort.
  // ---------------------------------------------------------------------------
  const DEFAULT_EFFORT_MARKER = '/*ccpatch:default-effort*/';
  const defaults = Object.fromEntries(
    Object.entries(EFFORT_BY_KEY).map(([key, effort]) => [key, effort!.defaultLevel]),
  );
  if (Object.keys(defaults).length || js.includes(DEFAULT_EFFORT_MARKER)) {
    const snippet = (arg: string) =>
      DEFAULT_EFFORT_MARKER
      + 'var _cce=Object.assign(Object.create(null),' + JSON.stringify(defaults)
      + ')[String(' + arg + '||"").trim().toLowerCase()];'
      + 'if(_cce!==void 0)return _cce;';

    if (js.includes(DEFAULT_EFFORT_MARKER)) {
      applyOnce(
        'PATCH 9: default effort (refresh)',
        /\/\*ccpatch:default-effort\*\/var _cce=Object\.assign\(Object\.create\(null\),\{[^{}]*\}\)\[String\(([\w$]+)\|\|""\)\.trim\(\)\.toLowerCase\(\)\];if\(_cce!==void 0\)return _cce;/,
        (_m, arg) => snippet(arg),
        { required: false, noopIsSkip: true },
      );
    } else {
      applyOnce(
        'PATCH 9: default effort',
        /(function [\w$]+\(([\w$]+)\)\{)(return [\w$]+\([\w$]+\(\2\)\)\?\.default_effort\?\?"high"\})/,
        (_m, head, arg, body) => head + snippet(arg) + body,
        { required: false },
      );
    }
  }

  // PATCH 10 - restore the external network environment for child commands.
  // The injected contract uses compare-before-revert so settings overrides win.
  {
    const patchName = 'PATCH 10: child network environment';
    const marker = '/*ccpatch:child-network-env*/';
    const contractVar = q(NETWORK_ENV_CONTRACT_VAR);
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
      log('FAIL', patchName, 'child env passthrough appears ' + passthroughSites + ' times (expected 1)');
      fail('clodex patch: required patch failed: ' + patchName);
    }
    applyOnce(
      patchName,
      /(function [\w$]+\(\)\{)(let (?:[^;{}]|\{[^;{}]*\})*?[\w$]+\(process\.env\.CLAUDE_CODE_REMOTE\)\?(?:(?!\}\s*function )[\s\S])*?\)return process\.env;let ([\w$]+)=\{(?:(?!\}\s*function )[\s\S])*?return \3)(\})/,
      (match, head, body, _copyVar, tail) => {
        const at = js.indexOf(match);
        const bound = at < 0
          ? -1
          : blockEndIndex(js, at + head.length - 1) - at - (match.length - 1);
        const targetIsValid = requiredBodyLiterals.every(literal => body.includes(literal))
          && !/\bfunction\s*[\w$]*\(/.test(body)
          && bound === 0;
        if (!targetIsValid) {
          log('FAIL', patchName, 'target validation failed');
          fail('clodex patch: child network environment target validation failed');
        }
        const restoredBody = body.replace(/process\.env/g, '_clodexChildEnv');
        const restore = marker
          + 'let _clodexChildEnv=process.env,_clodexNetworkRaw=_clodexChildEnv[' + contractVar + '];'
          + 'if(_clodexNetworkRaw!==void 0){_clodexChildEnv={..._clodexChildEnv};'
          + 'delete _clodexChildEnv[' + contractVar + '];try{'
          + 'let _clodexNetwork=JSON.parse(_clodexNetworkRaw);'
          + 'if(_clodexNetwork&&typeof _clodexNetwork==="object"&&!Array.isArray(_clodexNetwork)'
          + '&&_clodexNetwork.version===1&&_clodexNetwork.original'
          + '&&typeof _clodexNetwork.original==="object"&&!Array.isArray(_clodexNetwork.original)'
          + '&&_clodexNetwork.injected&&typeof _clodexNetwork.injected==="object"'
          + '&&!Array.isArray(_clodexNetwork.injected)'
          + '&&Object.keys(_clodexNetwork.original).every(_clodexKey=>'
          + networkVars + '.includes(_clodexKey)'
          + '&&(typeof _clodexNetwork.original[_clodexKey]==="string"'
          + '||_clodexNetwork.original[_clodexKey]===null)'
          + '&&Object.prototype.hasOwnProperty.call(_clodexNetwork.injected,_clodexKey))'
          + '&&Object.keys(_clodexNetwork.injected).every(_clodexKey=>'
          + networkVars + '.includes(_clodexKey)'
          + '&&(typeof _clodexNetwork.injected[_clodexKey]==="string"'
          + '||_clodexNetwork.injected[_clodexKey]===null)'
          + '&&Object.prototype.hasOwnProperty.call(_clodexNetwork.original,_clodexKey)))'
          + 'for(let _clodexKey of ' + networkVars + '){'
          + 'if(Object.prototype.hasOwnProperty.call(_clodexNetwork.original,_clodexKey)'
          + '&&Object.prototype.hasOwnProperty.call(_clodexNetwork.injected,_clodexKey)){'
          + 'let _clodexOriginal=_clodexNetwork.original[_clodexKey],'
          + '_clodexInjected=_clodexNetwork.injected[_clodexKey],'
          + '_clodexCurrent=_clodexChildEnv[_clodexKey]===void 0?null:_clodexChildEnv[_clodexKey];'
          + 'if((typeof _clodexOriginal==="string"||_clodexOriginal===null)'
          + '&&(typeof _clodexInjected==="string"||_clodexInjected===null)'
          + '&&_clodexCurrent===_clodexInjected){if(_clodexOriginal===null)'
          + 'delete _clodexChildEnv[_clodexKey];else '
          + '_clodexChildEnv[_clodexKey]=_clodexOriginal}}}}catch(_clodexError){}}';
        return head + restore + restoredBody + tail;
      },
      { marker, required: true },
    );
  }

  return { content: js, results: report };
}
