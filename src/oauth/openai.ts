// openai.ts — native OpenAI ChatGPT Plus/Pro OAuth (device code, ported from OpenCode)

import { generateOAuthState, generatePkce, positiveSecondsToMs, sleepMs } from './pkce.js';
import type { OAuthTokenResponse } from './types.js';
import { VERSION } from '../constants.js';
import { isString } from '../runtime/type-guards.js';
import { postOAuthRefresh } from './refresh-http.js';
import { startCallbackServer } from './callback-server.js';
import { fetchWithoutRedirects } from '../redirect-policy.js';

const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const ISSUER = 'https://auth.openai.com';
const OAUTH_POLLING_SAFETY_MARGIN_MS = 3_000;
const DEVICE_CODE_DEFAULT_EXPIRES_MS = 5 * 60 * 1000;
const BROWSER_CALLBACK_PORTS = [1455, 1457] as const;
const BROWSER_CALLBACK_PATH = '/auth/callback';

interface OpenAiIdTokenClaims {
  chatgpt_account_id?: string;
  email?: string;
  preferred_username?: string;
  organizations?: Array<{ id: string }>;
  'https://api.openai.com/auth'?: { chatgpt_account_id?: string };
}

interface OpenAiDeviceCodeData {
  device_auth_id: string;
  user_code: string;
  interval: string;
  expires_in?: number;
}

function openAiTokenClaims(tokens: OAuthTokenResponse): OpenAiIdTokenClaims | undefined {
  const token = tokens.id_token ?? tokens.access_token;
  if (!token) return undefined;
  const parts = token.split('.');
  if (parts.length !== 3) return undefined;
  const payload = parts[1];
  if (!payload) return undefined;
  try {
    // SAFETY: JWT payload fields remain optional and consumers use optional access only.
    return JSON.parse(Buffer.from(payload, 'base64url').toString()) as OpenAiIdTokenClaims;
  } catch {
    return undefined;
  }
}

export function extractOpenAiAccountId(tokens: OAuthTokenResponse): string | undefined {
  const claims = openAiTokenClaims(tokens);
  return claims?.chatgpt_account_id
    ?? claims?.['https://api.openai.com/auth']?.chatgpt_account_id
    ?? claims?.organizations?.[0]?.id;
}

export function extractOpenAiEmail(tokens: OAuthTokenResponse): string | undefined {
  const claims = openAiTokenClaims(tokens);
  const email = claims?.email ?? claims?.preferred_username;
  return isString(email) && email.includes('@')
    ? email.trim().toLowerCase()
    : undefined;
}

async function requestOpenAiDeviceCode(): Promise<OpenAiDeviceCodeData> {
  const response = await fetchWithoutRedirects(`${ISSUER}/api/accounts/deviceauth/usercode`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': `clodex/${VERSION}`,
    },
    body: JSON.stringify({ client_id: CLIENT_ID }),
  });
  if (!response.ok) {
    throw new Error('Failed to initiate OpenAI device authorization');
  }
  // SAFETY: The successful device-code endpoint returns the documented envelope.
  return response.json() as Promise<OpenAiDeviceCodeData>;
}

function openAiDeviceCodeUrl(): string {
  return `${ISSUER}/codex/device`;
}

async function pollOpenAiDeviceCodeToken(
  deviceData: OpenAiDeviceCodeData,
  opts?: { sleep?: (ms: number) => Promise<void>; now?: () => number },
): Promise<{ tokens: OAuthTokenResponse; accountId?: string; email?: string }> {
  const sleep = opts?.sleep ?? sleepMs;
  const now = opts?.now ?? (() => Date.now());
  const intervalMs = Math.max(parseInt(deviceData.interval, 10) || 5, 1) * 1000;
  const deadline = now() + positiveSecondsToMs(deviceData.expires_in, DEVICE_CODE_DEFAULT_EXPIRES_MS);

  while (now() < deadline) {
    const response = await fetchWithoutRedirects(`${ISSUER}/api/accounts/deviceauth/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': `clodex/${VERSION}`,
      },
      body: JSON.stringify({
        device_auth_id: deviceData.device_auth_id,
        user_code: deviceData.user_code,
      }),
    });

    if (response.ok) {
      // SAFETY: A successful polling response contains the authorization exchange fields.
      const data = await response.json() as { authorization_code: string; code_verifier: string };
      const tokenResponse = await fetchWithoutRedirects(`${ISSUER}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: data.authorization_code,
          redirect_uri: `${ISSUER}/deviceauth/callback`,
          client_id: CLIENT_ID,
          code_verifier: data.code_verifier,
        }).toString(),
      });
      if (!tokenResponse.ok) {
        throw new Error(`OpenAI token exchange failed (${tokenResponse.status})`);
      }
      // SAFETY: A successful token exchange returns the OAuth token envelope.
      const tokens = await tokenResponse.json() as OAuthTokenResponse;
      return {
        tokens,
        accountId: extractOpenAiAccountId(tokens),
        email: extractOpenAiEmail(tokens),
      };
    }

    if (response.status !== 403 && response.status !== 404) {
      throw new Error(`OpenAI device authorization failed (${response.status})`);
    }

    await sleep(Math.min(intervalMs + OAUTH_POLLING_SAFETY_MARGIN_MS, Math.max(0, deadline - now())));
  }
  throw new Error('OpenAI device authorization timed out');
}

export async function refreshOpenAiAccessToken(refreshToken: string): Promise<OAuthTokenResponse> {
  return postOAuthRefresh(
    `${ISSUER}/oauth/token`,
    new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: CLIENT_ID,
    }),
    {
      contentType: 'form',
      errorPrefix: 'OpenAI token refresh failed',
      includeStatus: true,
    },
  );
}

export function buildOpenAiAuthorizeUrl(redirectUri: string, challenge: string, state: string): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: redirectUri,
    scope: 'openid profile email offline_access',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    id_token_add_organizations: 'true',
    codex_cli_simplified_flow: 'true',
    state,
  });
  return `${ISSUER}/oauth/authorize?${params.toString()}`;
}

async function exchangeOpenAiAuthorizationCode(
  code: string,
  redirectUri: string,
  codeVerifier: string,
): Promise<OAuthTokenResponse> {
  return postOAuthRefresh(
    `${ISSUER}/oauth/token`,
    new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: CLIENT_ID,
      code_verifier: codeVerifier,
    }),
    {
      contentType: 'form',
      errorPrefix: 'OpenAI token exchange failed',
      includeStatus: true,
    },
  );
}

export async function runOpenAiBrowserFlow(
  onAuthorizeUrl: (info: { url: string }) => void,
  options?: { ports?: readonly number[]; timeoutMs?: number },
): Promise<{ tokens: OAuthTokenResponse; accountId?: string }> {
  const { verifier, challenge } = await generatePkce();
  const state = generateOAuthState();
  const ports = options?.ports ?? BROWSER_CALLBACK_PORTS;
  let server;
  try {
    server = await startCallbackServer({
      ports,
      path: BROWSER_CALLBACK_PATH,
      redirectHost: 'localhost',
      expectedState: state,
    });
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === 'EADDRINUSE') {
      throw new Error(
        `Ports ${ports.join(' and ')} are in use - browser sign-in needs one free. `
        + 'Check for another OpenAI sign-in (for example, `codex login`), or any other process '
        + 'holding them, then try again.',
        { cause: error },
      );
    }
    throw new Error(
      `Could not start the OAuth callback listener: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  try {
    onAuthorizeUrl({ url: buildOpenAiAuthorizeUrl(server.redirectUri, challenge, state) });
    const params = await server.waitForCallback(options?.timeoutMs);
    if (params.error) throw new Error(`OpenAI sign-in failed: ${params.error}`);
    if (!params.code) throw new Error('OpenAI sign-in returned no authorization code');
    // The callback server rejects mismatched state. Keep this as defense in depth.
    if (params.state !== state) {
      throw new Error('OpenAI sign-in returned a mismatched state - try again');
    }
    const tokens = await exchangeOpenAiAuthorizationCode(params.code, server.redirectUri, verifier);
    return { tokens, accountId: extractOpenAiAccountId(tokens) };
  } finally {
    server.close();
  }
}

export async function runOpenAiDeviceCodeFlow(
  onDeviceCode: (info: { url: string; userCode: string }) => void,
  opts?: { sleep?: (ms: number) => Promise<void>; now?: () => number },
): Promise<{ tokens: OAuthTokenResponse; accountId?: string; email?: string }> {
  const deviceData = await requestOpenAiDeviceCode();
  onDeviceCode({ url: openAiDeviceCodeUrl(), userCode: deviceData.user_code });
  return pollOpenAiDeviceCodeToken(deviceData, opts);
}
