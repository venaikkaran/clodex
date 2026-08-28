// Makes a Claude Code native binary's entry module discoverable by tweakcc.
//
// tweakcc finds the module holding Claude Code's JavaScript by NAME — it accepts
// `/claude`, `claude`, `/claude.exe`, `claude.exe`, `/src/entrypoints/cli.js` and
// `src/entrypoints/cli.js`. Claude Code 2.1.229 renamed its entry module from
// `/$bunfs/root/src/entrypoints/cli.js` to `/$bunfs/root/cli`, which matches none
// of them, so `readContent` throws and `clodex patch` fails with
// "Failed to extract JavaScript from native installation".
//
// The name is used for identification only — nothing at runtime resolves modules
// through it except Bun's own `$bunfs` paths — so this module swaps it for a
// stand-in of IDENTICAL byte length that tweakcc does recognize, and puts the real
// name back before the patched candidate is published. Equal length is what keeps
// the edit safe: no offset, length, or size field in the Bun blob changes, so the
// swap is a pure byte overwrite that any later parse (including tweakcc's own
// repack) sees as an ordinary module name.
//
// The name still has to be right in the published binary: the OTHER modules live at
// `/$bunfs/root/*` and are resolved relative to the entry module's directory, so
// shipping a renamed entry would break the native image, audio, and URL helpers.
//
// Locating the name deliberately does NOT parse Mach-O/ELF/PE: the Bun blob ends with a fixed
// trailer and its own header records where the blob starts, so scanning back from EOF finds it
// with no dependency on node-lief. Verified on Mach-O; ELF and PE are inferred from tweakcc's
// own reader and untested — in both, a parse that does not validate returns null and leaves
// tweakcc to report its usual failure, so the cost of being wrong there is a refusal to patch.
//
// See .claude/docs/patcher.md and .claude/docs/claude-code-internals.md.

import {
  closeSync,
  openSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';

/** Terminates the Bun data blob in every container format Bun emits. */
const BUN_TRAILER = Buffer.from('\n---- Bun! ----\n');

/** `{ byteCount: u64, modulesPtr: u32/u32, entryPointId: u32, compileExecArgvPtr: u32/u32, flags: u32 }`. */
const BUN_OFFSETS_BYTES = 32;

/**
 * How far back from EOF the trailer is searched for. This is a cost bound, not a correctness one —
 * scanning further only costs time, because every candidate is validated — but it IS a floor: a
 * window smaller than the distance from the last trailer to EOF finds nothing and silently disables
 * the shim. Measured on the real binaries, that distance is 683–802 KB, almost all of it code
 * signature, so this leaves ~20x headroom.
 */
const TAIL_SCAN_BYTES = 16 * 1024 * 1024;

/** Bun's module struct grew from 36 to 52 bytes; both are still in the wild. */
const MODULE_STRUCT_BYTES_CURRENT = 52;
const MODULE_STRUCT_BYTES_LEGACY = 36;

/**
 * A module struct opens with `{ name, contents, sourcemap, bytecode }` as four
 * `{ u32 offset, u32 length }` pairs, so those four are at the same place in both struct sizes.
 * The 52-byte struct adds `{ moduleInfo, bytecodeOriginPath }` after them.
 */
const CONTENTS_FIELD_AT = 8;
const SOURCEMAP_FIELD_AT = 16;
const BYTECODE_FIELD_AT = 24;
const MODULE_INFO_FIELD_AT = 32;
const BYTECODE_ORIGIN_PATH_FIELD_AT = 40;

/**
 * The bits of the blob's `flags` word clodex reasons about. Bun 1.4.1 added everything above
 * `SOURCE_TEXT_CONTIGUOUS`; a blob that sets them carries structures after the module table that
 * no per-module struct points at. See `.claude/docs/claude-code-internals.md`.
 */
export const BUN_BLOB_FLAGS = {
  /** Every module's source text lies in one run no other region falls inside. */
  SOURCE_TEXT_CONTIGUOUS: 1 << 4,
  /** A `[u32; modules]` of each module's source hash follows the module table. */
  HAS_SOURCE_HASHES: 1 << 5,
  /** After the source hashes: `u32 count`, then `count` x `{ u32 id, offset, length }`. */
  HAS_BUILTIN_BYTECODE: 1 << 6,
  /** After the builtin-bytecode table: one `{ offset, length }` for the shared string table. */
  HAS_BYTECODE_STRING_TABLE: 1 << 7,
} as const;

/**
 * The struct ends with four `u8`s — `encoding, loader, moduleFormat, side` — so the loader is
 * three bytes from the end whichever struct size this blob uses.
 */
const LOADER_FROM_END = 3;

/** Bun's loader id for a module it will execute as JavaScript. */
const BUN_JAVASCRIPT_LOADER = 1;

/** A module path far longer than this is a misparse, not a name. */
const MAX_MODULE_NAME_BYTES = 4096;

/** The shortest name that can be swapped in: `/claude`. */
const MIN_SHIMMABLE_NAME_BYTES = 7;

export interface EntryModuleShim {
  /** Absolute file offset of the entry module's name bytes. */
  offset: number;
  /** The name Claude Code actually ships, restored before the binary is published. */
  original: string;
  /** The identical-length stand-in tweakcc recognizes. */
  marker: string;
}

/** Security-relevant metadata that can be retained by an ad-hoc replacement signature. */
export interface MachOSignatureMetadata {
  identifier: string;
  entitlements?: Buffer;
  hardenedRuntime: boolean;
}

/**
 * tweakcc's own test for "this is the module holding Claude Code's JS", mirrored
 * exactly. A name this accepts needs no shim; a binary where NO module name is
 * accepted is one tweakcc cannot read or repack.
 */
export function tweakccRecognizesModuleName(name: string): boolean {
  return name.endsWith('/claude')
    || name === 'claude'
    || name.endsWith('/claude.exe')
    || name === 'claude.exe'
    || name.endsWith('/src/entrypoints/cli.js')
    || name === 'src/entrypoints/cli.js';
}

/**
 * A recognizable stand-in of exactly `byteLength` bytes, or null when no such name
 * exists (any name shorter than `/claude`). The `clodex` infix makes a stand-in
 * that somehow escaped restoration identifiable on sight.
 */
function entryModuleShimName(byteLength: number): string | null {
  if (byteLength < MIN_SHIMMABLE_NAME_BYTES) return null;
  const padding = byteLength - MIN_SHIMMABLE_NAME_BYTES;
  return '/clodex'.padEnd(padding, '-').slice(0, padding) + '/claude';
}

interface BunModuleNames {
  /** Every module name in the blob, in blob order. */
  names: string[];
  /** Index of the module Bun starts at. */
  entryPointId: number;
  /** Absolute file offset of each name's bytes, parallel to `names`. */
  offsets: number[];
  /** Where each module's payload lives, blob-relative, parallel to `names`. */
  contents: BunModuleRange[];
  /** Each module's source map, blob-relative, parallel to `names`. Empty on every build measured. */
  sourcemap: BunModuleRange[];
  /** Each module's cached JSC bytecode, blob-relative, parallel to `names`. Empty when it has none. */
  bytecode: BunModuleRange[];
  /** Each module's JSC module info, blob-relative, parallel to `names`. Empty on a 36-byte struct. */
  moduleInfo: BunModuleRange[];
  /**
   * The path each module's bytecode cache was generated under, blob-relative, parallel to `names`.
   * Non-empty on almost every module of a real build, and empty on a 36-byte struct.
   */
  bytecodeOriginPath: BunModuleRange[];
  /** Bun's loader id for each module, parallel to `names`. `1` is JavaScript. */
  loaders: number[];
  /** Absolute file offset the blob starts at; `contents` offsets are relative to it. */
  blobAt: number;
  /** Absolute file offset of the module struct table. */
  modulesAt: number;
  /** Blob-relative offset of the module struct table — where Bun's tail structures start after it. */
  modulesOffset: number;
  /** Byte length of the module struct table. */
  modulesLength: number;
  /** Bytes per module struct (36 or 52). */
  structBytes: number;
  /** The blob's own recorded size, used to bounds-check a rewritten range. */
  byteCount: number;
  /** The `compile_exec_argv` string, blob-relative. */
  compileExecArgv: BunModuleRange;
  /**
   * The blob's `flags` word. Bun 1.4.1 uses its high bits to announce the tail structures written
   * after the module table (source hashes, builtin bytecode, the shared bytecode string table);
   * `BUN_BLOB_FLAGS` names the ones clodex reasons about.
   */
  flags: number;
}

/** A `{ offset, length }` pair out of a module struct, blob-relative. */
export interface BunModuleRange {
  offset: number;
  length: number;
}

function readAt(fd: number, length: number, position: number): Buffer | null {
  if (length <= 0 || position < 0) return null;
  const buffer = Buffer.alloc(length);
  const read = readSync(fd, buffer, 0, length, position);
  return read === length ? buffer : null;
}

/**
 * Read every module name out of the Bun blob embedded in `path`, or null when the
 * blob cannot be located and validated. Every derived offset is bounds-checked
 * against the blob's own recorded size, so a misparse yields null rather than a
 * plausible-looking wrong answer.
 */
function readBunModuleNames(fd: number, fileSize: number): BunModuleNames | null {
  const tailLength = Math.min(fileSize, TAIL_SCAN_BYTES);
  const tail = readAt(fd, tailLength, fileSize - tailLength);
  if (!tail) return null;
  const tailAt = fileSize - tailLength;

  // A repack can leave the PREVIOUS blob's trailer behind at a HIGHER offset than the new one: the
  // replacement section content is written over the old content, and when it is shorter the old
  // tail survives inside the segment. (On a real 2.1.231 an identity repack shrinks the blob by 61
  // bytes, so this is reachable whenever the patched bundle grows by less than that.) Taking only
  // the last trailer would parse a stale offsets struct against the new blob, so try each candidate
  // from EOF backwards and keep the first that validates.
  for (let searchFrom = tail.length - 1; searchFrom >= 0;) {
    const trailerInTail = tail.lastIndexOf(BUN_TRAILER, searchFrom);
    if (trailerInTail < 0) return null;
    const parsed = parseBunModuleNamesAt(fd, tailAt + trailerInTail - BUN_OFFSETS_BYTES);
    if (parsed) return parsed;
    searchFrom = trailerInTail - 1;
  }
  return null;
}

/**
 * Parse the module list whose 32-byte offsets struct sits at `offsetsAt`, or null if anything about
 * it fails to validate. Never throws: a corrupt file must degrade to "no shim", leaving tweakcc to
 * report its own extraction failure.
 */
function parseBunModuleNamesAt(fd: number, offsetsAt: number): BunModuleNames | null {
  try {
    return parseBunModuleNamesAtUnchecked(fd, offsetsAt);
  } catch {
    return null;
  }
}

function parseBunModuleNamesAtUnchecked(fd: number, offsetsAt: number): BunModuleNames | null {
  const offsets = readAt(fd, BUN_OFFSETS_BYTES, offsetsAt);
  if (!offsets) return null;
  const byteCount = offsets.readBigUInt64LE(0);
  const modulesOffset = offsets.readUInt32LE(8);
  const modulesLength = offsets.readUInt32LE(12);
  const entryPointId = offsets.readUInt32LE(16);
  const compileExecArgvOffset = offsets.readUInt32LE(20);
  const compileExecArgvLength = offsets.readUInt32LE(24);
  const flags = offsets.readUInt32LE(28);

  // `byteCount` is where the blob records its own offsets struct, which is how the
  // blob's start is recovered without knowing anything about the container.
  if (byteCount <= 0n || byteCount > BigInt(offsetsAt)) return null;
  const blobAt = offsetsAt - Number(byteCount);
  if (modulesLength <= 0 || BigInt(modulesOffset) + BigInt(modulesLength) > byteCount) return null;

  // Bun's own ambiguity rule: divisible by both (or neither) means the current format.
  const structBytes = modulesLength % MODULE_STRUCT_BYTES_LEGACY === 0
      && modulesLength % MODULE_STRUCT_BYTES_CURRENT !== 0
    ? MODULE_STRUCT_BYTES_LEGACY
    : MODULE_STRUCT_BYTES_CURRENT;
  const moduleCount = Math.floor(modulesLength / structBytes);
  if (moduleCount <= 0 || entryPointId >= moduleCount) return null;

  const modules = readAt(fd, moduleCount * structBytes, blobAt + modulesOffset);
  if (!modules) return null;

  const names: string[] = [];
  const nameOffsets: number[] = [];
  const contents: BunModuleRange[] = [];
  const sourcemap: BunModuleRange[] = [];
  const bytecode: BunModuleRange[] = [];
  const moduleInfo: BunModuleRange[] = [];
  const bytecodeOriginPath: BunModuleRange[] = [];
  const loaders: number[] = [];
  for (let index = 0; index < moduleCount; index++) {
    const nameOffset = modules.readUInt32LE(index * structBytes);
    const nameLength = modules.readUInt32LE(index * structBytes + 4);
    if (nameLength <= 0 || nameLength > MAX_MODULE_NAME_BYTES) return null;
    if (BigInt(nameOffset) + BigInt(nameLength) > byteCount) return null;
    // Bun NUL-terminates every string in the blob; its absence means this is not a
    // string table and the struct size or entry point was misread.
    const bytes = readAt(fd, nameLength + 1, blobAt + nameOffset);
    if (!bytes || bytes[nameLength] !== 0) return null;
    const name = bytes.subarray(0, nameLength).toString('utf8');
    if (!/^[\x20-\x7e]+$/.test(name)) return null;
    names.push(name);
    nameOffsets.push(blobAt + nameOffset);
    const pairAt = (field: number): BunModuleRange => ({
      offset: modules.readUInt32LE(index * structBytes + field),
      length: modules.readUInt32LE(index * structBytes + field + 4),
    });
    contents.push(pairAt(CONTENTS_FIELD_AT));
    sourcemap.push(pairAt(SOURCEMAP_FIELD_AT));
    bytecode.push(pairAt(BYTECODE_FIELD_AT));
    // The 36-byte struct stops after `bytecode`; reading further would run into the next module.
    const current = structBytes === MODULE_STRUCT_BYTES_CURRENT;
    moduleInfo.push(current ? pairAt(MODULE_INFO_FIELD_AT) : { offset: 0, length: 0 });
    bytecodeOriginPath.push(
      current ? pairAt(BYTECODE_ORIGIN_PATH_FIELD_AT) : { offset: 0, length: 0 },
    );
    loaders.push(modules.readUInt8(index * structBytes + structBytes - LOADER_FROM_END));
  }
  return {
    names,
    entryPointId,
    offsets: nameOffsets,
    contents,
    sourcemap,
    bytecode,
    moduleInfo,
    bytecodeOriginPath,
    loaders,
    blobAt,
    modulesAt: blobAt + modulesOffset,
    modulesOffset,
    modulesLength,
    structBytes,
    byteCount: Number(byteCount),
    compileExecArgv: { offset: compileExecArgvOffset, length: compileExecArgvLength },
    flags,
  };
}

/** Every absolute offset of `marker`. A match cannot fit inside the needle-1 carry, so each is
 * found exactly once. */
function findStandIn(fd: number, fileSize: number, marker: string): number[] {
  const needle = Buffer.from(marker);
  const chunkBytes = 8 * 1024 * 1024;
  const offsets: number[] = [];
  let carry = Buffer.alloc(0);
  for (let position = 0; position < fileSize;) {
    const length = Math.min(chunkBytes, fileSize - position);
    const chunk = readAt(fd, length, position);
    if (!chunk) throw new Error('could not re-read the candidate to verify the entry-module name');
    const window = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
    const windowAt = position - carry.length;
    for (let at = window.indexOf(needle); at >= 0; at = window.indexOf(needle, at + 1)) {
      offsets.push(windowAt + at);
    }
    // Keep the last needle-1 bytes so a marker straddling two chunks is still seen.
    carry = Buffer.from(window.subarray(Math.max(0, window.length - (needle.length - 1))));
    position += length;
  }
  return offsets;
}

/**
 * Put the real name back over EVERY copy of the stand-in, then prove none is left. A repack can
 * leave an orphan copy in dead space (Claude Code 2.1.233 did on every run observed), and refusing
 * to publish on one cannot be told apart from the stale-blob write that refusal was written for —
 * rewriting fixes both. See `.claude/docs/patcher.md`.
 */
function restoreEveryStandIn(fd: number, fileSize: number, shim: EntryModuleShim): void {
  const moduleNameCopies = (): number[] => findStandIn(fd, fileSize, shim.marker)
    .filter(offset => isModuleNameAt(fd, offset, shim.marker));
  const found = moduleNameCopies();
  for (const offset of found) writeNameBytes(fd, shim.original, offset);
  // Only re-scan if something was rewritten: a first pass that found nothing has already proved it.
  if (found.length > 0 && moduleNameCopies().length > 0) {
    throw new Error(`the entry-module stand-in ${shim.marker} survived restoration`);
  }
}

/**
 * Bun NUL-terminates every string in its blob (which is why `readBunModuleNames` rejects a table
 * whose name is not), so a copy of the stand-in that is NOT followed by a NUL cannot be a module
 * name. It is unrelated content — most plausibly a string literal in the patched JavaScript — and
 * rewriting it would silently change the published bundle.
 */
function isModuleNameAt(fd: number, offset: number, marker: string): boolean {
  const after = readAt(fd, 1, offset + Buffer.byteLength(marker));
  return after !== null && after[0] === 0;
}

/** Overwrite a module name in place, refusing to continue on a short write. */
function writeNameBytes(fd: number, name: string, offset: number): void {
  const bytes = Buffer.from(name);
  const written = writeSync(fd, bytes, 0, bytes.length, offset);
  if (written !== bytes.length) {
    throw new Error(`wrote ${written} of ${bytes.length} entry-module name bytes at ${offset}`);
  }
}

function isMachO(fd: number): boolean {
  const magic = readAt(fd, 4, 0);
  if (!magic) return false;
  const value = magic.readUInt32BE(0);
  return value === 0xfeedface // 32-bit, big-endian magic
    || value === 0xfeedfacf // 64-bit
    || value === 0xcefaedfe // 32-bit, byte-swapped
    || value === 0xcffaedfe // 64-bit, byte-swapped
    || value === 0xcafebabe // universal ("fat")
    || value === 0xcafebabf; // universal, 64-bit
}

/** Everything about the blob's module table a caller needs to read or repoint a payload. */
export type BunModuleTable = BunModuleNames;

/**
 * The blob's module table, or null when the blob cannot be located and validated. Opens read-only,
 * so it is safe on a pristine backup.
 */
export function readBunModuleTable(path: string): BunModuleTable | null {
  const fd = openSync(path, 'r');
  try {
    return readBunModuleNames(fd, statSync(path).size);
  } finally {
    closeSync(fd);
  }
}

/** One module's name, position and payload, read out of the blob. */
export interface BunModuleSnapshot {
  /** Position in the blob's module table — the key a repoint is addressed by. */
  index: number;
  name: string;
  source: string;
  /** How many bytes the payload occupies in the blob, before any decoding. */
  byteLength: number;
}

/**
 * Every module Bun will execute as JavaScript, in blob order, or null when the blob cannot be read.
 *
 * Claude Code 2.1.242 split its bundle: what used to be one ~28 MB module is now a ~20 KB entry
 * that imports ~1,370 `chunk-*.js` siblings, and tweakcc's `readContent` returns only the module it
 * recognizes by name — the entry — which no longer holds any of the code clodex patches. Reading
 * every JavaScript module is what puts the whole bundle back in front of the transforms.
 *
 * Assets (`mermaid.min.js`, `*.node`, the HTML payload) carry a different loader id and are left
 * out: they are never executed as part of the bundle, and feeding megabytes of vendored JavaScript
 * to anchors that must match exactly once is a way to invent ambiguity.
 */
export function readBunJavaScriptModules(path: string): BunModuleSnapshot[] | null {
  const fd = openSync(path, 'r');
  try {
    const parsed = readBunModuleNames(fd, statSync(path).size);
    if (!parsed) return null;
    const modules: BunModuleSnapshot[] = [];
    for (let index = 0; index < parsed.names.length; index++) {
      if (parsed.loaders[index] !== BUN_JAVASCRIPT_LOADER) continue;
      const range = parsed.contents[index]!;
      // Bounds-checked against the blob's own recorded size, like every other derived offset here:
      // a misparsed length is a `Buffer.alloc` of up to 4 GB, and a misparse has to degrade to "no
      // bundle" rather than to a throw from inside a read.
      if (range.offset < 0 || range.length < 0 || range.offset + range.length > parsed.byteCount) {
        return null;
      }
      const bytes = range.length === 0
        ? Buffer.alloc(0)
        : readAt(fd, range.length, parsed.blobAt + range.offset);
      if (!bytes) return null;
      modules.push({
        index,
        name: parsed.names[index]!,
        source: bytes.toString('utf8'),
        byteLength: bytes.length,
      });
    }
    return modules;
  } finally {
    closeSync(fd);
  }
}

/**
 * Give an unpatchable Claude Code binary a module name tweakcc recognizes, so it
 * can read and repack it. Returns null — no write — when the binary already has a
 * recognizable module (every release before 2.1.229, so nothing drifts for
 * existing installs) or when no shim is possible, in which case tweakcc reports its
 * own extraction failure as before.
 *
 * `path` must be a private copy: this WRITES to it.
 */
export function shimEntryModuleName(path: string): EntryModuleShim | null {
  const fd = openSync(path, 'r+');
  try {
    const parsed = readBunModuleNames(fd, statSync(path).size);
    if (!parsed) return null;
    // Only rename when tweakcc would otherwise find nothing. If it can already
    // reach a module, renaming would add a second candidate and could hand it a
    // different one than it picks today.
    if (parsed.names.some(tweakccRecognizesModuleName)) return null;

    const original = parsed.names[parsed.entryPointId]!;
    const offset = parsed.offsets[parsed.entryPointId]!;
    const marker = entryModuleShimName(Buffer.byteLength(original));
    if (marker === null) return null;
    // Rewriting every module-name copy on restore is only sound while every one of them is a copy
    // this module wrote, so decline a binary whose blob already carries one. A NON-module-name
    // occurrence (an ordinary string in the bundle) is left alone by the restore sweep, so it is
    // not a reason to refuse — and refusing on it would make a binary whose patched JavaScript
    // happens to contain the stand-in impossible to read or re-patch.
    if (findStandIn(fd, statSync(path).size, marker)
      .some(candidateOffset => isModuleNameAt(fd, candidateOffset, marker))) {
      return null;
    }

    writeNameBytes(fd, marker, offset);
    return { offset, original, marker };
  } finally {
    closeSync(fd);
  }
}

/**
 * Put Claude Code's real entry-module name back. Call this on the repacked
 * candidate BEFORE it is published — a binary shipped under the stand-in name
 * would fail to resolve its sibling native modules.
 *
 * The name is re-located rather than written at `shim.offset`, because repacking
 * rebuilds the blob and moves it.
 *
 * This does not sign. The caller either restores the original signed bytes or, after
 * repacking, signs once with metadata captured before the original signature was removed.
 */
export function restoreEntryModuleName(
  path: string,
  shim: EntryModuleShim,
): void {
  const fd = openSync(path, 'r+');
  try {
    const parsed = readBunModuleNames(fd, statSync(path).size);
    const offset = parsed?.offsets[parsed.entryPointId];
    if (!parsed || offset === undefined || parsed.names[parsed.entryPointId] !== shim.marker) {
      throw new Error(
        `expected the entry module of ${path} to be named ${shim.marker}, found `
        + (parsed ? JSON.stringify(parsed.names[parsed.entryPointId]) : 'no readable Bun module list'),
      );
    }
    writeNameBytes(fd, shim.original, offset);
    restoreEveryStandIn(fd, statSync(path).size, shim);
  } finally {
    closeSync(fd);
  }
}

/** Capture metadata before tweakcc removes the original Mach-O signature. */
export function captureMachOSignatureMetadata(path: string): MachOSignatureMetadata | null {
  if (process.platform !== 'darwin') return null;
  const fd = openSync(path, 'r');
  try {
    if (!isMachO(fd)) return null;
  } finally {
    closeSync(fd);
  }

  const details = spawnSync('/usr/bin/codesign', ['-d', '--verbose=4', path], {
    encoding: 'utf8',
  });
  if (details.status !== 0) {
    throw new Error(`could not read the code signature metadata of ${path}`);
  }
  const diagnostic = `${details.stdout}\n${details.stderr}`;
  const identifier = /^Identifier=(.+)$/m.exec(diagnostic)?.[1]?.trim();
  if (!identifier) throw new Error(`the code signature of ${path} has no identifier`);
  const entitlementsResult = spawnSync(
    '/usr/bin/codesign',
    ['-d', '--entitlements', ':-', path],
    { encoding: 'buffer' },
  );
  if (entitlementsResult.status !== 0) {
    throw new Error(`could not read the code-signing entitlements of ${path}`);
  }
  if (entitlementsResult.stdout.length > 0
    && !entitlementsResult.stdout.includes(Buffer.from('<plist'))) {
    throw new Error(`codesign returned malformed entitlements for ${path}`);
  }
  const entitlements = entitlementsResult.stdout.length > 0
    ? Buffer.from(entitlementsResult.stdout)
    : undefined;
  const metadata: MachOSignatureMetadata = {
    identifier,
    hardenedRuntime: /flags=0x[0-9a-f]+\([^)]*runtime[^)]*\)/i.test(diagnostic),
  };
  if (entitlements) metadata.entitlements = entitlements;
  return metadata;
}

/**
 * Re-apply an ad-hoc Mach-O signature, which any write to a signed binary invalidates. A no-op on
 * every other format and on every other host, because `codesign` only exists on macOS.
 *
 * Call this after ANY byte written past tweakcc's repack — the repack signs on its way out, so an
 * edit after it leaves a binary macOS refuses to start.
 */
export function resignMachOBinary(
  path: string,
  metadata: MachOSignatureMetadata | null = null,
): void {
  const fd = openSync(path, 'r');
  let machO: boolean;
  try {
    machO = isMachO(fd);
  } finally {
    closeSync(fd);
  }
  if (!machO || process.platform !== 'darwin') return;

  const args = ['-s', '-', '-f'];
  if (metadata) args.push('--identifier', metadata.identifier);
  if (metadata?.hardenedRuntime) args.push('--options', 'runtime');
  const entitlements = metadata?.entitlements;
  const entitlementsPath = entitlements
    ? `${path}.clodex-entitlements-${process.pid}-${Date.now().toString(36)}`
    : null;
  try {
    if (entitlementsPath && entitlements) {
      writeFileSync(entitlementsPath, entitlements, { mode: 0o600 });
      args.push('--entitlements', entitlementsPath);
    }
    args.push(path);
    execFileSync('/usr/bin/codesign', args, { stdio: 'ignore' });
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', path], { stdio: 'ignore' });
    if (metadata) {
      const signed = captureMachOSignatureMetadata(path);
      if (!signed
        || signed.identifier !== metadata.identifier
        || signed.hardenedRuntime !== metadata.hardenedRuntime
        || normalizedEntitlements(signed.entitlements) !== normalizedEntitlements(metadata.entitlements)) {
        throw new Error(`the replacement signature of ${path} did not preserve its security metadata`);
      }
    }
  } finally {
    if (entitlementsPath) rmSync(entitlementsPath, { force: true });
  }
}

function normalizedEntitlements(value: Buffer | undefined): string {
  return value?.toString('utf8').replace(/>\s+</g, '><').trim() ?? '';
}
