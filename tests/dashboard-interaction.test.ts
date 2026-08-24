import { describe, expect, it } from 'bun:test';

async function runDashboardKeys(
  keys: string[],
  scenario: 'success' | 'failure' = 'success',
): Promise<{ mode: string; saves: string[] }> {
  const child = Bun.spawn({
    cmd: [process.execPath, 'tests/fixtures/dashboard-compaction-interaction.ts', scenario],
    cwd: import.meta.dir.replace(/\/tests$/, ''),
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  await Bun.sleep(500);
  for (const key of keys) {
    await child.stdin.write(key);
    await Bun.sleep(50);
  }
  await child.stdin.write('q');
  await child.stdin.end();
  const [exitCode, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ]);
  expect(exitCode).toBe(0);
  const result = stderr.match(/DASHBOARD_RESULT (\{.*\})/s)?.[1];
  if (!result) throw new Error(`Dashboard fixture did not return a result: ${stderr}`);
  // SAFETY: The fixture emits this exact JSON object from typed local state.
  return JSON.parse(result) as { mode: string; saves: string[] };
}

describe('dashboard compaction keyboard controls', () => {
  it('stages h, p, and l, then saves only after Enter', async () => {
    const result = await runDashboardKeys([
      '6',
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
    const result = await runDashboardKeys(['6', 'l', '\r', 'l', '\r'], 'failure');

    expect(result).toEqual({
      mode: 'hybrid',
      saves: ['openai-locked', 'openai-locked'],
    });
  });
});
