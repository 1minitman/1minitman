import { describe, expect, test } from 'bun:test';
import type { AdminCheck } from '../../platform/auth/admin';
import type { AdminChannelMessage } from '../../platform/realtime';
import { announcer } from './application/sessions';
import { createAdminStreamFilter, SESSION_REVOKED_EVENT } from './application/stream-filter';

const principal = { adminId: 'adm-1', sessionId: 'as-1' };
const allow: AdminCheck = () => Promise.resolve({ allow: true });
const deny: AdminCheck = () => Promise.resolve({ allow: false, code: 'permission' });
const event = (over: Partial<AdminChannelMessage>): AdminChannelMessage => ({
  type: 'approval.created',
  data: {},
  permission: 'approvals.decide',
  at: '2026-12-08T00:00:00.000Z',
  ...over,
});
const filter = (live: boolean, permission: AdminCheck = allow) =>
  createAdminStreamFilter({
    ports: { status: allow, permission, scope: allow },
    sessionLive: () => Promise.resolve(live),
  });

describe('admin stream filter (MOD-01-API-05c)', () => {
  test('session.revoked reaches only a tab whose session has ended', async () => {
    const revoked = event({ type: SESSION_REVOKED_EVENT, permission: null });
    expect(await filter(false).canReceive(principal, revoked)).toBe(true);
    expect(await filter(true).canReceive(principal, revoked)).toBe(false);
    // Never on the all-admin channel, where it would carry a permission.
    expect(
      await filter(false).canReceive(principal, { ...revoked, permission: 'admins.manage' }),
    ).toBe(false);
  });

  test('an ended session receives nothing else', async () => {
    expect(await filter(false).canReceive(principal, event({ permission: null }))).toBe(false);
    expect(await filter(false).canReceive(principal, event({}))).toBe(false);
  });

  test('addressed events need a live session; others the permission too', async () => {
    expect(await filter(true).canReceive(principal, event({ permission: null }))).toBe(true);
    expect(await filter(true).canReceive(principal, event({}))).toBe(true);
    expect(await filter(true, deny).canReceive(principal, event({}))).toBe(false);
  });

  test('session.revoked is the last event of a stream', () => {
    const f = filter(false);
    expect(f.isLast?.(event({ type: SESSION_REVOKED_EVENT, permission: null }))).toBe(true);
    expect(f.isLast?.(event({}))).toBe(false);
  });

  test('a failed publish never fails the write that ended the sessions', async () => {
    let called = 0;
    const announce = announcer(() => {
      called += 1;
      return Promise.reject(new Error('redis down'));
    });
    expect(await announce('adm-1')).toBeUndefined();
    expect(called).toBe(1);
    expect(await announcer(undefined)('adm-1')).toBeUndefined();
  });
});
