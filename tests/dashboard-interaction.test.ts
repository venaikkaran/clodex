import { describe, expect, it } from 'bun:test';

async function runDashboardKeys(
  keys: string[],
  scenario: 'success' | 'failure' | 'login' = 'success',
): Promise<{ mode: string; saves: string[]; reloads?: number; logins?: number }> {
  const child = Bun.spawn({
    cmd: [process.execPath, 'tests/fixtures/dashboard-compaction-interaction.ts', scenario],
    cwd: import.meta.dir.replace(/\/tests$/, ''),
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  let stdout = '';
  const stdoutDrain = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) stdout += decoder.decode(chunk);
  })();
  const waitForRender = async (text: string, offset = 0): Promise<void> => {
    const deadline = Date.now() + 5_000;
    while (!stdout.slice(offset).replace(/\s+/g, ' ').includes(text)) {
      if (Date.now() >= deadline) throw new Error(`Dashboard did not render: ${text}`);
      await Bun.sleep(10);
    }
  };
  await waitForRender('endpoint 17647');
  let pendingMode: string | undefined;
  for (const key of keys) {
    const offset = stdout.length;
    await child.stdin.write(key);
    if (key === '5') {
      await waitForRender('Press e to choose the next policy.', offset);
    } else if (key === '3') {
      await waitForRender('Recent diagnostics', offset);
    } else if (key === 'h' || key === 'p' || key === 'l') {
      pendingMode = key === 'h' ? 'hybrid' : key === 'p' ? 'portable' : 'openai-locked';
      await waitForRender('Confirm compaction mode change', offset);
    } else if (key === '\r' && pendingMode) {
      await waitForRender(
        scenario === 'success'
          ? `New launches will use ${pendingMode} compaction.`
          : 'Test save failed',
        offset,
      );
      pendingMode = undefined;
    } else if (pendingMode) {
      await waitForRender('Compaction mode change cancelled.', offset);
      pendingMode = undefined;
    } else {
      await Bun.sleep(25);
    }
  }
  await child.stdin.write('q');
  await child.stdin.end();
  const [exitCode, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
    stdoutDrain,
  ]);
  expect(exitCode).toBe(0);
  if (scenario === 'login') {
    expect(stdout).not.toContain('SuperGrok');
    expect(stdout).not.toContain('login xAI');
    expect(stdout).not.toContain('Accounts and subscription limits');
  }
  const result = stderr.match(/DASHBOARD_RESULT (\{.*\})/s)?.[1];
  if (!result) throw new Error(`Dashboard fixture did not return a result: ${stderr}`);
  // SAFETY: The fixture emits this exact JSON object from typed local state.
  return JSON.parse(result) as { mode: string; saves: string[]; reloads?: number; logins?: number };
}

describe('dashboard compaction keyboard controls', () => {
  it('stages h, p, and l, then saves only after Enter', async () => {
    const result = await runDashboardKeys([
      '5',
      'p', 'x',
      'p', '\r',
      'l', '\r',
      'h', '\r',
    ]);

    expect(result).toEqual({
      mode: 'hybrid',
      saves: ['portable', 'openai-locked', 'hybrid'],
    });
  });

  it('keeps the current mode after an API failure', async () => {
    const result = await runDashboardKeys(['5', 'l', '\r'], 'failure');

    expect(result).toEqual({
      mode: 'hybrid',
      saves: ['openai-locked'],
    });
  });

  it('does not expose account login in the normal dashboard views', async () => {
    const result = await runDashboardKeys(['3', 'o'], 'login');

    expect(result).toMatchObject({ reloads: 0, logins: 0 });
  });
});
