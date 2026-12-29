import { describe, expect, test } from 'bun:test';
import { productionTarget } from './guard';

// P-1257 (TRX-1031): the production smoke runs only when told twice that production is the
// target, against hosts that can be production. Every refusal is decided before any request.

const API = 'https://api.1minitman.example.com';
const ORIGIN = 'https://api-production-ab12.up.railway.app';
const SHA = '0123456789abcdef0123456789abcdef01234567';

const env = (over: Record<string, string | undefined> = {}) => ({
  SMOKE_TARGET: 'production',
  PRODUCTION_API_URL: API,
  PRODUCTION_ORIGIN_URL: ORIGIN,
  ...over,
});
const target = (over: Record<string, string | undefined> = {}, argv = ['--production']) =>
  productionTarget({ env: env(over), argv });
const reason = (over: Record<string, string | undefined> = {}, argv?: string[]) => {
  const result = target(over, argv);
  return result.ok ? 'ran' : result.reason;
};

describe('productionTarget', () => {
  test('runs when named twice, with the expected commit from the shell', () => {
    expect(target({ SMOKE_EXPECTED_VERSION: SHA })).toEqual({
      ok: true,
      apiUrl: API,
      originUrl: ORIGIN,
      expectedVersion: SHA,
    });
    expect(target({ GITHUB_SHA: SHA })).toMatchObject({ ok: true, expectedVersion: SHA });
    expect(target()).toMatchObject({ ok: true, expectedVersion: undefined });
  });

  test('refuses without SMOKE_TARGET=production, or without --production', () => {
    expect(reason({ SMOKE_TARGET: undefined })).toBe(
      'set SMOKE_TARGET=production to run against production',
    );
    expect(reason({ SMOKE_TARGET: 'staging' })).toContain('SMOKE_TARGET=production');
    expect(reason({ SMOKE_TARGET: 'Production' })).toContain('SMOKE_TARGET=production');
    expect(reason({}, [])).toBe('pass --production to run against production');
    expect(reason({}, ['--prod'])).toContain('--production');
  });

  test('refuses a missing, malformed or plain-http address', () => {
    expect(reason({ PRODUCTION_API_URL: undefined })).toBe('set PRODUCTION_API_URL');
    expect(reason({ PRODUCTION_ORIGIN_URL: ' ' })).toBe('set PRODUCTION_ORIGIN_URL');
    expect(reason({ PRODUCTION_API_URL: 'api.1minitman.example.com' })).toBe(
      'PRODUCTION_API_URL is not a URL',
    );
    expect(reason({ PRODUCTION_API_URL: 'http://api.1minitman.example.com' })).toBe(
      'PRODUCTION_API_URL must be an https:// address',
    );
    expect(reason({ PRODUCTION_API_URL: 'https://user:pass@api.1minitman.example.com' })).toContain(
      'user name or password',
    );
  });

  test('refuses localhost, IP addresses and reserved names', () => {
    for (const url of [
      'https://localhost:4000',
      'https://127.0.0.1',
      'https://10.0.0.5',
      'https://[::1]',
      'https://api.1minitman.test',
      'https://api.1minitman.local',
      'https://api.example',
      'https://api.invalid',
      'https://api.svc.internal',
    ]) {
      expect(reason({ PRODUCTION_API_URL: url }), url).toMatch(
        /local or reserved|not an IP|another environment/,
      );
    }
  });

  test('refuses a host that names another environment', () => {
    for (const url of [
      'https://api.staging.1minitman.example.com',
      'https://staging-api.1minitman.example.com',
      'https://api-stg.1minitman.example.com',
      'https://dev.1minitman.example.com',
      'https://preview.1minitman.example.com',
      'https://demo-api.1minitman.example.com',
      'https://sandbox.1minitman.example.com',
    ]) {
      expect(reason({ PRODUCTION_API_URL: url }), url).toContain('names another environment');
    }
    expect(reason({ PRODUCTION_ORIGIN_URL: 'https://api-staging-ab12.up.railway.app' })).toBe(
      'PRODUCTION_ORIGIN_URL names another environment ("staging" in api-staging-ab12.up.railway.app)',
    );
  });

  test('refuses the same host twice, or a host the shell names as staging', () => {
    expect(reason({ PRODUCTION_ORIGIN_URL: `${API}/` })).toBe(
      'PRODUCTION_API_URL and PRODUCTION_ORIGIN_URL are the same host',
    );
    expect(reason({ STAGING_API_URL: API })).toBe("a target is STAGING_API_URL's host");
    expect(reason({ STAGING_ORIGIN_URL: ORIGIN })).toBe("a target is STAGING_ORIGIN_URL's host");
    // A staging setting for other hosts, or an unreadable one, changes nothing.
    expect(reason({ STAGING_API_URL: 'https://api.other.example.com' })).toBe('ran');
    expect(reason({ STAGING_ORIGIN_URL: 'not a url' })).toBe('ran');
  });
});
