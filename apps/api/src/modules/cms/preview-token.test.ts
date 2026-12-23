import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { isBuildToken, signPreviewToken, verifyPreviewToken } from './domain/preview-token';

// MOD-15-API-07 (P-0856, TRX-630): a preview link's stateless token and the build token check.
// The token is the gate of `GET /public/v1/preview/{token}`: whichever check fails, no claims.

const SECRET = 'p'.repeat(64);
const NOW = 1_800_000_000;
const claims = {
  entityType: 'site_pages' as const,
  id: '0193f0a2-6c1e-7a00-8000-000000000001',
  locale: 'en' as const,
  expiresAt: NOW + 7 * 86_400,
};
const payloadOf = (value: unknown) =>
  Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
/** A token whose payload is `part`, correctly signed: proves the checks after the signature. */
const signedPart = (part: string) =>
  `${part}.${createHmac('sha256', SECRET).update(part).digest('hex')}`;
const signed = (value: unknown) => signedPart(payloadOf(value));

describe('preview token (P-0856)', () => {
  test('a signed token gives back its claims until it expires', () => {
    const token = signPreviewToken(SECRET, claims);
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[0-9a-f]{64}$/);
    expect(verifyPreviewToken(SECRET, token, NOW)).toEqual(claims);
    expect(verifyPreviewToken(SECRET, token, claims.expiresAt - 1)).toEqual(claims);
    expect(verifyPreviewToken(SECRET, token, claims.expiresAt)).toBeNull();
  });

  test('a wrong key, a changed payload or signature, a malformed token or no key: no claims', () => {
    const token = signPreviewToken(SECRET, claims);
    const [payload, signature] = token.split('.') as [string, string];
    const other = signPreviewToken(SECRET, {
      ...claims,
      id: '0193f0a2-6c1e-7a00-8000-000000000002',
    });
    expect(verifyPreviewToken('q'.repeat(64), token, NOW)).toBeNull();
    expect(verifyPreviewToken(SECRET, `${other.split('.')[0]}.${signature}`, NOW)).toBeNull();
    expect(verifyPreviewToken(SECRET, `${payload}.${'0'.repeat(64)}`, NOW)).toBeNull();
    expect(verifyPreviewToken(SECRET, payload, NOW)).toBeNull();
    expect(verifyPreviewToken(SECRET, `${payload}.${signature.toUpperCase()}`, NOW)).toBeNull();
    expect(verifyPreviewToken('', token, NOW)).toBeNull();
  });

  test('a correctly signed payload of the wrong shape gives no claims', () => {
    const good = { t: 'site_pages', i: claims.id, l: 'en', e: claims.expiresAt };
    expect(verifyPreviewToken(SECRET, signed(good), NOW)).toEqual(claims);
    for (const bad of [
      { ...good, t: 'investor_documents' },
      { ...good, t: 'admin_users' },
      { ...good, i: 'not-a-uuid' },
      { ...good, l: 'de' },
      { ...good, e: String(claims.expiresAt) },
      { ...good, e: claims.expiresAt + 0.5 },
      [good],
      null,
      'text',
    ]) {
      expect({ bad, claims: verifyPreviewToken(SECRET, signed(bad), NOW) }).toEqual({
        bad,
        claims: null,
      });
    }
    const notJson = Buffer.from('{not json at all', 'utf8').toString('base64url');
    expect(verifyPreviewToken(SECRET, signedPart(notJson), NOW)).toBeNull();
  });

  test('the build token: only "Bearer <token>" with the exact token, and never with none set', () => {
    const token = 'b'.repeat(64);
    expect(isBuildToken(token, `Bearer ${token}`)).toBe(true);
    expect(isBuildToken(token, `Bearer ${token}x`)).toBe(false);
    expect(isBuildToken(token, `Bearer ${'c'.repeat(64)}`)).toBe(false);
    expect(isBuildToken(token, token)).toBe(false);
    expect(isBuildToken(token, `bearer ${token}`)).toBe(false);
    expect(isBuildToken(token, undefined)).toBe(false);
    expect(isBuildToken('', 'Bearer ')).toBe(false);
  });
});
