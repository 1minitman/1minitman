import { describe, expect, test } from 'bun:test';
import type { AdminCheck } from '../../platform/auth/admin';
import type { AdminChannelMessage } from '../../platform/realtime';
import { announcer } from './application/sessions';
import {
  createAdminStreamFilter,
  SESSION_REVOKED_EVENT,
  type AdminStreamScopeRules,
} from './application/stream-filter';
import type { Scope } from './domain/scope';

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
const GLOBAL: Scope[] = [{ kind: 'global', value: null }];
const filter = (
  live: boolean,
  permission: AdminCheck = allow,
  scopes: Scope[] = GLOBAL,
  scopeRules?: AdminStreamScopeRules,
  status: AdminCheck = allow,
) =>
  createAdminStreamFilter({
    ports: { status, permission },
    sessionLive: () => Promise.resolve(live),
    scopesOf: () => Promise.resolve(scopes),
    ...(scopeRules ? { scopeRules } : {}),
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

  test('an inactive account receives no broadcast, whatever its scopes', async () => {
    expect(
      await filter(true, allow, GLOBAL, undefined, deny).canReceive(principal, event({})),
    ).toBe(false);
  });

  // P-1236 (TRX-1010; GAP-MOD01-20): a scoped holder receives a broadcast when the module's own
  // read rule covers the row, and nothing when the event has no scope or names no given rule.
  describe('scope (P-1236)', () => {
    const NG: Scope[] = [{ kind: 'country', value: 'NG' }];
    const scoped = event({
      type: 'case.updated',
      permission: 'cases.read',
      scope: { rule: 'cases', queue: 'report', country: 'NG' },
    });

    test('a global holder receives every broadcast, scoped or not', async () => {
      expect(await filter(true).canReceive(principal, scoped)).toBe(true);
      expect(await filter(true).canReceive(principal, event({}))).toBe(true);
    });

    test('no scope for the permission: nothing', async () => {
      const rules: AdminStreamScopeRules = { cases: () => true };
      expect(await filter(true, allow, [], rules).canReceive(principal, scoped)).toBe(false);
    });

    test('a scoped holder: the rule decides, given their grants, the row, the admin and the permission', async () => {
      const calls: unknown[][] = [];
      const rules: AdminStreamScopeRules = {
        cases: (...args) => {
          calls.push(args);
          return args[1].country === 'NG';
        },
      };
      expect(await filter(true, allow, NG, rules).canReceive(principal, scoped)).toBe(true);
      expect(calls).toEqual([[NG, scoped.scope, 'adm-1', 'cases.read']]);
      const ghana = {
        ...scoped,
        scope: { rule: 'cases' as const, queue: 'report', country: 'GH' },
      };
      expect(await filter(true, allow, NG, rules).canReceive(principal, ghana)).toBe(false);
    });

    test('fail closed: no scope on the event, or a rule no module gave, reaches global holders only', async () => {
      const rules: AdminStreamScopeRules = { cases: () => true };
      expect(await filter(true, allow, NG, rules).canReceive(principal, event({}))).toBe(false);
      const tickets = { ...scoped, scope: { rule: 'tickets' as const, country: 'NG' } };
      expect(await filter(true, allow, NG, rules).canReceive(principal, tickets)).toBe(false);
      expect(await filter(true, allow, NG).canReceive(principal, scoped)).toBe(false);
    });

    test('the permission is still checked first', async () => {
      const rules: AdminStreamScopeRules = { cases: () => true };
      expect(await filter(true, deny, NG, rules).canReceive(principal, scoped)).toBe(false);
    });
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
