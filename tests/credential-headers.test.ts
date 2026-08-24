import { describe, expect, it } from 'bun:test';
import { isCredentialBearingHeader } from '../src/credentials/headers.js';

describe('isCredentialBearingHeader', () => {
  it.each([
    'Authorization',
    'Proxy-Authorization',
    'X-API-Key',
    'Cookie',
    'Set-Cookie',
    'X-Auth-Token',
    'X-Client-Secret',
    'X-Credential-Id',
    ' X-API-Key ',
    'X-Auth',
    'Authentication',
    'X-Auth-Key',
    'XApiKey',
    ' X-Auth ',
    ' Authentication ',
    ' X-Auth-Key ',
    ' XApiKey ',
    ' Ocp-Apim-Subscription-Key ',
    ' x-ACCESS-key ',
    ' X-RapidAPI-Key ',
    ' x-consumer-KEY ',
  ])('identifies %s as credential-bearing', (name) => {
    expect(isCredentialBearingHeader(name)).toBe(true);
  });

  it.each([
    'Accept',
    'Content-Type',
    'User-Agent',
    'X-Plan',
    'X-Request-Id',
    'X-Auth-Tracking',
    'Authentication-Info',
  ])('preserves non-credential header %s', (name) => {
    expect(isCredentialBearingHeader(name)).toBe(false);
  });
});
