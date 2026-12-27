import { describe, expect, test } from 'bun:test';
import { createAdminGuards, denyAllAdminAuthPorts, type AdminAuthPorts } from '../../platform/auth';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { createLogger } from '../../platform/logger';
import { noopBillingPort as noBilling } from './infrastructure/billing-port';
import { createSanctions } from './application/sanctions';
import { mountSanctionRoutes } from './http/sanction-routes';
import {
  DEFAULT_SANCTION_DURATIONS,
  isRefusal,
  parseSanctionDurations,
  recomputedStatus,
  restrictionEnd,
  suspensionEnd,
} from './domain/sanctions';

// A11 restrict, suspend and lift as rules (MOD-05-API-05, rules 9–12; TRX-214).

const now = new Date('2026-12-12T10:00:00Z');
const durations = parseSanctionDurations(DEFAULT_SANCTION_DURATIONS);

describe('safety.sanction_durations', () => {
  test('read as offered; a malformed part falls back to the seed', () => {
    expect(parseSanctionDurations({ restrict_hours: [1], suspend_days: [3] })).toEqual({
      restrictHours: [1],
      suspendDays: [3],
    });
    expect(parseSanctionDurations({ restrict_hours: [0, 'x'] })).toEqual({
      restrictHours: [24, 168, 720],
      suspendDays: [7, 30],
    });
    expect(parseSanctionDurations(null).suspendDays).toEqual([7, 30]);
  });
});

describe('ends (rules 9, 11)', () => {
  test('a restriction: an offered duration, a future custom end, or none', () => {
    expect(restrictionEnd({ durationHours: 24 }, durations, now)).toEqual(
      new Date('2026-12-13T10:00:00Z'),
    );
    expect(restrictionEnd({ durationHours: 5 }, durations, now)).toMatchObject({
      path: 'duration_hours',
    });
    expect(restrictionEnd({ endsAt: '2026-12-15T00:00:00Z' }, durations, now)).toEqual(
      new Date('2026-12-15T00:00:00Z'),
    );
    expect(restrictionEnd({ endsAt: '2026-12-01T00:00:00Z' }, durations, now)).toMatchObject({
      path: 'ends_at',
    });
    expect(restrictionEnd({}, durations, now)).toBeNull();
  });

  test('a suspension: an offered number of days, or no end only under a permanent reason', () => {
    expect(suspensionEnd({ days: 7, reasonCode: 'harassment' }, durations, now)).toEqual(
      new Date('2026-12-19T10:00:00Z'),
    );
    expect(suspensionEnd({ days: 3, reasonCode: 'harassment' }, durations, now)).toMatchObject({
      path: 'days',
    });
    expect(suspensionEnd({ reasonCode: 'permanent_minor' }, durations, now)).toBeNull();
    const refused = suspensionEnd({ reasonCode: 'harassment' }, durations, now);
    expect(isRefusal(refused)).toBe(true);
    expect(isRefusal(null)).toBe(false);
    expect(isRefusal(now)).toBe(false);
  });
});

describe('the account status (rules 9–12)', () => {
  test('the most severe live sanction, else active', () => {
    expect(recomputedStatus('active', ['restricted'])).toBe('restricted');
    expect(recomputedStatus('restricted', ['restricted', 'suspended'])).toBe('suspended');
    expect(recomputedStatus('suspended', ['restricted'])).toBe('restricted');
    expect(recomputedStatus('suspended', [])).toBe('active');
    expect(recomputedStatus('active', ['banned'])).toBe('banned');
  });

  test('a ban is lifted only by the unban path (rule 14)', () => {
    expect(recomputedStatus('banned', [], { liftingBan: true })).toBe('active');
    expect(recomputedStatus('banned', ['restricted'], { liftingBan: true })).toBe('restricted');
    expect(recomputedStatus('deleted', [], { liftingBan: true })).toBe('deleted');
  });

  test('onboarding, deletion pending, banned and deleted are never changed by it', () => {
    for (const status of ['onboarding', 'deletion_pending', 'banned', 'deleted'] as const) {
      expect(recomputedStatus(status, [])).toBe(status);
      expect(recomputedStatus(status, ['suspended'])).toBe(status);
    }
  });
});

describe('the sanctions service', () => {
  const sanction = {
    id: 'r1',
    member_id: 'm1',
    kind: 'suspended' as const,
    scope: [],
    reason_code: 'harassment',
    member_message_key: 'sanction.harassment',
    starts_at: '2026-12-12T10:00:00.000000Z',
    ends_at: null,
    lifted_at: null,
    lifted_by: null,
    paid_days_credited: 0,
    account_status: 'suspended' as const,
  };

  test('a failed follow-up after commit is logged and the answer still comes back', async () => {
    const warnings: string[] = [];
    const sanctions = createSanctions({
      store: {
        create: () => Promise.resolve({ sanction, revokedSessions: ['s1'] }),
        lift: () => Promise.resolve({ sanction, revokedSessions: [] }),
        startOf: () => Promise.resolve(null),
      },
      scope: { inScope: () => Promise.resolve(true) },
      durations: () => Promise.resolve({}),
      denyList: { deny: () => Promise.reject(new Error('redis down')) },
      billing: noBilling,
      signal: {
        changed: () => Promise.reject(new Error('relay down')),
        entitlementsChanged: () => Promise.resolve(),
      },
      warn: (message) => {
        warnings.push(message);
      },
    });
    const actor = {
      context: { actorKind: 'system' as const },
      adminId: 'a',
      permission: 'users.suspend',
    };
    expect(
      await sanctions.suspend(actor, 'm1', { reason_code: 'harassment', days: 7, reason: 'r' }),
    ).toEqual(sanction);
    expect(warnings).toHaveLength(2);
    // A suspension that no longer exists has no start to count lost days from.
    await expect(sanctions.liftSuspension(actor, 'm1', 'gone', { reason: 'r' })).rejects.toThrow();
  });

  test('a member outside the admin scope is 404 and nothing is written (rule 2)', async () => {
    let writes = 0;
    const sanctions = createSanctions({
      store: {
        create: () => {
          writes += 1;
          return Promise.resolve({ sanction, revokedSessions: [] });
        },
        lift: () => {
          writes += 1;
          return Promise.resolve({ sanction, revokedSessions: [] });
        },
        startOf: () => Promise.resolve(null),
      },
      scope: { inScope: () => Promise.resolve(false) },
      durations: () => Promise.resolve({}),
      denyList: { deny: () => Promise.resolve() },
      billing: noBilling,
      signal: { changed: () => Promise.resolve(), entitlementsChanged: () => Promise.resolve() },
    });
    const actor = {
      context: { actorKind: 'system' as const },
      adminId: 'a',
      permission: 'users.restrict',
    };
    for (const call of [
      () => sanctions.restrict(actor, 'm1', { reason_code: 'harassment', reason: 'r' }),
      () => sanctions.suspend(actor, 'm1', { reason_code: 'harassment', days: 7, reason: 'r' }),
      () => sanctions.liftRestriction(actor, 'm1', 'r1', { reason: 'r' }),
      () => sanctions.liftSuspension(actor, 'm1', 'r1', { reason: 'r' }),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: 'not_found' });
    }
    await Bun.sleep(0);
    expect(writes).toBe(0);
  });

  test('no billing until MOD-10 (GAP-MOD05-10): nothing paused or resumed, no days lost', async () => {
    expect(await noBilling.pauseWebSubscription('m1')).toBeUndefined();
    expect(await noBilling.resumeWebSubscription('m1')).toBeUndefined();
    expect(await noBilling.lostPaidDays('m1', new Date())).toBe(0);
  });
});

describe('the sanction routes', () => {
  const ADMIN = '0190a000-0000-7000-8000-000000000401';
  const SESSION = '0190a000-0000-7000-8000-00000000040a';
  const M1 = '0190a000-0000-7000-8000-0000000004b1';
  const R1 = '0190a000-0000-7000-8000-0000000004c1';
  const allow: AdminAuthPorts = {
    ...denyAllAdminAuthPorts(),
    // P-1042: the guard's reason step is proved in reason-check.integration.test.ts.
    reason: () => Promise.resolve({ allow: true as const }),
    session: () =>
      Promise.resolve({ allow: true, principal: { adminId: ADMIN, sessionId: SESSION } as never }),
    status: () => Promise.resolve({ allow: true }),
    permission: () => Promise.resolve({ allow: true }),
    scope: () => Promise.resolve({ allow: true }),
    ip: () => Promise.resolve({ allow: true }),
    reauth: () => Promise.resolve({ allow: true }),
  };
  const view = (kind: 'restricted' | 'suspended', lifted: boolean) => ({
    id: R1,
    member_id: M1,
    kind,
    scope: kind === 'restricted' ? ['discovery'] : [],
    reason_code: 'harassment',
    member_message_key: 'sanction.harassment',
    starts_at: '2026-12-12T10:00:00.000000Z',
    ends_at: null,
    lifted_at: lifted ? '2026-12-13T10:00:00.000000Z' : null,
    lifted_by: lifted ? ADMIN : null,
    paid_days_credited: 0,
    account_status: lifted ? ('active' as const) : kind,
  });
  const appWith = () => {
    const sanctions = createSanctions({
      store: {
        create: (kind) => Promise.resolve({ sanction: view(kind, false), revokedSessions: [] }),
        lift: (kind) => Promise.resolve({ sanction: view(kind, true), revokedSessions: [] }),
        startOf: () => Promise.resolve(new Date('2026-12-12T10:00:00Z')),
      },
      scope: { inScope: () => Promise.resolve(true) },
      durations: () => Promise.resolve({}),
      denyList: { deny: () => Promise.resolve() },
      billing: noBilling,
      signal: { changed: () => Promise.resolve(), entitlementsChanged: () => Promise.resolve() },
    });
    const app = createRouter();
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    app.notFound(notFoundHandler);
    const admin = createRouter().basePath('/admin/v1') as Router;
    mountSanctionRoutes(admin, {
      guards: createAdminGuards(allow),
      idempotency: createMemoryIdempotencyStore(),
      sanctions,
    });
    app.route('/', admin);
    return app;
  };
  const send = (app: ReturnType<typeof appWith>, method: string, path: string, body: unknown) =>
    app.request(`/admin/v1${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() },
      body: JSON.stringify(body),
    });
  const reason = 'Reported by two members';

  test('each route answers with its sanction', async () => {
    const app = appWith();
    // One plain call per route, so the contract freeze's scan sees each operation requested.
    const answers = {
      restrict: await send(app, 'POST', `/members/${M1}/restrictions`, {
        reason_code: 'harassment',
        duration_hours: 24,
        reason,
      }),
      liftRestriction: await send(app, 'POST', `/members/${M1}/restrictions/${R1}/lift`, {
        reason,
      }),
      suspend: await send(app, 'POST', `/members/${M1}/suspensions`, {
        reason_code: 'harassment',
        days: 7,
        reason,
      }),
      liftSuspension: await send(app, 'POST', `/members/${M1}/suspensions/${R1}/lift`, {
        credit_days: 3,
        reason,
      }),
    };
    const seen: Record<string, [number, unknown]> = {};
    for (const [name, res] of Object.entries(answers)) {
      const body = (await res.json()) as { kind?: string; lifted_at?: string | null };
      seen[name] = [res.status, [body.kind, body.lifted_at !== null]];
    }
    expect(seen).toEqual({
      restrict: [200, ['restricted', false]],
      liftRestriction: [200, ['restricted', true]],
      suspend: [200, ['suspended', false]],
      liftSuspension: [200, ['suspended', true]],
    });
  });

  test('without the service every route answers 503', async () => {
    const app = createRouter();
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    const admin = createRouter().basePath('/admin/v1') as Router;
    mountSanctionRoutes(admin, {
      guards: createAdminGuards(allow),
      idempotency: createMemoryIdempotencyStore(),
    });
    app.route('/', admin);
    const res = await send(app as never, 'POST', `/members/${M1}/restrictions`, {
      reason_code: 'harassment',
      reason,
    });
    expect(res.status).toBe(503);
  });
});
