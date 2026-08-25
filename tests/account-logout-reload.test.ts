import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import * as p from '@clack/prompts';
import { createHoisted } from './test-helpers.js';

const daemon = createHoisted(() => ({
  restart: vi.fn<(cliPath: string) => Promise<boolean>>(),
}));

vi.mock('../src/daemon/index.js', () => ({
  restartDaemonIfRunning: daemon.restart,
}));

import { runCatalogCommand } from '../src/cli/args.js';
import { credentialInstanceAuthRef } from '../src/credentials/helper.js';
import {
  provisionProviderCredential,
  resolveProviderCredential,
} from '../src/config/environment.js';
import { runAccountsCommand } from '../src/daemon/account-command.js';
import { DaemonAccountStore } from '../src/daemon/account-store.js';
import { saveRegistry } from '../src/registry/io.js';
import { withRegistryWriteLockSync } from '../src/registry/lock.js';

beforeEach(() => {
  daemon.restart.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function accountFixture(email: string) {
  const authRef = credentialInstanceAuthRef(`oauth:provider:openai-oauth:account:${email}`);
  await expect(provisionProviderCredential(authRef, 'deleted-token')).resolves.toBe(true);
  const account = new DaemonAccountStore().add({ label: email, email, authRef });
  withRegistryWriteLockSync(() => saveRegistry({
    schemaVersion: 1,
    providers: [{
      id: 'openai-oauth',
      templateId: 'openai',
      name: 'OpenAI (ChatGPT)',
      enabled: true,
      authRef,
      authType: 'oauth',
      api: { npm: '@ai-sdk/openai', url: 'https://chatgpt.com/backend-api/codex' },
      addedAt: '2026-08-25T00:00:00.000Z',
    }],
  }));
  return { account, authRef };
}

describe('account logout daemon reload', () => {
  it('deletes the credential before reloading the running daemon', async () => {
    const { account, authRef } = await accountFixture('logout@example.com');
    daemon.restart.mockImplementation(async cliPath => {
      expect(cliPath).toBe('/tmp/clodex-cli.js');
      expect(new DaemonAccountStore().list()).toEqual([]);
      await expect(resolveProviderCredential('openai-oauth', authRef)).resolves.toBeNull();
      return true;
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(runCatalogCommand(
      () => runAccountsCommand(['remove', account.id]),
      '/tmp/clodex-cli.js',
    )).resolves.toBe(0);

    expect(daemon.restart).toHaveBeenCalledOnce();
  });

  it('reports a committed logout when the daemon cannot reload', async () => {
    const { account, authRef } = await accountFixture('failure@example.com');
    daemon.restart.mockRejectedValue(new Error('replacement did not become ready'));
    const error = vi.spyOn(p.log, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await expect(runCatalogCommand(
      () => runAccountsCommand(['remove', account.id]),
      '/tmp/clodex-cli.js',
    )).resolves.toBe(1);

    expect(error).toHaveBeenCalledWith(
      'Saved the catalog, but the Clodex daemon could not reload it: '
      + 'replacement did not become ready',
    );
    expect(new DaemonAccountStore().list()).toEqual([]);
    await expect(resolveProviderCredential('openai-oauth', authRef)).resolves.toBeNull();
  });
});
