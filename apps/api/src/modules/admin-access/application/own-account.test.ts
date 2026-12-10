import { describe, expect, test } from 'bun:test';
import { createOwnAccount, type OwnAccountRepository } from './own-account';
import type { SignInAdmin } from './sign-in-ports';

// The break-glass account enrols no TOTP (MOD-01-API-09 (c), point 14, TRX-123): both steps
// refuse before anything is written or decrypted.

const admin = (isBreakGlass: boolean): SignInAdmin => ({
  id: 'a',
  email: 'break-glass@1minit.com',
  status: 'active',
  passwordHash: 'hash',
  passwordSetAt: null,
  lockedUntil: null,
  isBreakGlass,
});

const untouched = () => Promise.reject(new Error('must not be called'));

const ownAccount = (isBreakGlass: boolean, calls: string[]) =>
  createOwnAccount({
    repository: {
      findById: () => Promise.resolve(admin(isBreakGlass)),
      recentlyVerified: () => Promise.resolve(true),
      startTotp: () => {
        calls.push('startTotp');
        return Promise.resolve();
      },
      pendingTotp: () => {
        calls.push('pendingTotp');
        return Promise.resolve(null);
      },
    } as unknown as OwnAccountRepository,
    breach: { isBreached: untouched },
    cipher: {
      encrypt: () => Promise.resolve(new Uint8Array([1])),
      decrypt: untouched,
    },
    state: { claimTotpStep: untouched },
  });

const caller = { ip: '203.0.113.9', userAgent: 'own-account-test' };

describe('TOTP enrolment and the break-glass account', () => {
  test('start and confirm are refused with cause break_glass, nothing written', async () => {
    const calls: string[] = [];
    const account = ownAccount(true, calls);
    const refusal = {
      ok: false,
      code: 'illegal_state',
      details: { cause: 'break_glass', detail: 'the break-glass account uses its hardware key' },
    } as const;
    expect(await account.startTotp('a', 's', 'Phone')).toEqual(refusal);
    expect(await account.confirmTotp('a', 's', 'f', '123456', caller)).toEqual(refusal);
    expect(calls).toEqual([]);
  });

  test('any other admin goes on to the repository', async () => {
    const calls: string[] = [];
    const account = ownAccount(false, calls);
    expect((await account.startTotp('a', 's', 'Phone')).ok).toBe(true);
    expect(await account.confirmTotp('a', 's', 'f', '123456', caller)).toEqual({
      ok: false,
      code: 'not_found',
    });
    expect(calls).toEqual(['startTotp', 'pendingTotp']);
  });
});
