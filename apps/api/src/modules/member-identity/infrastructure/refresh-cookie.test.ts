import { describe, expect, test } from 'bun:test';
import {
  clearedRefreshCookie,
  readRefreshCookie,
  refreshCookie,
  refreshCookieName,
} from './refresh-cookie';

describe('the web refresh cookie (MOD-03-API-09)', () => {
  const now = new Date('2026-12-09T12:00:00.000Z');
  const in30Days = new Date(now.getTime() + 30 * 86_400_000);

  test('hosted: __Host-, HttpOnly, Secure, SameSite=Strict, Path=/, until the token expires', () => {
    expect(refreshCookie('production', 'tok', in30Days, now)).toBe(
      '__Host-mm_refresh=tok; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=2592000',
    );
    expect(refreshCookie('staging', 'tok', in30Days, now)).toContain('Secure');
    expect(refreshCookie('production', 'tok', in30Days, now)).not.toContain('Domain');
  });

  test('local: no prefix and no Secure; cleared means Max-Age=0', () => {
    expect(refreshCookieName('local')).toBe('mm_refresh');
    expect(refreshCookie('local', 'tok', in30Days, now)).not.toContain('Secure');
    expect(clearedRefreshCookie('production')).toBe(
      '__Host-mm_refresh=; Path=/; HttpOnly; SameSite=Strict; Secure; Max-Age=0',
    );
    expect(refreshCookie('production', 'tok', new Date(now.getTime() - 1000), now)).toEndWith(
      'Max-Age=0',
    );
  });

  test('reads only its own cookie', () => {
    const header = '__Host-mm_admin=adm; __Host-mm_refresh=ref ; other';
    expect(readRefreshCookie('production', header)).toBe('ref');
    expect(readRefreshCookie('local', header)).toBeUndefined();
    expect(readRefreshCookie('production', '__Host-mm_refresh=')).toBeUndefined();
    expect(readRefreshCookie('production', null)).toBeUndefined();
  });
});
