import { describe, expect, test } from 'bun:test';
import { looksLikeProduction, parseRunArgs, STAGING_API_HOST, targetRefusal } from './guard';

// The credential-stuffing run's target guard (P-1268, TRX-1042): only the staging host or one named
// with --allow-host, never one that looks like production, and only with --yes-owner.

const STAGING = `https://${STAGING_API_HOST}`;

describe('stuffing run guard', () => {
  test('the documented staging API, with --yes-owner, is accepted; the origin is kept', () => {
    expect(parseRunArgs(['--target', STAGING, '--yes-owner'])).toEqual({
      ok: true,
      options: { target: STAGING, pastLimiter: false, rate: 2, wait: true, json: false },
    });
    const all = parseRunArgs([
      '--target',
      `${STAGING}/`,
      '--yes-owner',
      '--past-limiter',
      '--rate',
      '5',
      '--count',
      '60',
      '--no-wait',
      '--json',
    ]);
    expect(all).toEqual({
      ok: true,
      options: { target: STAGING, pastLimiter: true, rate: 5, count: 60, wait: false, json: true },
    });
  });

  test('without --yes-owner, or without a target, nothing runs', () => {
    expect(parseRunArgs(['--target', STAGING])).toMatchObject({
      ok: false,
      reason: expect.stringContaining('--yes-owner is required'),
    });
    expect(parseRunArgs(['--yes-owner'])).toMatchObject({
      ok: false,
      reason: expect.stringContaining('--target is required'),
    });
    expect(parseRunArgs(['--target', STAGING, '--yes-owner', '--force'])).toMatchObject({
      ok: false,
      reason: expect.stringContaining('unknown argument: --force'),
    });
    for (const [flag, value] of [
      ['--rate', '0'],
      ['--rate', '21'],
      ['--count', '1.5'],
      ['--count', '5001'],
    ] as const) {
      expect(parseRunArgs(['--target', STAGING, '--yes-owner', flag, value]).ok).toBe(false);
    }
  });

  test('a host that looks like production is refused, even named with --allow-host', () => {
    for (const host of [
      'api.1minitman.com',
      '1minitman.com',
      'www.1minitman.com',
      'api.example.org',
    ]) {
      expect(looksLikeProduction(host)).toBe(true);
      expect(targetRefusal(`https://${host}`, [host])).toContain('looks like a production host');
    }
    for (const host of [STAGING_API_HOST, 'api.staging.example.org', 'localhost', 'api.test']) {
      expect(looksLikeProduction(host)).toBe(false);
    }
  });

  test('another non-production host needs --allow-host by its exact name', () => {
    const other = 'https://api-stage.1minitman.com';
    expect(targetRefusal(other, [])).toContain('is not the staging API');
    expect(targetRefusal(other, ['api-stage.1minitman.com'])).toBeUndefined();
    // "contains staging" is not enough.
    expect(targetRefusal('https://api-staging.1minitman.com.evil.example', [])).toBeDefined();
    expect(targetRefusal('https://staging.example.org', [])).toContain('is not the staging API');
  });

  test('http, a path, credentials or an IP are refused; loopback http only when named', () => {
    expect(targetRefusal(`http://${STAGING_API_HOST}`, [])).toContain('must be https://');
    expect(targetRefusal(`${STAGING}/v1`, [])).toContain('no path');
    expect(targetRefusal(`https://me:pw@${STAGING_API_HOST}`, [])).toContain('user name');
    expect(targetRefusal('https://203.0.113.9', ['203.0.113.9'])).toContain('not an IP');
    expect(targetRefusal('not a url', [])).toContain('not a URL');
    expect(targetRefusal('http://127.0.0.1:8787', [])).toContain('is not the staging API');
    expect(targetRefusal('http://127.0.0.1:8787', ['127.0.0.1'])).toBeUndefined();
    expect(targetRefusal('http://localhost:8787', ['localhost'])).toBeUndefined();
  });
});
