const UPSTREAM_MAX_RETRIES_ENV = 'CLODEX_UPSTREAM_MAX_RETRIES';
export const UPSTREAM_MAX_RETRIES_HEADER = 'x-clodex-upstream-max-retries';
export const MAX_UPSTREAM_MAX_RETRIES = 5;
export const DEFAULT_PASSTHROUGH_RETRIES = 1;
const reportedValues = new Set<string>();

function reportOnce(raw: string, message: string, warn: (message: string) => void): void {
  if (reportedValues.has(raw)) return;
  reportedValues.add(raw);
  try {
    warn(message);
  } catch {
    // Diagnostics must not turn a retry setting into a request failure.
  }
}

/** Resolve a bounded AI SDK retry override from the child environment. */
export function upstreamMaxRetries(
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = message => console.error(`clodex: ${message}`),
): number | undefined {
  const raw = env[UPSTREAM_MAX_RETRIES_ENV]?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    reportOnce(
      raw,
      `ignoring ${UPSTREAM_MAX_RETRIES_ENV}=${raw} (expected a non-negative integer)`,
      warn,
    );
    return undefined;
  }
  if (value > MAX_UPSTREAM_MAX_RETRIES) {
    reportOnce(
      raw,
      `clamping ${UPSTREAM_MAX_RETRIES_ENV}=${raw} to ${MAX_UPSTREAM_MAX_RETRIES}`,
      warn,
    );
    return MAX_UPSTREAM_MAX_RETRIES;
  }
  return value;
}

/** Keep raw Anthropic replay to one stale-socket recovery, not a generic retry loop. */
export function passthroughUpstreamRetries(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const configured = upstreamMaxRetries(env);
  return configured === undefined ? DEFAULT_PASSTHROUGH_RETRIES : Math.min(configured, 1);
}
