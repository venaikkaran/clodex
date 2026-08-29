/** API keys and bearer tokens must be single-line — strip accidental paste noise. */
export function sanitizeCredential(value: string | null | undefined): string | null {
  if (!value) return null;
  const firstLine = value.trim().split(/\r?\n/)[0]?.trim();
  return firstLine || null;
}

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** Loopback endpoints need DNS-rebinding guards; password-protected LAN endpoints do not. */
export function isLoopbackBind(host: string | undefined): boolean {
  return host === undefined || LOOPBACK_HOSTNAMES.has(host.toLowerCase());
}

export function isAllowedGatewayHost(hostHeader: string | null | undefined): boolean {
  // HTTP/1.0 permits no Host header, while browsers always send one.
  if (!hostHeader) return true;
  try {
    const parsed = new URL(`http://${hostHeader}`);
    return !parsed.username
      && !parsed.password
      && parsed.pathname === '/'
      && !parsed.search
      && !parsed.hash
      && LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Reject browser origins that cannot belong to the local endpoint or its native app. */
export function isDisallowedGatewayOrigin(originHeader: string | null | undefined): boolean {
  if (originHeader === null || originHeader === undefined) return false;
  const value = originHeader.trim();
  if (!value || value === 'null') return true;
  try {
    const origin = new URL(value);
    if (origin.username || origin.password || origin.search || origin.hash
      || (origin.pathname !== '' && origin.pathname !== '/')) return true;
    if (origin.protocol === 'app:') return !origin.hostname;
    if (origin.protocol !== 'http:' && origin.protocol !== 'https:') return true;
    return !LOOPBACK_HOSTNAMES.has(origin.hostname.toLowerCase());
  } catch {
    return true;
  }
}

export function isAuthorized(request: Request, serverPassword: string | null): boolean {
  if (serverPassword === null) return true;

  const bearerToken = extractBearerToken(request.headers.get('authorization'));
  if (bearerToken === serverPassword) return true;

  return sanitizeCredential(request.headers.get('x-api-key')) === serverPassword;
}

export function extractBearerToken(value: string | null): string | null {
  if (!value) return null;
  const normalized = value.replace(/\r?\n/g, ' ').trim();
  const match = /^Bearer\s+(\S+)/i.exec(normalized);
  return sanitizeCredential(match?.[1]);
}
