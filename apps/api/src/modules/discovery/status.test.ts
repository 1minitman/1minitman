import { describe, expect, test } from 'bun:test';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { createMiddleware } from 'hono/factory';
import type { MemberGuards } from '../../platform/auth/member';
import { ProblemError } from '../../platform/errors';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import type { AbuseRuleEvaluator, AbuseVerdict } from '../member-identity';
import {
  blockedNoteCode,
  createMemberStatus,
  effectivePresence,
  INVISIBLE_ENTITLEMENT,
  INVISIBLE_UPSELL,
  mountStatusRoutes,
  PRESENCE_VALUES,
  type MemberStatusService,
  type Presence,
  type StatusStore,
} from './index';

// D2 status (MOD-07-API-07, P-0433; rule 24, rule 26; TRX-236): the domain rules, the service
// against fakes, and the route.

const MEMBER = '0190a8a4-0000-7000-8000-000000000433';

const resolver = (invisible: boolean | null): EntitlementResolver => ({
  resolve: () =>
    Promise.resolve(
      invisible === null
        ? null
        : ({ entitlements: { [INVISIBLE_ENTITLEMENT]: invisible } } as never),
    ),
});

const verdict = (...rules: { key: string; action: string }[]): AbuseVerdict => ({
  matches: rules as never,
  blocked: rules.some((r) => r.action === 'block_inline'),
});

const fakeStore = (
  overrideStored?: Presence,
  stored: { presence: Presence; note: string | null } | null = null,
) => {
  const saved: unknown[] = [];
  const store: StatusStore = {
    locale: () => Promise.resolve('pcm'),
    read: () => Promise.resolve(stored),
    save: (memberId, presence, note) => {
      saved.push([memberId, presence, note]);
      return Promise.resolve({ presence: overrideStored ?? presence, note });
    },
  };
  return { store, saved };
};

const abuse = (result: AbuseVerdict, seen: unknown[] = []): AbuseRuleEvaluator => ({
  evaluate: (check) => {
    seen.push(check);
    return Promise.resolve(result);
  },
});

describe('the status rules', () => {
  test('a stored invisible without presence.invisible reads as online; nothing else changes', () => {
    for (const presence of PRESENCE_VALUES) {
      expect(effectivePresence(presence, true)).toBe(presence);
      expect(effectivePresence(presence, false)).toBe(
        presence === 'invisible' ? 'online' : presence,
      );
    }
  });

  test('a refused note names the contact-detail rule first, else not_allowed', () => {
    expect(blockedNoteCode(['other', 'contact_details'])).toBe('contact_details');
    expect(blockedNoteCode(['other'])).toBe('not_allowed');
  });
});

describe('the status service', () => {
  test('own (GAP-MOD07-41): what is stored, as the PUT answers it; no profile yet is online and no note', async () => {
    const own = (
      stored: { presence: Presence; note: string | null } | null,
      invisible: boolean | null,
    ) =>
      createMemberStatus({
        store: fakeStore(undefined, stored).store,
        entitlements: resolver(invisible),
        abuse: abuse(verdict()),
      }).own(MEMBER);
    expect(await own(null, true)).toEqual({ presence_pref: 'online', status_note: null });
    expect(await own({ presence: 'dnd', note: 'At the gym' }, false)).toEqual({
      presence_pref: 'dnd',
      status_note: 'At the gym',
    });
    expect(await own({ presence: 'invisible', note: null }, true)).toEqual({
      presence_pref: 'invisible',
      status_note: null,
    });
    // Invisible without the entitlement (or none at all) reads online, as the PUT answers it.
    for (const lapsed of [false, null]) {
      expect(await own({ presence: 'invisible', note: 'x' }, lapsed)).toEqual({
        presence_pref: 'online',
        status_note: 'x',
      });
    }
  });

  test('Invisible without the entitlement (or with no entitlements at all) is refused with the Gold upsell, nothing saved', async () => {
    for (const held of [false, null]) {
      const { store, saved } = fakeStore();
      const service = createMemberStatus({
        store,
        entitlements: resolver(held),
        abuse: abuse(verdict()),
      });
      let error: unknown;
      try {
        await service.set(MEMBER, { presence: 'invisible' });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(ProblemError);
      expect((error as ProblemError).code).toBe('entitlement');
      expect((error as ProblemError).details).toMatchObject({
        entitlement: INVISIBLE_ENTITLEMENT,
        upsell: INVISIBLE_UPSELL,
      });
      expect(saved).toEqual([]);
    }
  });

  test('with the entitlement Invisible is saved; the other presences need none', async () => {
    const { store, saved } = fakeStore();
    const gold = createMemberStatus({
      store,
      entitlements: resolver(true),
      abuse: abuse(verdict()),
    });
    expect(await gold.set(MEMBER, { presence: 'invisible' })).toEqual({
      presence: 'invisible',
      note: null,
    });
    const free = createMemberStatus({
      store,
      entitlements: resolver(false),
      abuse: abuse(verdict()),
    });
    for (const presence of ['online', 'away', 'dnd'] as const) {
      expect((await free.set(MEMBER, { presence })).presence).toBe(presence);
    }
    expect(saved).toHaveLength(4);
  });

  test('the PUT replaces the status: a missing note and null both clear it, and the rules are not asked', async () => {
    const { store, saved } = fakeStore();
    const seen: unknown[] = [];
    const service = createMemberStatus({
      store,
      entitlements: resolver(false),
      abuse: abuse(verdict(), seen),
    });
    await service.set(MEMBER, { presence: 'away' });
    await service.set(MEMBER, { presence: 'away', note: null });
    expect(saved).toEqual([
      [MEMBER, 'away', null],
      [MEMBER, 'away', null],
    ]);
    expect(seen).toEqual([]);
  });

  test('the note is checked on status_note in the member’s language; a block_inline match is refused', async () => {
    const seen: unknown[] = [];
    const { store, saved } = fakeStore();
    const refuse = (result: AbuseVerdict) =>
      createMemberStatus({ store, entitlements: resolver(false), abuse: abuse(result, seen) });
    const codeOf = async (result: AbuseVerdict) => {
      try {
        await refuse(result).set(MEMBER, { presence: 'online', note: 'call me' });
        return null;
      } catch (error) {
        return (error as ProblemError).details;
      }
    };
    expect(await codeOf(verdict({ key: 'contact_details', action: 'block_inline' }))).toEqual({
      errors: [{ path: 'note', code: 'contact_details', message: 'This note is not allowed' }],
    });
    expect(await codeOf(verdict({ key: 'slurs', action: 'block_inline' }))).toMatchObject({
      errors: [{ code: 'not_allowed' }],
    });
    // Only block_inline matches name the code: a flag-only contact_details match beside another
    // rule's block is not_allowed, never contact_details.
    expect(
      await codeOf(
        verdict(
          { key: 'slurs', action: 'block_inline' },
          { key: 'contact_details', action: 'flag' },
        ),
      ),
    ).toMatchObject({ errors: [{ code: 'not_allowed' }] });
    // A rule that only flags lets the note through.
    expect(await codeOf(verdict({ key: 'contact_details', action: 'flag' }))).toBeNull();
    expect(seen[0]).toEqual({
      surface: 'status_note',
      text: 'call me',
      locale: 'pcm',
      userId: MEMBER,
    });
    expect(saved).toEqual([[MEMBER, 'online', 'call me']]);
  });

  test('Gold lost between the check and the read: the answer shows online, never invisible', async () => {
    const { store } = fakeStore('invisible');
    const service = createMemberStatus({
      store,
      entitlements: resolver(false),
      abuse: abuse(verdict()),
    });
    expect((await service.set(MEMBER, { presence: 'online' })).presence).toBe('online');
  });
});

describe('PUT /v1/me/status', () => {
  const guards: MemberGuards = {
    requireMember: () =>
      createMiddleware<AppEnv>(async (c, next) => {
        c.set('member', { memberId: MEMBER, sessionId: 's', clientKind: 'app' });
        await next();
      }),
    requireRecentAuth: () => createMiddleware<AppEnv>(async (_c, next) => next()),
  };
  const appWith = (status?: MemberStatusService) => {
    const app = createRouter().basePath('/v1');
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    mountStatusRoutes(app, { guards, ...(status ? { status } : {}) });
    return app;
  };
  const put = (app: ReturnType<typeof appWith>, body: unknown) =>
    app.request('/v1/me/status', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  test('the validated, trimmed body reaches the service for the signed-in member', async () => {
    const calls: unknown[] = [];
    const app = appWith({
      own: () => Promise.resolve({ presence_pref: 'online' as const, status_note: null }),
      set: (id, input) => {
        calls.push([id, input]);
        return Promise.resolve({ presence: input.presence, note: input.note ?? null });
      },
    });
    const response = await put(app, { presence: 'dnd', note: '  At the gym  ' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ presence: 'dnd', note: 'At the gym' });
    expect(calls).toEqual([[MEMBER, { presence: 'dnd', note: 'At the gym' }]]);
  });

  test('a note over 40 characters, an unknown presence or an extra field never reach the service', async () => {
    let called = 0;
    const app = appWith({
      own: () => Promise.resolve({ presence_pref: 'online' as const, status_note: null }),
      set: () => {
        called += 1;
        return Promise.resolve({ presence: 'online', note: null });
      },
    });
    const long = await put(app, { presence: 'online', note: 'x'.repeat(41) });
    expect(long.status).toBe(422);
    expect(await long.text()).toContain('too_long');
    expect((await put(app, { presence: 'busy' })).status).toBe(422);
    expect((await put(app, { presence: 'online', expires_at: 'x' })).status).toBe(422);
    expect(called).toBe(0);
  });

  test('without a service the route answers 503', async () => {
    expect((await put(appWith(), { presence: 'online' })).status).toBe(503);
  });
});
