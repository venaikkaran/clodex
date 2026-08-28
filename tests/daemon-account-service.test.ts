import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { DaemonAccountService } from '../src/daemon/account-service.js';
import { DaemonAccountStore } from '../src/daemon/account-store.js';
import { loadRegistry, saveRegistry } from '../src/registry/io.js';
import { withRegistryWriteLockSync } from '../src/registry/lock.js';
import { getDaemonTicketKeyPath } from '../src/config/paths.js';

let root: string;
let previousHome: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'clodex-account-service-'));
  previousHome = process.env['CLODEX_HOME'];
  process.env['CLODEX_HOME'] = root;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env['CLODEX_HOME'];
  else process.env['CLODEX_HOME'] = previousHome;
  rmSync(root, { recursive: true, force: true });
});

describe('DaemonAccountService launch tickets', () => {
  it('pins selected accounts so dashboard changes do not move an existing launch', async () => {
    const store = new DaemonAccountStore(
      { CLODEX_HOME: root },
      join(root, 'accounts.json'),
    );
    const one = store.add({ label: 'One', authRef: 'keyring:one' });
    const two = store.add({ label: 'Two', authRef: 'keyring:two' });
    const service = new DaemonAccountService(store, {
      resolveCredential: async (_providerId, authRef) => `${authRef}-token`,
    });
    const launch = service.createLaunchTicket(undefined, 'standard', 'portable')!;
    const route = {
      aliasId: 'claude-sol',
      realModelId: 'gpt-5.6-sol',
      displayName: 'Sol',
      upstreamUrl: 'https://example.test',
      apiKey: 'boot-token',
      modelFormat: 'openai' as const,
      providerId: 'openai-oauth',
      authType: 'oauth' as const,
    };

    // SAFETY: The test fixture defines the asserted runtime shape.
    const payload = JSON.parse(
      Buffer.from(launch.ticket.split('.')[0]!, 'base64url').toString('utf8'),
    ) as { a: Record<string, never>; v: number };
    expect(payload).toMatchObject({ v: 5, a: { 'openai-oauth': one.id }, m: 'portable' });
    expect(launch.accountIds).toEqual({ 'openai-oauth': one.id });
    expect(service.accountForTicket(launch.ticket)?.id).toBe(one.id);
    await expect(service.routeForTicket(route, launch.ticket))
      .resolves.toEqual(expect.objectContaining({
        apiKey: 'keyring:one-token',
        metricsAccountId: one.id,
      }));

    store.select(two.id);

    expect(one.id).not.toBe(two.id);
    expect(service.accountForTicket(launch.ticket)?.id).toBe(one.id);
    await expect(service.routeForTicket(route, launch.ticket))
      .resolves.toEqual(expect.objectContaining({
        apiKey: 'keyring:one-token',
        metricsAccountId: one.id,
      }));
    expect(service.accountForTicket(undefined)).toBeNull();
  });

  it('signs the per-launch compaction mode into resolved OpenAI routes', async () => {
    const store = new DaemonAccountStore(
      { CLODEX_HOME: root },
      join(root, 'accounts.json'),
    );
    store.add({ label: 'One', authRef: 'keyring:one' });
    const service = new DaemonAccountService(store, {
      resolveCredential: async () => 'account-token',
    });
    const route = {
      aliasId: 'claude-sol',
      realModelId: 'gpt-5.6-sol',
      displayName: 'Sol',
      upstreamUrl: 'https://example.test',
      apiKey: 'boot-token',
      modelFormat: 'openai' as const,
      providerId: 'openai-oauth',
      authType: 'oauth' as const,
      npm: '@ai-sdk/openai',
      contextWindow: 272_000,
    };
    const enabled = service.createLaunchTicket(undefined, 'standard', 'hybrid')!;
    const disabled = service.createLaunchTicket(undefined, 'standard', 'portable')!;

    expect(enabled.compactionMode).toBe('hybrid');
    expect(disabled.compactionMode).toBe('portable');
    await expect(service.routeForTicket(route, enabled.ticket))
      .resolves.toEqual(expect.objectContaining({ nativeCompaction: true }));
    await expect(service.routeForTicket(route, disabled.ticket))
      .resolves.toEqual(expect.objectContaining({ nativeCompaction: false }));
    await expect(service.routeForTicket(
      route,
      service.createLaunchTicket(undefined, 'standard', 'portable')!.ticket,
    ))
      .resolves.toEqual(expect.objectContaining({ nativeCompaction: false }));
    await expect(service.routeForTicket({
      ...route,
      realModelId: 'gpt-future-unproven',
    }, enabled.ticket)).resolves.toEqual(expect.objectContaining({ nativeCompaction: false }));
    const locked = service.createLaunchTicket(undefined, 'standard', 'openai-locked')!;
    expect(service.compactionModeForTicket(locked.ticket)).toBe('openai-locked');
    expect(service.compactionModeForTicket('invalid-ticket')).toBeUndefined();
    await expect(service.routeForTicket({
      ...route,
      realModelId: 'gpt-future-unproven',
    }, locked.ticket)).resolves.toEqual(expect.objectContaining({
      compactionMode: 'openai-locked',
      nativeCompaction: false,
    }));

    const previousCompaction = process.env['CLODEX_OPENAI_COMPACTION'];
    process.env['CLODEX_OPENAI_COMPACTION'] = '0';
    try {
      await expect(service.routeForTicket(route, enabled.ticket))
        .resolves.toEqual(expect.objectContaining({ nativeCompaction: false }));
      await expect(service.routeForTicket(route, locked.ticket))
        .resolves.toEqual(expect.objectContaining({
          compactionMode: 'openai-locked',
          nativeCompaction: false,
        }));
    } finally {
      if (previousCompaction === undefined) delete process.env['CLODEX_OPENAI_COMPACTION'];
      else process.env['CLODEX_OPENAI_COMPACTION'] = previousCompaction;
    }
  });

  it('rejects pre-v5 OpenAI tickets after daemon restart', async () => {
    const store = new DaemonAccountStore(
      { CLODEX_HOME: root },
      join(root, 'accounts.json'),
    );
    store.add({ label: 'One', authRef: 'keyring:one' });
    const initial = new DaemonAccountService(store);
    expect(initial.store.list()).toHaveLength(1);
    const wire = Buffer.from(JSON.stringify({
      v: 3,
      a: {},
      i: Date.now(),
      n: 'pre-upgrade-launch',
    })).toString('base64url');
    const key = Buffer.from(readFileSync(getDaemonTicketKeyPath(), 'utf8').trim(), 'base64url');
    const signature = createHmac('sha256', key).update(wire).digest('base64url');
    const restarted = new DaemonAccountService(store, {
      resolveCredential: async () => 'account-token',
    });
    const route = {
      aliasId: 'claude-sol',
      realModelId: 'gpt-5.6-sol',
      displayName: 'Sol',
      upstreamUrl: 'https://example.test',
      apiKey: 'boot-token',
      modelFormat: 'openai' as const,
      providerId: 'openai-oauth',
      authType: 'oauth' as const,
      npm: '@ai-sdk/openai',
      contextWindow: 272_000,
    };

    await expect(restarted.routeForTicket(route, `${wire}.${signature}`))
      .rejects.toThrow('relaunch Claude');

    const v4Wire = Buffer.from(JSON.stringify({
      v: 4,
      a: {},
      i: Date.now(),
      n: 'pre-mode-launch',
      c: 1,
    })).toString('base64url');
    const v4Signature = createHmac('sha256', key).update(v4Wire).digest('base64url');
    await expect(restarted.routeForTicket(route, `${v4Wire}.${v4Signature}`))
      .rejects.toThrow('relaunch Claude');
  });

  it('validates durable tickets after a daemon restart and rejects tampering', () => {
    const store = new DaemonAccountStore(
      { CLODEX_HOME: root },
      join(root, 'accounts.json'),
    );
    const account = store.add({ label: 'One', authRef: 'keyring:one' });
    const first = new DaemonAccountService(store);
    const launch = first.createLaunchTicket();
    const restarted = new DaemonAccountService(store);

    expect(restarted.accountForTicket(launch!.ticket)?.id).toBe(account.id);
    expect(restarted.accountForTicket(`${launch!.ticket}x`)).toBeNull();
  });

  it('fails the pinned account without falling over to the selected account', async () => {
    const store = new DaemonAccountStore(
      { CLODEX_HOME: root },
      join(root, 'accounts.json'),
    );
    const one = store.add({ label: 'One', authRef: 'keyring:one' });
    const two = store.add({ label: 'Two', authRef: 'keyring:two' });
    const service = new DaemonAccountService(store, {
      resolveCredential: async (_providerId, authRef) => (
        authRef === two.authRef ? 'selected-account-token' : null
      ),
    });
    const launch = service.createLaunchTicket(one.id, 'standard', 'portable');
    store.select(two.id);
    const route = {
      aliasId: 'claude-sol',
      realModelId: 'gpt-5.6-sol',
      displayName: 'Sol',
      upstreamUrl: 'https://example.test',
      apiKey: 'boot-token',
      modelFormat: 'openai' as const,
      providerId: 'openai-oauth',
      authType: 'oauth' as const,
    };

    // SAFETY: The test fixture defines the asserted runtime shape.
    const payload = JSON.parse(
      Buffer.from(launch!.ticket.split('.')[0]!, 'base64url').toString('utf8'),
    ) as { a?: Record<string, string> };
    expect(payload.a).toEqual({ 'openai-oauth': one.id });
    await expect(service.routeForTicket(route, launch!.ticket))
      .rejects.toThrow('OAuth credential is unavailable for One');
  });

  it('tags resolved routes with the local account for metrics', async () => {
    const store = new DaemonAccountStore(
      { CLODEX_HOME: root },
      join(root, 'accounts.json'),
    );
    const account = store.add({ label: 'One', authRef: 'keyring:one' });
    const service = new DaemonAccountService(store, {
      resolveCredential: async () => 'account-token',
    });
    const launch = service.createLaunchTicket(account.id, 'standard', 'portable');
    const route = {
      aliasId: 'claude-sol',
      realModelId: 'gpt-5.6-sol',
      displayName: 'Sol',
      upstreamUrl: 'https://example.test',
      apiKey: 'boot-token',
      modelFormat: 'openai' as const,
      providerId: 'openai-oauth',
      authType: 'oauth' as const,
    };

    await expect(service.routeForTicket(route, launch!.ticket))
      .resolves.toEqual(expect.objectContaining({
        apiKey: 'account-token',
        metricsAccountId: account.id,
      }));
  });

  it('signs Fast mode into a launch without changing non-OpenAI routes', async () => {
    const store = new DaemonAccountStore(
      { CLODEX_HOME: root },
      join(root, 'accounts.json'),
    );
    const openAi = store.add({ label: 'OpenAI', authRef: 'keyring:openai' });
    store.add({
      providerId: 'xai-oauth',
      label: 'xAI',
      authRef: 'keyring:xai',
    });
    const service = new DaemonAccountService(store, {
      resolveCredential: async (_providerId, authRef) => `${authRef}-token`,
    });
    const launch = service.createLaunchTicket(openAi.id, 'fast', 'portable')!;
    const openAiRoute = {
      aliasId: 'claude-sol',
      realModelId: 'gpt-5.6-sol',
      displayName: 'Sol',
      upstreamUrl: 'https://example.test',
      apiKey: 'boot-token',
      modelFormat: 'openai' as const,
      providerId: 'openai-oauth',
      authType: 'oauth' as const,
    };
    const xaiRoute = {
      ...openAiRoute,
      aliasId: 'claude-grok',
      realModelId: 'grok-4.6',
      providerId: 'xai-oauth',
    };

    expect(launch.processingMode).toBe('fast');
    await expect(service.routeForTicket(openAiRoute, launch.ticket))
      .resolves.toMatchObject({ processingMode: 'fast' });
    await expect(service.routeForTicket(xaiRoute, launch.ticket))
      .resolves.not.toHaveProperty('processingMode');
  });

  it('requires a signed v5 launch even when the translated route uses an API key', async () => {
    const store = new DaemonAccountStore(
      { CLODEX_HOME: root },
      join(root, 'accounts.json'),
    );
    const service = new DaemonAccountService(store);
    const launch = service.createLaunchTicket()!;
    expect(launch).toMatchObject({
      accountIds: {},
      compactionMode: 'hybrid',
    });
    expect(service.createLaunchTicket(undefined, 'fast')).toMatchObject({
      accountIds: {},
      processingMode: 'fast',
    });
    const route = {
      aliasId: 'clodex:openai:gpt-test',
      realModelId: 'gpt-test',
      displayName: 'GPT Test',
      upstreamUrl: 'https://example.test',
      apiKey: 'provider-key',
      modelFormat: 'openai' as const,
      providerId: 'openai',
      authType: 'api-key' as const,
    };
    await expect(service.routeForTicket(route, undefined)).rejects.toThrow('signed v5');
    await expect(service.routeForTicket(route, 'invalid')).rejects.toThrow('signed v5');
    await expect(service.routeForTicket(route, launch.ticket)).resolves.toBe(route);
  });

  it('imports SuperGrok as a managed provider account and shows its usage', async () => {
    withRegistryWriteLockSync(() => saveRegistry({
      schemaVersion: 1,
      providers: [{
        id: 'xai-oauth',
        templateId: 'xai-oauth',
        name: 'xAI (SuperGrok)',
        enabled: true,
        authRef: 'keyring:xai',
        authType: 'oauth',
        api: { npm: '@ai-sdk/xai', url: 'https://cli-chat-proxy.grok.com/v1' },
        addedAt: '2026-08-12T00:00:00.000Z',
      }],
    }));
    const store = new DaemonAccountStore(
      { CLODEX_HOME: root },
      join(root, 'accounts.json'),
    );
    const service = new DaemonAccountService(store, {
      resolveCredential: async (providerId) => providerId === 'xai-oauth' ? 'xai-token' : null,
      fetchXaiUsage: async () => ({
        fetchedAt: '2026-08-12T00:00:00.000Z',
        plan: 'SuperGrok',
        period: 'weekly',
        usedPercent: 25,
        resetAt: 2_000_000_000,
        usedCents: 500,
        limitCents: 2_000,
      }),
    });

    await service.refreshUsage();
    await expect(service.list()).resolves.toEqual([expect.objectContaining({
      providerId: 'xai-oauth',
      name: 'xAI (SuperGrok)',
      selected: true,
      plan: 'SuperGrok',
      usage: expect.objectContaining({
        limitUsedPercent: 25,
        limitResetAt: 2_000_000_000,
        limitPeriod: 'weekly',
        usedCents: 500,
        limitCents: 2_000,
      }),
    })]);
  });

  it('pins independent OpenAI and SuperGrok selections for one launch', async () => {
    const store = new DaemonAccountStore(
      { CLODEX_HOME: root },
      join(root, 'accounts.json'),
    );
    const openAi = store.add({ label: 'OpenAI one', authRef: 'keyring:openai-one' });
    const xaiOne = store.add({
      providerId: 'xai-oauth',
      label: 'xAI one',
      authRef: 'keyring:xai-one',
    });
    const xaiTwo = store.add({
      providerId: 'xai-oauth',
      label: 'xAI two',
      authRef: 'keyring:xai-two',
    });
    const service = new DaemonAccountService(store, {
      resolveCredential: async (_providerId, authRef) => `${authRef}-token`,
    });
    const launch = service.createLaunchTicket();

    store.select(xaiTwo.id);

    expect(service.accountForTicket(launch!.ticket, 'openai-oauth')?.id).toBe(openAi.id);
    expect(service.accountForTicket(launch!.ticket, 'xai-oauth')?.id).toBe(xaiOne.id);
    await expect(service.routeForTicket({
      aliasId: 'claude-grok',
      realModelId: 'grok-4.6',
      displayName: 'Grok 4.6',
      upstreamUrl: 'https://cli-chat-proxy.grok.com/v1',
      apiKey: 'boot-token',
      modelFormat: 'openai' as const,
      providerId: 'xai-oauth',
      authType: 'oauth' as const,
    }, launch!.ticket)).resolves.toEqual(expect.objectContaining({
      apiKey: 'keyring:xai-one-token',
      metricsAccountId: xaiOne.id,
    }));
    expect(xaiOne.id).not.toBe(xaiTwo.id);
  });

  it('updates only the selected provider bootstrap credential', () => {
    const store = new DaemonAccountStore(
      { CLODEX_HOME: root },
      join(root, 'accounts.json'),
    );
    store.add({ label: 'OpenAI one', authRef: 'keyring:openai-one' });
    store.add({
      providerId: 'xai-oauth',
      label: 'xAI one',
      authRef: 'keyring:xai-one',
    });
    const xaiTwo = store.add({
      providerId: 'xai-oauth',
      label: 'xAI two',
      authRef: 'keyring:xai-two',
    });
    withRegistryWriteLockSync(() => saveRegistry({
      schemaVersion: 1,
      providers: [],
    }));
    const service = new DaemonAccountService(store);

    service.select(xaiTwo.id);

    expect(store.selected('openai-oauth')?.authRef).toBe('keyring:openai-one');
    expect(store.selected('xai-oauth')?.authRef).toBe('keyring:xai-two');
    expect(loadRegistry().providers).toEqual([
      expect.objectContaining({
        id: 'xai-oauth',
        authRef: 'keyring:xai-two',
        enabled: true,
      }),
    ]);
  });

  it('does not re-import a signed-out provider credential', () => {
    withRegistryWriteLockSync(() => saveRegistry({
      schemaVersion: 1,
      providers: [{
        id: 'xai-oauth',
        templateId: 'xai-oauth',
        name: 'xAI (SuperGrok)',
        enabled: false,
        authRef: 'keyring:deleted-xai',
        authType: 'oauth',
        api: { npm: '@ai-sdk/xai', url: 'https://cli-chat-proxy.grok.com/v1' },
        addedAt: '2026-08-12T00:00:00.000Z',
      }],
    }));
    const store = new DaemonAccountStore(
      { CLODEX_HOME: root },
      join(root, 'accounts.json'),
    );

    const service = new DaemonAccountService(store);
    expect(service).toBeInstanceOf(DaemonAccountService);

    expect(store.list('xai-oauth')).toEqual([]);
  });

  it('never reuses a startup OAuth token after its last account is removed', async () => {
    const store = new DaemonAccountStore(
      { CLODEX_HOME: root },
      join(root, 'accounts.json'),
    );
    const account = store.add({ label: 'One', authRef: 'keyring:one' });
    const service = new DaemonAccountService(store);
    const launch = service.createLaunchTicket(undefined, 'standard', 'portable')!;
    store.remove(account.id);

    await expect(service.routeForTicket({
      aliasId: 'claude-sol',
      realModelId: 'gpt-5.6-sol',
      displayName: 'Sol',
      upstreamUrl: 'https://example.test',
      apiKey: 'deleted-startup-token',
      modelFormat: 'openai',
      providerId: 'openai-oauth',
      authType: 'oauth',
    }, launch.ticket)).rejects.toThrow('OAuth credential is unavailable');
  });
});
