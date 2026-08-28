// src/patcher/index.ts — clodex patch: first-class Claude Code binary patcher.
//
// Uses tweakcc's programmatic API (readContent/writeContent — an exact-pinned,
// declared dependency; no npx, no network) to extract the bundled JS from the
// Claude Code binary, applies the clodex patch sites in-process
// (see patch-transforms.ts), and repacks. Adds:
//  - a fixed compatibility patch set; model metadata uses Claude settings,
//  - auto-apply: no confirmation, concise summary,
//  - idempotence: a manifest (~/.clodex/patch-state.json) records the claude
//    version + config hash; unchanged config → fast no-op,
//  - re-patch: stale config/version → seed the candidate from the pristine
//    backup instead of the live binary, so a patch is never stacked on a patch,
//  - a content-addressed pristine backup per version+content
//    (~/.tweakcc/claude-<ver>-<sha>.orig, see patch-backup.ts) that is only ever
//    used once its provenance is established,
//  - atomic publication: the patch is built in a sibling temp dir and renamed
//    over the live binary only after it fully succeeds,
//  - a pid lock (~/.clodex/patch.lock) so concurrent launches cannot race.

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  openSync,
  closeSync,
  realpathSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import pc from 'picocolors';
import * as p from '@clack/prompts';
import { getAppHome } from '../config/paths.js';
import { loadPreferences } from '../config/config.js';
import { loadRegistry } from '../registry/io.js';
import { findModelsDevModel } from '../registry/models-dev.js';
import { findClaudeBinary, getClaudeVersionForBinary } from '../runtime/launch.js';
import {
  captureMachOSignatureMetadata,
  resignMachOBinary,
  restoreEntryModuleName,
  shimEntryModuleName,
  type MachOSignatureMetadata,
} from '../bun-entry-module.js';
import {
  applyBundleWritePlan,
  planBundleWrite,
  readClaudeBundle,
  splitBundleSource,
  writableModuleIndex,
  type ClaudeBundle,
} from '../bun-bundle.js';
import {
  backupDir,
  collectPristineFacts,
  contentAddressedBackupPath,
  isPatchedClaudeSource,
  looksLikeLegacyClodexPatch,
  planInspectedPristineSource,
  planPristineSource,
  planRestoreOnly,
  sha256File,
  tweakccMirrorBackupPath,
  type PristineFacts,
  type PristinePlan,
  type ResolvedPristinePlan,
} from './backup.js';
import type { Installation } from 'tweakcc';
import { httpProxyDisplayName, httpProxyModelId } from '../http-proxy/routes.js';
import { stripOneMContextSuffix } from '../models/context-model-id.js';
import {
  contextLimitsFrom,
  readContextStop,
  resolveContextStop,
} from '../models/context-modes.js';
import { resolveContextWindow } from '../models/context-window.js';
import { projectProviderCachedModels } from '../registry/materialize.js';
import { getPatchReasoningCapabilities } from '../provider-factory.js';
import {
  describeModelAliasRejection,
  normalizeModelAliases,
  type ModelAliasRejection,
  type StoredModelAlias,
} from '../models/aliases.js';
import {
  applyClodexPatches,
  formatPatchSiteLine,
  patchEntryAliases,
  PatchApplyError,
  projectNativeEffort,
  PATCH_TRANSFORMS_VERSION,
  type PatchSiteResult,
  type PatchScriptModelConfig,
} from './transforms.js';

const SUPPORTED_CLAUDE_CODE_VERSION = '2.1.250';
const COMPATIBILITY_PATCH_CONFIG: DesiredPatchConfig = {
  config: {},
  unknownWindows: [],
  rejectedAliases: [],
  rejectedAliasRejections: [],
};

function isString<Value>(value: Value): value is Value & string {
  return typeof value === 'string';
}

function isNumber<Value>(value: Value): value is Value & number {
  return typeof value === 'number';
}

// ── Manifest ────────────────────────────────────────────────────────────────

export interface PatchManifest {
  /** Resolved (real) path of the patched claude binary. */
  binaryPath: string;
  /** `claude --version` at patch time. */
  claudeVersion: string;
  /** sha256 of the transform-set version and compatibility patch config. */
  configHash: string;
  /** Size in bytes of the binary after patching (cheap staleness probe). */
  patchedSize: number;
  /** sha256 of the binary after patching. */
  patchedSha256: string;
  /** Pristine backup used for restore. */
  backupPath: string;
  /**
   * sha256 of the pristine bytes in `backupPath`. Written since content-addressed
   * backups landed; absent in manifests from older installs, so readers must
   * treat it as optional.
   */
  pristineSha256?: string;
  patchedAt: string;
}

export function getPatchManifestPath(): string {
  return join(getAppHome(), 'patch-state.json');
}

function getPatchLockPath(): string {
  return join(getAppHome(), 'patch.lock');
}

export function readPatchManifest(path = getPatchManifestPath()): PatchManifest | null {
  try {
    // SAFETY: The required manifest identity fields are checked before this value is returned.
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as PatchManifest;
    if (isString(parsed.binaryPath) && isString(parsed.configHash)) {
      return parsed;
    }
  } catch {
    // missing or invalid manifest → unpatched
  }
  return null;
}

function writePatchManifest(manifest: PatchManifest, path = getPatchManifestPath()): void {
  mkdirSync(getAppHome(), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
}

// ── Desired patch config (pure given inputs) ────────────────────────────────

export interface DesiredPatchConfig {
  config: PatchScriptModelConfig;
  /** Model ids whose context window is unknown (Claude Code will warn and use its fallback). */
  unknownWindows: string[];
  /** Saved aliases excluded from the patch while remaining in configuration. */
  rejectedAliases: StoredModelAlias[];
  rejectedAliasRejections: ModelAliasRejection[];
}

/** Model metadata the patch bakes in, resolved from the registry models cache. */
export interface PatchModelMeta {
  contextWindow?: number;
  /** Canonical label, e.g. `GPT-5.6 Sol (OpenAI (ChatGPT))`. */
  displayName?: string;
  effort?: {
    levels: string[];
    defaultLevel: string;
  };
}

/**
 * Build the patch model config from favorites + aliases.
 * Keys are the bare `clodex:<provider>:<model>` ids (no [1m] suffix — the
 * context patch and the suffix are mutually exclusive). When an entry has
 * aliases, every alias becomes a model identity inside the patched binary.
 */
export function buildPatchModelConfig(
  favorites: Array<{ providerId: string; modelId: string }>,
  aliases: StoredModelAlias[] | undefined,
  modelMetaFor: (providerId: string, modelId: string) => PatchModelMeta | undefined,
): DesiredPatchConfig {
  const config: PatchScriptModelConfig = {};
  const unknownWindows: string[] = [];
  const normalizedAliases = normalizeModelAliases(aliases);
  const favoriteTargets = new Set(
    favorites.map(favorite => `${favorite.providerId}:${favorite.modelId}`),
  );
  const targetRejections: ModelAliasRejection[] = normalizedAliases.accepted
    .filter(({ alias }) => (
      !favoriteTargets.has(`${alias.providerId}:${alias.modelId}`)
    ))
    .flatMap(({ sources }) => sources.map(source => ({
      alias: source,
      reason: 'target-not-favorite',
    })));
  const aliasesByFavorite = new Map<string, string[]>();
  for (const alias of normalizedAliases.aliases) {
    const target = `${alias.providerId}:${alias.modelId}`;
    if (!favoriteTargets.has(target)) continue;
    const targetAliases = aliasesByFavorite.get(target) ?? [];
    targetAliases.push(alias.name);
    aliasesByFavorite.set(target, targetAliases);
  }

  for (const favorite of favorites) {
    const id = stripOneMContextSuffix(httpProxyModelId(favorite.providerId, favorite.modelId));
    if (config[id]) continue;
    const meta = modelMetaFor(favorite.providerId, favorite.modelId);
    const context = meta?.contextWindow;
    const modelAliases = aliasesByFavorite.get(`${favorite.providerId}:${favorite.modelId}`);
    const entry: PatchScriptModelConfig[string] = {};
    if (modelAliases?.length === 1) entry.alias = modelAliases[0];
    else if (modelAliases?.length) entry.aliases = modelAliases;
    if (context === undefined || context <= 0) unknownWindows.push(id);
    else entry.context = context;
    const display = meta?.displayName?.trim();
    if (display) entry.display = display;
    const effort = projectNativeEffort(meta?.effort);
    if (effort) entry.effort = effort;
    config[id] = entry;
  }
  return {
    config,
    unknownWindows,
    rejectedAliases: [
      ...normalizedAliases.rejected,
      ...targetRejections.map(rejection => rejection.alias),
    ],
    rejectedAliasRejections: [
      ...normalizedAliases.rejections,
      ...targetRejections,
    ],
  };
}

export function reportRejectedModelAliases(
  rejections: ModelAliasRejection[],
): void {
  for (const rejection of rejections) {
    p.log.warn(
      `Saved model alias ${JSON.stringify(rejection.alias.name)} was not patched — `
      + `${describeModelAliasRejection(rejection.reason)}. The saved entry was preserved.`,
    );
  }
}

/** Canonical (key-sorted) hash of the transform-set version and patch model config. */
export function computePatchConfigHash(
  config: PatchScriptModelConfig,
  transformsVersion = PATCH_TRANSFORMS_VERSION,
): string {
  const canonical = Object.keys(config).toSorted().map(key => {
    const entry = config[key]!;
    return [
      key,
      patchEntryAliases(entry),
      entry.context ?? null,
      entry.display ?? null,
      entry.effort?.levels ?? null,
      entry.effort?.defaultLevel ?? null,
    ];
  });
  return createHash('sha256').update(JSON.stringify([transformsVersion, canonical])).digest('hex');
}

/** Read favorites + aliases + registry model metadata from disk (no network, no credentials). */
export function buildDesiredPatchConfig(): DesiredPatchConfig {
  const prefs = loadPreferences();
  const favorites = prefs.favoriteModels ?? [];
  const aliases = prefs.modelAliases;
  const registry = loadRegistry();

  const meta = new Map<string, PatchModelMeta>();
  for (const provider of registry.providers) {
    const models = projectProviderCachedModels(provider);
    for (const model of models) {
      const npm = model.npm ?? provider.api.npm ?? '';
      const upstreamModelId = model.upstreamModelId ?? model.id;
      const modelsDev = findModelsDevModel(provider.id, model.id);
      const effort = getPatchReasoningCapabilities(npm, upstreamModelId, {
        providerId: provider.id,
        apiBaseUrl: model.apiUrl ?? provider.api.url,
        supportedParameters: model.supportedParameters,
        reasoning: model.reasoning ?? modelsDev?.reasoning,
        interleavedReasoningField:
          model.interleavedReasoningField ?? modelsDev?.interleaved?.field,
        upstreamModelId,
      });
      const limits = contextLimitsFrom(model, resolveContextWindow(model.id));
      const context = resolveContextStop(
        limits,
        readContextStop(prefs.modelContextModes, provider.id, model.id) ?? 'standard',
      );
      meta.set(`${provider.id}:${model.id}`, {
        contextWindow: context.effective > 0 ? context.effective : undefined,
        // Same label `clodex server` prints at startup and `models --list` shows.
        displayName: httpProxyDisplayName(model, provider.name),
        effort: effort.mode === 'controllable'
          ? { levels: effort.levels, defaultLevel: effort.defaultLevel }
          : undefined,
      });
    }
  }

  return buildPatchModelConfig(
    favorites,
    aliases,
    (providerId, modelId) => meta.get(`${providerId}:${modelId}`),
  );
}

// ── Staleness (pure) ────────────────────────────────────────────────────────

export type PatchState = 'unpatched' | 'current' | 'stale-config' | 'stale-binary';

export function evaluatePatchState(
  manifest: PatchManifest | null,
  current: { binaryPath: string; claudeVersion: string; configHash: string; binarySize?: number },
): PatchState {
  if (!manifest) return 'unpatched';
  if (manifest.binaryPath !== current.binaryPath) return 'unpatched';
  if (manifest.claudeVersion !== current.claudeVersion) return 'stale-binary';
  if (current.binarySize !== undefined && manifest.patchedSize !== current.binarySize) return 'stale-binary';
  if (manifest.configHash !== current.configHash) return 'stale-config';
  return 'current';
}

// ── Lock (pid + staleness) ──────────────────────────────────────────────────

const PATCH_LOCK_STALE_MS = 10 * 60 * 1000;

interface PatchLockContent {
  pid: number;
  startedAt: number;
}

function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // SAFETY: Node system errors expose `code`; absent codes produce the normal false result.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Try to take the patch lock. Returns a release function, or null when another
 * live process holds it. A lock left by a dead pid or older than 10 minutes is
 * treated as stale and replaced.
 */
export function tryAcquirePatchLock(
  lockPath = getPatchLockPath(),
  opts: { now?: number; isAlive?: (pid: number) => boolean } = {},
): (() => void) | null {
  const now = opts.now ?? Date.now();
  const isAlive = opts.isAlive ?? pidIsAlive;
  mkdirSync(join(lockPath, '..'), { recursive: true, mode: 0o700 });

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx');
      const content: PatchLockContent = { pid: process.pid, startedAt: now };
      writeFileSync(fd, JSON.stringify(content));
      closeSync(fd);
      return () => {
        try {
          unlinkSync(lockPath);
        } catch {
          // already gone
        }
      };
    } catch {
      // Lock exists — check staleness.
      let stale = false;
      try {
        // SAFETY: The lock is private Clodex state; its numeric fields are checked by use below.
        const existing = JSON.parse(readFileSync(lockPath, 'utf8')) as PatchLockContent;
        stale = !existing.pid
          || !isAlive(existing.pid)
          || (isNumber(existing.startedAt) && now - existing.startedAt > PATCH_LOCK_STALE_MS);
      } catch {
        stale = true; // unreadable lock file → stale
      }
      if (!stale) return null;
      try {
        unlinkSync(lockPath);
      } catch {
        // raced with the owner's cleanup — retry loop handles it
      }
    }
  }
  return null;
}

// ── Binary + backup helpers ─────────────────────────────────────────────────

/** Outcome of locating the binary `clodex patch` should operate on. */
type ClaudePatchTarget =
  | { ok: true; binaryPath: string; version: string }
  | { ok: false; reason: 'binary-not-found' }
  | { ok: false; reason: 'version-unknown'; binaryPath: string };

/**
 * Locate the REAL native binary, bypassing wrapper shims (e.g. cmux) that a
 * plain PATH lookup can return. Order (ported from the relay-ai wrapper):
 * TWEAKCC_CC_INSTALLATION_PATH → ~/.local/bin/claude (stable native-install
 * symlink) → findClaudeBinary() PATH lookup.
 *
 * The version is probed from THAT binary, never from whatever `claude` PATH
 * resolves to. The two chains diverge exactly when the overrides matter (a shim
 * on PATH, a different install under the override), and the version selects the
 * pristine backup that seeds the patch candidate — so a version borrowed from
 * another install publishes those other bytes over the user's Claude Code. There
 * is no fallback version for the same reason: an unprobeable binary is an error.
 */
function resolveClaudeBinaryForPatch(): ClaudePatchTarget {
  const envOverride = process.env['TWEAKCC_CC_INSTALLATION_PATH'];
  const nativeSymlink = join(
    process.env['HOME'] ?? process.env['USERPROFILE'] ?? homedir(),
    '.local',
    'bin',
    'claude',
  );
  const source = envOverride?.trim()
    || (existsSync(nativeSymlink) ? nativeSymlink : null)
    || findClaudeBinary();
  if (!source) return { ok: false, reason: 'binary-not-found' };
  let resolved: string;
  try {
    resolved = realpathSync(source);
  } catch {
    return { ok: false, reason: 'binary-not-found' };
  }
  try {
    if (!statSync(resolved).isFile()) return { ok: false, reason: 'binary-not-found' };
  } catch {
    return { ok: false, reason: 'binary-not-found' };
  }
  const version = getClaudeVersionForBinary(resolved);
  if (!version) return { ok: false, reason: 'version-unknown', binaryPath: resolved };
  return { ok: true, binaryPath: resolved, version };
}

/** Accurate, actionable message per failure reason — the two are NOT the same problem. */
function describePatchTargetFailure(target: Extract<ClaudePatchTarget, { ok: false }>): string {
  return target.reason === 'binary-not-found'
    ? 'claude binary not found. Install Claude Code or set TWEAKCC_CC_INSTALLATION_PATH.'
    : `Could not determine the version of ${target.binaryPath} (\`claude --version\` failed). `
      + 'clodex will not patch a binary whose version it cannot read, because the version selects the '
      + 'pristine backup it patches from. If a previous patch left the install broken, '
      + '`clodex patch --restore` still works — it reads the version from the patch manifest.';
}

// ── Patch reporting ─────────────────────────────────────────────────────────

/** Per-site report lines + summary, same shape the old tweakcc output showed. */
export function summarizePatchResults(results: PatchSiteResult[]): string[] {
  const lines = results.map(formatPatchSiteLine);
  const ok = results.filter(r => r.status === 'OK').length;
  const skip = results.filter(r => r.status === 'SKIP').length;
  const failed = results.filter(r => r.status === 'FAIL');
  lines.push(`clodex patch: ${ok} applied, ${skip} skipped, ${failed.length} failed`);
  if (failed.length) {
    lines.push(`clodex patch: FAILED patches: ${failed.map(f => f.name).join('; ')}`);
  }
  return lines;
}

// ── Apply / restore ─────────────────────────────────────────────────────────

export interface ApplyOutcome {
  ok: boolean;
  message: string;
  detailLines?: string[];
}

export type PatcherTweakccApi = Pick<
  typeof import('tweakcc'),
  'tryDetectInstallation' | 'readContent' | 'writeContent'
>;

/**
 * Establish that a backup really holds the pristine bytes of `version` before
 * anything is built from it. Content-addressed backups are already self-validated
 * by name; a legacy `claude-<ver>.orig` carries no hash, so the only evidence
 * that its bytes are that version is running it.
 *
 * Both callers put these bytes on the user's install — `applyPatch` seeds the
 * patch candidate from them and renames it into place, `--restore` copies them
 * over the binary directly — so an unverified backup is a silent downgrade
 * either way.
 */
function verifyPristineSource(
  plan: Extract<PristinePlan, { action: 'restore' }>,
  version: string,
): { ok: true } | { ok: false; message: string } {
  if (!plan.probeVersion) return { ok: true };
  const backupVersion = getClaudeVersionForBinary(plan.backupPath);
  if (backupVersion === version) return { ok: true };
  return {
    ok: false,
    message: `Refusing to use ${plan.backupPath} as the pristine source for claude ${version}: it reports `
      + `${backupVersion ? `version ${backupVersion}` : 'no version at all'}. `
      + 'That backup predates content-addressed backup names and does not hold this version\'s bytes. '
      + 'Remove it (or reinstall Claude Code), then run `clodex patch`.',
  };
}

/**
 * Publish a file into the backup directory atomically: write a temp file beside
 * the destination, then rename it into place.
 *
 * A plain `copyFileSync` of a ~250 MB binary that is interrupted (Ctrl-C, crash,
 * ENOSPC) leaves a TRUNCATED file under a name asserting its content hash. That
 * is the one corruption content-addressing cannot notice without re-hashing, and
 * it made `clodex patch` fail permanently with a misleading extraction error.
 * `rename` within one directory is atomic, so a backup file is either absent or
 * complete — never half-written.
 */
function publishBackupFile(from: string, to: string): void {
  const temp = `${to}.tmp-${process.pid}-${Date.now().toString(36)}`;
  try {
    copyFileSync(from, temp);
    renameSync(temp, to);
  } catch (err) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // best effort — the temp name is unique and does not match the scanner's
      // `claude-*.orig` pattern, so a leftover is never mistaken for a backup.
    }
    throw err;
  }
}

/**
 * Refuse bytes that already carry a clodex patch. `planInspectedPristineSource`
 * applies this rule to the LIVE binary; this is the same rule for bytes that came
 * out of a BACKUP, which `verifyPristineSource` cannot cover because it only
 * proves the version — and a patched claude reports its own version perfectly.
 */
function describePoisonedPristineSource(backupPath: string, version: string): string {
  return `Refusing to patch from ${backupPath}: those bytes already carry a clodex patch, `
    + 'so they are not pristine and patching them would stack a patch on a patch. '
    + `That backup was recorded as pristine for claude ${version} by an older clodex, which `
    + 'snapshotted whatever binary was live when no backup existed. '
    + `Delete ${backupPath}, reinstall Claude Code, then run \`clodex patch\`.`;
}

interface RestorePublicationOps {
  copyFile: typeof copyFileSync;
  rename: typeof renameSync;
  sha256: typeof sha256File;
  probeVersion: typeof getClaudeVersionForBinary;
}

/** Verify a sibling candidate completely before atomically replacing the live executable. */
export function publishPristineRestore(
  backupPath: string,
  binaryPath: string,
  pristineSha256: string,
  version: string,
  overrides: Partial<RestorePublicationOps> = {},
): void {
  const ops: RestorePublicationOps = {
    copyFile: copyFileSync,
    rename: renameSync,
    sha256: sha256File,
    probeVersion: getClaudeVersionForBinary,
    ...overrides,
  };
  const candidateDir = mkdtempSync(join(dirname(binaryPath), '.clodex-restore-'));
  const candidatePath = join(candidateDir, basename(binaryPath));
  try {
    ops.copyFile(backupPath, candidatePath);
    const candidateSha256 = ops.sha256(candidatePath);
    if (candidateSha256 !== pristineSha256) {
      throw new Error(
        `restore candidate hash mismatch: expected ${pristineSha256}, got ${candidateSha256}`,
      );
    }
    const candidateVersion = ops.probeVersion(candidatePath);
    if (candidateVersion !== version) {
      throw new Error(
        `restore candidate does not run as claude ${version}; found ${candidateVersion ?? 'no version'}`,
      );
    }
    ops.rename(candidatePath, binaryPath);
  } finally {
    rmSync(candidateDir, { recursive: true, force: true });
  }
}

export async function applyPatch(
  binaryPath: string,
  version: string,
  desired: DesiredPatchConfig,
  configHash: string,
  opts: {
    trace: boolean;
    manifest: PatchManifest | null;
    tweakcc?: PatcherTweakccApi;
  },
): Promise<ApplyOutcome> {
  let candidateDir: string | undefined;
  let results: PatchSiteResult[];
  let patchedSize: number;
  let patchedSha256: string;
  let backup: string;
  let pristineSha256: string;
  try {
    mkdirSync(backupDir(), { recursive: true });

    // tweakcc's lib entry pulls in its interactive-picker deps (ink/react), so
    // load it lazily — only when a patch is actually applied.
    const { tryDetectInstallation, readContent, writeContent } = opts.tweakcc
      ?? await import('tweakcc');

    // Everything below reads and writes the CANDIDATE; the live binary is only
    // touched by the final rename. Seeding it is also how the source gets
    // extracted, so no path pays for the (expensive, ~250 MB) extraction twice
    // unless the seed itself has to change.
    candidateDir = mkdtempSync(join(dirname(binaryPath), '.clodex-patch-'));
    const candidatePath = join(candidateDir, basename(binaryPath));
    const seedCandidate = async (
      from: string,
    ): Promise<{
      installation: Installation;
      source: string;
      bundle: ClaudeBundle | null;
      signature: MachOSignatureMetadata | null;
    }> => {
      copyFileSync(from, candidatePath);
      const signature = captureMachOSignatureMetadata(candidatePath);
      const shim = shimEntryModuleName(candidatePath);
      const installation = await tryDetectInstallation({ path: candidatePath });
      const bundle = readClaudeBundle(candidatePath);
      if (!bundle && installation.kind === 'native') {
        p.log.warn(
          `Could not read ${candidatePath} as a Bun module table; falling back to tweakcc's `
          + 'single-module reader.',
        );
      }
      const source = bundle ? bundle.source : await readContent(installation);
      if (shim) restoreEntryModuleName(candidatePath, shim);
      return {
        installation,
        source,
        bundle,
        signature,
      };
    };

    const facts: PristineFacts = collectPristineFacts({
      version,
      binaryPath,
      manifest: opts.manifest,
    });

    const initial = planPristineSource(facts);
    let loaded: {
      installation: Installation;
      source: string;
      bundle: ClaudeBundle | null;
      signature: MachOSignatureMetadata | null;
    } | null = null;
    let plan: ResolvedPristinePlan;
    if (initial.action === 'inspect') {
      // Unrecognized bytes. The only reliable "is this already patched?" signal
      // lives in the extracted JS (the native binary compresses it, so a raw
      // byte scan finds nothing), so seed the candidate from the LIVE binary and
      // inspect that copy — byte-identical, so it answers the question about the
      // live binary, which is what the R1 guard below turns on.
      loaded = await seedCandidate(binaryPath);
      if (looksLikeLegacyClodexPatch(loaded.source)) {
        p.log.warn(
          `${binaryPath} carries no clodex patch marker but does look like a patch from a clodex `
          + 'older than the current proof marker. Treating it as pristine; if Claude fails after '
          + 'patching, reinstall Claude Code and run `clodex patch` again.',
        );
      }
      plan = planInspectedPristineSource(facts, { patched: isPatchedClaudeSource(loaded.source) });
      // Only an unpatched live binary may be both snapshotted AND patched from.
      // Any other verdict means these bytes are not pristine: drop them and
      // re-seed from an established backup below.
      if (plan.action !== 'snapshot') loaded = null;
    } else {
      plan = initial;
    }

    if (plan.action === 'error') return { ok: false, message: plan.message };
    for (const note of plan.notes) p.log.warn(note);

    if (plan.action === 'restore') {
      const verified = verifyPristineSource(plan, version);
      if (!verified.ok) return { ok: false, message: verified.message };
      p.log.info(`Binary differs from its pristine backup — building a fresh patch candidate from ${plan.backupPath}.`);
    }
    pristineSha256 = plan.pristineSha256;
    backup = plan.backupPath;

    // Seed from the established backup on the `reuse` and `restore` paths
    // (`snapshot` already inspected the live binary's own bytes), then hold EVERY
    // path to the same rule: the bytes about to be patched must carry no clodex
    // patch marker. `verifyPristineSource` above only proves the version, and a
    // patched claude reports its version perfectly well.
    //
    // Nothing has been written to the backup directory yet, deliberately. A
    // poisoned backup must not be laundered into a content-addressed name (which
    // later runs then trust without a probe), and must not clobber the tweakcc
    // mirror on its way to failing.
    if (!loaded) {
      loaded = await seedCandidate(backup);
      if (isPatchedClaudeSource(loaded.source)) {
        return { ok: false, message: describePoisonedPristineSource(backup, version) };
      }
    } else if (plan.action === 'snapshot') {
      // Bootstrap, from the candidate rather than re-reading the live binary:
      // these are the exact bytes just inspected and found unpatched, and
      // `writeContent` has not run yet. Sourcing the backup from them makes
      // name/content/inspected-bytes agreement structural instead of incidental.
      // Written unconditionally: this branch is only reached when no VALID backup
      // holds these bytes, so an existing file at this content address is a
      // corrupt one being replaced by the bytes its name asserts.
      publishBackupFile(candidatePath, plan.backupPath);
    }

    // Adopt a legacy `claude-<ver>.orig` under its content address so later runs
    // can self-validate it instead of re-running the version probe. The original
    // file is left alone — `tweakcc --restore` and older clodex still find it.
    //
    // Whether the canonical name already holds the right bytes is decided from
    // CONTENT, not existence: `facts.backups` carries the hash the scan already
    // computed, and anything at that name the scan rejected (truncated, foreign)
    // is absent from it and gets replaced rather than adopted and published.
    const canonical = contentAddressedBackupPath(version, pristineSha256);
    if (canonical !== backup) {
      const alreadyStored = facts.backups.some(
        candidate => candidate.path === canonical && candidate.sha256 === pristineSha256,
      );
      if (!alreadyStored) publishBackupFile(backup, canonical);
      backup = canonical;
    }

    // Mirror the pristine copy to tweakcc's restore location (always from the
    // backup, never the live binary — so it stays pristine after patching).
    publishBackupFile(backup, tweakccMirrorBackupPath());

    const patched = applyClodexPatches(loaded.source, desired.config);
    results = patched.results;
    const writeShim = shimEntryModuleName(candidatePath);
    let publishedBlob = false;
    if (loaded.bundle) {
      const writable = writableModuleIndex(candidatePath);
      if (writable === null) {
        throw new Error('no module of the patch candidate carries a name tweakcc can write to');
      }
      const writePlan = planBundleWrite(
        candidatePath,
        loaded.bundle,
        splitBundleSource(loaded.bundle, patched.content),
        writable,
      );
      await writeContent(loaded.installation, writePlan.content);
      applyBundleWritePlan(candidatePath, writePlan);
      publishedBlob = true;
    } else {
      await writeContent(loaded.installation, patched.content);
    }
    if (writeShim) {
      restoreEntryModuleName(candidatePath, writeShim);
      resignMachOBinary(candidatePath, loaded.signature);
    } else if (publishedBlob) {
      resignMachOBinary(candidatePath, loaded.signature);
    }
    patchedSize = statSync(candidatePath).size;
    patchedSha256 = sha256File(candidatePath);
    renameSync(candidatePath, binaryPath);
  } catch (err) {
    const detailLines = err instanceof PatchApplyError ? summarizePatchResults(err.results) : [];
    if (opts.trace && detailLines.length) {
      process.stderr.write(`${detailLines.join('\n')}\n`);
    }
    return {
      ok: false,
      message: `Patch failed: ${err instanceof Error ? err.message : String(err)}`,
      detailLines,
    };
  } finally {
    if (candidateDir !== undefined) {
      try {
        rmSync(candidateDir, { recursive: true, force: true });
      } catch (err) {
        if (opts.trace) {
          process.stderr.write(
            `clodex patch: could not remove temporary candidate directory: ${
              err instanceof Error ? err.message : String(err)
            }\n`,
          );
        }
      }
    }
  }
  if (opts.trace) {
    process.stderr.write(`${summarizePatchResults(results).join('\n')}\n`);
  }

  const manifest: PatchManifest = {
    binaryPath,
    claudeVersion: version,
    configHash,
    patchedSize,
    patchedSha256,
    backupPath: backup,
    pristineSha256,
    patchedAt: new Date().toISOString(),
  };
  writePatchManifest(manifest);

  return {
    ok: true,
    message: `Patched claude ${version}: native context guard and child network isolation.`,
    detailLines: summarizePatchResults(results),
  };
}

/**
 * `clodex patch --restore` — put the pristine bytes back over the live binary.
 *
 * A pristine backup exists PRECISELY for the case where the install is broken, so
 * recovery must not require the broken binary to run. When `--version` cannot be
 * probed, the version comes from the manifest instead — it recorded
 * `claudeVersion`, `backupPath` and `pristineSha256` when the binary was patched,
 * which establishes provenance without executing anything. The patch path keeps
 * the hard failure: patching an unidentifiable binary is elective, restoring one
 * is the user's way out.
 */
function runRestoreCommand(target: ClaudePatchTarget): number {
  if (!target.ok && target.reason === 'binary-not-found') {
    p.log.error(describePatchTargetFailure(target));
    return 1;
  }
  const binaryPath = target.binaryPath;
  const manifest = readPatchManifest();

  let version: string;
  if (target.ok) {
    version = target.version;
  } else if (manifest?.binaryPath === binaryPath && manifest.claudeVersion) {
    version = manifest.claudeVersion;
    p.log.warn(
      `Could not read the version of ${binaryPath} (\`claude --version\` failed) — using claude `
      + `${version} from the patch manifest, which recorded it when this binary was patched. `
      + 'This is expected when a bad patch left the install unable to run.',
    );
  } else {
    p.log.error(
      `Could not determine the version of ${binaryPath} (\`claude --version\` failed), and `
      + 'no patch manifest records a pristine backup for it, so clodex cannot tell which backup '
      + `belongs to this install. Restore it by hand from ${backupDir()} (or reinstall Claude Code).`,
    );
    return 1;
  }

  // Unlike the patch path, this copies straight over the live binary — there is
  // nothing to publish atomically — so it carries the full provenance check.
  const plan = planRestoreOnly(collectPristineFacts({ version, binaryPath, manifest }));
  if (plan.action === 'error') {
    p.log.error(plan.message);
    return 1;
  }
  for (const note of plan.notes) p.log.warn(note);
  const verified = verifyPristineSource(plan, version);
  if (!verified.ok) {
    p.log.error(verified.message);
    return 1;
  }
  try {
    publishPristineRestore(
      plan.backupPath,
      binaryPath,
      plan.pristineSha256,
      version,
    );
  } catch (error) {
    p.log.error(
      `Could not restore ${binaryPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
  try {
    unlinkSync(getPatchManifestPath());
  } catch {
    // no manifest to remove
  }
  p.log.success(`Restored pristine claude ${version} from ${plan.backupPath}.`);
  return 0;
}

export async function runPatchCommand(opts: {
  restore?: boolean;
  trace?: boolean;
  tweakcc?: PatcherTweakccApi;
} = {}): Promise<number> {
  const target = resolveClaudeBinaryForPatch();

  // Handled BEFORE the patch path's version check, because `--restore` has its
  // own rules: it must still work on a binary that no longer runs.
  if (opts.restore) return runRestoreCommand(target);

  if (!target.ok) {
    p.log.error(describePatchTargetFailure(target));
    return 1;
  }
  const { binaryPath, version } = target;
  if (version !== SUPPORTED_CLAUDE_CODE_VERSION) {
    p.log.error(
      `Clodex supports patching Claude Code ${SUPPORTED_CLAUDE_CODE_VERSION}; found ${version}. `
      + 'Install the supported Claude Code version before running `clodex patch`.',
    );
    return 1;
  }

  const desired = COMPATIBILITY_PATCH_CONFIG;
  const configHash = computePatchConfigHash(desired.config);
  const manifest = readPatchManifest();
  let state = evaluatePatchState(manifest, {
    binaryPath,
    claudeVersion: version,
    configHash,
    binarySize: statSync(binaryPath).size,
  });

  // The launch probe intentionally uses size as its cheap staleness signal.
  // An explicit patch command is the slower integrity check: never accept the
  // fast-path unless the live bytes still match the manifest.
  if (state === 'current'
    && (!manifest?.patchedSha256 || sha256File(binaryPath) !== manifest.patchedSha256)) {
    state = 'stale-binary';
  }

  if (state === 'current') {
    p.log.success(`claude ${version} already has the current compatibility patches — nothing to do.`);
    return 0;
  }

  const release = tryAcquirePatchLock();
  if (!release) {
    p.log.warn('Another clodex process is patching the claude binary right now — skipped.');
    return 1;
  }

  try {
    // Never patch on top of a patch: applyPatch decides from the pristine
    // backups for THIS version (and the manifest) whether the live binary is
    // already patched, and seeds the candidate from established pristine bytes
    // rather than from the live binary whenever it is not.
    const outcome = await applyPatch(binaryPath, version, desired, configHash, {
      trace: opts.trace ?? false,
      manifest,
      tweakcc: opts.tweakcc,
    });
    if (!outcome.ok) {
      p.log.error(outcome.message);
      for (const line of outcome.detailLines ?? []) p.log.info(pc.dim(line));
      return 1;
    }
    p.log.success(outcome.message);
    if (!opts.trace) {
      for (const line of outcome.detailLines ?? []) p.log.info(pc.dim(line));
    }
    return 0;
  } finally {
    release();
  }
}

// ── Launch-time check ───────────────────────────────────────────────────────

/**
 * Cheap patch-state gate for `clodex claude`:
 *  - dry-run: never mutates or prompts because Claude will not be launched.
 *  - TTY: offer to install a missing/stale required patch.
 *  - non-TTY (or agent stdout mode): never prompt; reject an unsafe launch.
 *  - any unsupported, declined, or failed required patch rejects the launch.
 */
export async function runLaunchPatchCheck(opts: {
  agentStdout?: boolean;
  dryRun?: boolean;
  /** Test seam for the interactive patch command. */
  patchCommand?: () => Promise<number>;
} = {}): Promise<boolean> {
  if (opts.dryRun) return true;

  try {
    const desired = COMPATIBILITY_PATCH_CONFIG;

    const target = resolveClaudeBinaryForPatch();
    if (!target.ok) {
      console.error(pc.red(`clodex: ${describePatchTargetFailure(target)}`));
      return false;
    }
    const resolved = target;
    if (resolved.version !== SUPPORTED_CLAUDE_CODE_VERSION) {
      console.error(pc.red(
        `clodex: Claude Code ${resolved.version} is unsupported; Clodex requires `
        + `${SUPPORTED_CLAUDE_CODE_VERSION}. Claude Code was not started.`,
      ));
      return false;
    }

    const configHash = computePatchConfigHash(desired.config);
    const manifest = readPatchManifest();
    const state = evaluatePatchState(manifest, {
      binaryPath: resolved.binaryPath,
      claudeVersion: resolved.version,
      configHash,
      binarySize: statSync(resolved.binaryPath).size,
    });
    if (state === 'current') return true;

    const interactive = !opts.agentStdout
      && process.stdin.isTTY && process.stdout.isTTY;
    if (!interactive) {
      console.error(pc.red(
        `clodex: claude binary is ${state === 'unpatched' ? 'not patched' : 'stale-patched'}; `
        + 'run `clodex patch` before starting Claude Code.',
      ));
      return false;
    }

    const answer = await p.confirm({
      message: state === 'unpatched'
        ? 'Claude Code does not have the required compatibility patches. Patch now?'
        : 'The Claude Code compatibility patch is stale. Re-patch now?',
      initialValue: false,
    });
    if (p.isCancel(answer) || !answer) {
      console.error(pc.red('clodex: required compatibility patches were declined; Claude Code was not started.'));
      return false;
    }

    const patchCommand = opts.patchCommand ?? (() => runPatchCommand({}));
    return await patchCommand() === 0;
  } catch (err) {
    console.error(pc.red(
      `clodex: required patch check failed (${err instanceof Error ? err.message : String(err)}); `
      + 'Claude Code was not started.',
    ));
    return false;
  }
}
