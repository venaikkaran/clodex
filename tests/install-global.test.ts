import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeOldPackageArchives } from '../scripts/install-global.ts';

describe('removeOldPackageArchives', () => {
  let directory: string | undefined;

  afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it('keeps the installed archive and removes only older Clodex archives', async () => {
    directory = await mkdtemp(join(tmpdir(), 'clodex-archives-'));
    const current = `clodex-local-${'a'.repeat(64)}.tgz`;
    const files = [
      current,
      `clodex-local-${'b'.repeat(64)}.tgz`,
      'clodex-local.tgz',
      'clodex-local-backup.tgz',
      'other-package.tgz',
    ];
    await Promise.all(files.map(name => writeFile(join(directory!, name), name)));

    await removeOldPackageArchives(directory, join(directory, current));

    expect((await readdir(directory)).toSorted()).toEqual([
      current,
      'clodex-local-backup.tgz',
      'other-package.tgz',
    ].toSorted());
  });
});
